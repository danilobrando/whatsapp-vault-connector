/**
 * whatsapp-vault-connector
 * Copyright (c) 2026 Danny Bravo
 * MIT License — see LICENSE
 * https://github.com/danilobrando/whatsapp-vault-connector
 */

/**
 * whatsapp-vault-sync (ai-brain-starter edition)
 *
 * Connects to personal WhatsApp via QR code (WhatsApp Web protocol),
 * pulls full chat history, and writes one markdown file per contact
 * to your Obsidian vault. Re-runs are incremental — only new messages.
 *
 * Usage:
 *   cd scripts/whatsapp && npm ci --omit=dev
 *   node sync.mjs
 *   node sync.mjs --groups   # include group chats
 *
 * Session is saved in baileys_auth/ — no re-scan on subsequent runs.
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { randomUUID } from 'node:crypto'

process.umask(0o077)

const __dir = path.dirname(fileURLToPath(import.meta.url))
const AUTH_DIR = path.join(__dir, 'baileys_auth')

function preparePrivateAuthDirectory() {
  let info
  try {
    info = fs.lstatSync(AUTH_DIR)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    fs.mkdirSync(AUTH_DIR, { recursive: false, mode: 0o700 })
    info = fs.lstatSync(AUTH_DIR)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('baileys_auth must be a real directory')
  }
  fs.chmodSync(AUTH_DIR, 0o700)
}

// The initial QR pairing happens before daemon.mjs starts. Set the directory
// mode before Baileys is imported so its first auth write is private too.
preparePrivateAuthDirectory()

const baileys = await import('@whiskeysockets/baileys')
let resolveBaileys
try {
  ;({ resolveBaileys } = await import('./lib/baileys-compat.mjs'))
} catch (err) {
  // Older clone-based updaters replace sync.mjs before they know to copy lib/.
  if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err
  resolveBaileys = (namespace) => {
    const fallback = namespace?.default
    const read = (name) => namespace?.[name] ?? fallback?.[name] ?? fallback?.default?.[name]
    const resolved = {
      makeWASocket: namespace?.makeWASocket ?? (typeof fallback === 'function' ? fallback : fallback?.makeWASocket),
      useMultiFileAuthState: read('useMultiFileAuthState'),
      fetchLatestBaileysVersion: read('fetchLatestBaileysVersion'),
      DisconnectReason: read('DisconnectReason'),
      isJidGroup: read('isJidGroup'),
    }
    for (const name of ['makeWASocket', 'useMultiFileAuthState', 'fetchLatestBaileysVersion', 'isJidGroup']) {
      if (typeof resolved[name] !== 'function') throw new Error(`Baileys ${name} export not found — incompatible version?`)
    }
    if (!resolved.DisconnectReason || typeof resolved.DisconnectReason !== 'object') throw new Error('Baileys DisconnectReason export not found — incompatible version?')
    return resolved
  }
}
import qrcodeTerminal from 'qrcode-terminal'
import pino from 'pino'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

const { makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, isJidGroup } = resolveBaileys(baileys)

// ── Config ────────────────────────────────────────────────────────────────────

const INCLUDE_GROUPS = process.argv.includes('--groups')

// Standard install path: <vault>/connectors/whatsapp/  (this file lives 2 dirs deep)
const VAULT_ROOT = process.env.VAULT_ROOT || path.resolve(__dir, '..', '..')
// Must match the daemon's WA_INBOX_SUFFIX, or the pairing history export would
// write to different filenames than the daemon and fork every conversation.
const INBOX_SUFFIX = process.env.WA_INBOX_SUFFIX || ''

// Same variable and the same absolute semantics as daemon.mjs and
// mcp-server.mjs. Until v2.9.0 this script read WA_OUTPUT and treated it as a
// path relative to the vault root, so anyone who set WA_INBOX_PATH — the one
// the README documents — got their pairing export written somewhere other than
// where the daemon then wrote live messages. WA_OUTPUT stays as a legacy alias.
const OUTPUT_DIR = process.env.WA_INBOX_PATH
  || (process.env.WA_OUTPUT
        ? path.resolve(VAULT_ROOT, process.env.WA_OUTPUT)
        : path.join(VAULT_ROOT, '⚙️ Meta', 'whatsapp-inbox'))
const STORE_FILE = path.join(__dir, 'baileys_store.json')

function protectSensitiveFiles() {
  const protect = (target) => {
    if (target === STORE_FILE) {
      const fd = openPrivateStore()
      if (fd !== null) fs.closeSync(fd)
      return
    }
    let stat
    try { stat = fs.lstatSync(target) }
    catch (err) {
      if (err.code === 'ENOENT') return
      throw err
    }
    if (stat.isSymbolicLink()) return
    const isDirectory = stat.isDirectory()
    fs.chmodSync(target, isDirectory ? 0o700 : 0o600)
    if (isDirectory) {
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        protect(path.join(target, entry.name))
      }
    }
  }

  for (const target of [
    AUTH_DIR,
    STORE_FILE,
    path.join(__dir, '.message_store.json'),
    path.join(__dir, '.daemon_state.json'),
  ]) protect(target)
}

function openPrivateStore() {
  let before
  try { before = fs.lstatSync(STORE_FILE) }
  catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new Error('baileys_store.json must be a regular file, not a link')
  }
  if (!fs.constants.O_NOFOLLOW) {
    throw new Error('This platform cannot open baileys_store.json without following links')
  }

  let fd
  try {
    fd = fs.openSync(STORE_FILE, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    const opened = fs.fstatSync(fd)
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error('baileys_store.json changed while securing it')
    }
    fs.fchmodSync(fd, 0o600)
    return fd
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd)
    throw err
  }
}

function protectStoreFile() {
  const fd = openPrivateStore()
  if (fd !== null) fs.closeSync(fd)
}

// process.exit() still runs synchronous exit listeners. This is the final
// permission pass for connection and callback errors outside finishSync().
process.on('exit', () => {
  try { protectSensitiveFiles() } catch {}
})

function loadedBaileysVersion() {
  let entry
  try { entry = createRequire(import.meta.url).resolve('@whiskeysockets/baileys') } catch (err) {
    return 'desconocida'
  }
  let dir = path.dirname(entry)
  for (let i = 0; i < 12; i++) {
    const manifest = path.join(dir, 'package.json')
    try {
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'))
      if (pkg.name === '@whiskeysockets/baileys' && typeof pkg.version === 'string' && pkg.version) return pkg.version
    } catch {}
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return 'desconocida'
}


const LOADED_BAILEYS_VERSION = loadedBaileysVersion()

let backupAuthVersion
try {
  ;({ ensureAuthVersionBackup: backupAuthVersion } = await import('./lib/auth-version-backup.mjs'))
} catch (err) {
  // P0-1: legacy updaters copy this entry point without lib/. Keep the fallback.
  if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err
  function snapshotAuthDirectory(authDir, destination) {
    fs.mkdirSync(destination, { recursive: false, mode: 0o700 })
    try {
      // Exclude before copying credentials; tmutil is optional on non-Mac hosts.
      spawnSync('tmutil', ['addexclusion', destination], { stdio: 'ignore', timeout: 5000 })
      for (const entry of fs.readdirSync(authDir, { withFileTypes: true })) {
        fs.cpSync(path.join(authDir, entry.name), path.join(destination, entry.name), { recursive: true, errorOnExist: true })
      }
      const protectModes = (dir) => {
        fs.chmodSync(dir, 0o700)
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const item = path.join(dir, entry.name)
          if (entry.isDirectory()) protectModes(item)
          else if (!entry.isSymbolicLink()) fs.chmodSync(item, 0o600)
        }
      }
      protectModes(destination)
    } catch (err) {
      fs.rmSync(destination, { recursive: true, force: true })
      throw err
    }
  }

  function backupAuthVersionFallback({ authDir, version, logger = console, previousVersion = '', writeVersion = true, forceBackup = false }) {
    const root = path.dirname(authDir)
    const versionFile = path.join(authDir, '.baileys-version')
    const hasCreds = fs.existsSync(path.join(authDir, 'creds.json'))
    const metadataExists = fs.existsSync(versionFile)
    const previous = metadataExists ? fs.readFileSync(versionFile, 'utf8').trim() : previousVersion
    const needsBackup = forceBackup || (metadataExists && previous !== version) || (!metadataExists && hasCreds)
    if (needsBackup) {
      const previousLabel = (previous || 'desconocida').replace(/[^0-9A-Za-z.+-]/g, '_')
      const stamp = new Date().toISOString().replace(/\D/g, '')
      const backup = path.join(root, `baileys_auth_backup_${previousLabel}_${stamp}`)
      snapshotAuthDirectory(authDir, backup)
      // Prune only after a complete copy; retain the latest for every origin.
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const old = path.join(root, entry.name)
        if (entry.isDirectory() && entry.name.startsWith(`baileys_auth_backup_${previousLabel}_`) && old !== backup) {
          fs.rmSync(old, { recursive: true, force: true })
        }
      }
      logger.warn({ backup, previousVersion: previousLabel, loadedVersion: version }, 'Backed up WhatsApp credentials before Baileys version change')
    }
    if (writeVersion && (!metadataExists || previous !== version)) {
      const temp = `${versionFile}.tmp-${process.pid}`
      fs.writeFileSync(temp, `${version}\n`, { mode: 0o600 })
      fs.renameSync(temp, versionFile)
      fs.chmodSync(versionFile, 0o600)
    }
  }
  backupAuthVersion = backupAuthVersionFallback
}

const silent = pino({ level: 'silent' })

// ── Store: load / save ────────────────────────────────────────────────────────

function loadStore() {
  const fd = openPrivateStore()
  if (fd !== null) {
    try {
      let raw
      try { raw = JSON.parse(fs.readFileSync(fd, 'utf8')) }
      catch (err) {
        if (!(err instanceof SyntaxError)) throw err
        return { contacts: {}, messages: new Map() }
      }
      return {
        contacts: raw.contacts || {},
        messages: new Map(Object.entries(raw.messages || {})),
      }
    } finally {
      fs.closeSync(fd)
    }
  }
  return { contacts: {}, messages: new Map() }
}

function saveStore(store) {
  const contents = JSON.stringify({
    contacts: store.contacts,
    messages: Object.fromEntries(store.messages),
  })
  const temp = `${STORE_FILE}.tmp-${process.pid}-${randomUUID()}`
  let fd
  try {
    fd = fs.openSync(temp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600)
    fs.fchmodSync(fd, 0o600)
    fs.writeFileSync(fd, contents, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, STORE_FILE)
    protectStoreFile()
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
    try {
      try { fs.unlinkSync(temp) } catch (err) { if (err.code !== 'ENOENT') throw err }
    } finally {
      // Keep an existing destination private even when temp creation, writing,
      // fsync, close, or rename fails.
      protectStoreFile()
    }
  }
}

// ── Formatting (timezone + own-sender name configurable via env) ────────────

const TZ = process.env.WA_TZ || 'America/Bogota'
const SENDER_NAME = process.env.WA_SENDER_NAME || 'Me'

function formatTime(unix) {
  return new Date(Number(unix) * 1000).toLocaleTimeString('en-US', {
    hour: '2-digit', minute: '2-digit', hour12: true, timeZone: TZ,
  })
}

function formatDate(unix) {
  return new Date(Number(unix) * 1000).toLocaleDateString('sv-SE', { timeZone: TZ })
}

function sanitizeFilename(name) {
  return name.replace(/[/\\?%*:|"<>[\]]/g, '-').trim() || 'Unknown'
}

function getContactName(jid, contacts) {
  const bare = jid.split('@')[0]
  const c = contacts[jid]
           || contacts[bare + '@c.us']
           || contacts[bare + '@s.whatsapp.net']
  return c?.notify || c?.name || ('+' + bare)
}

// ── Message text extraction ───────────────────────────────────────────────────

function extractText(msg) {
  if (!msg?.message) return null
  const m = msg.message

  if (m.conversation)              return m.conversation
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text
  if (m.imageMessage)              return m.imageMessage.caption  ? `[Image: ${m.imageMessage.caption}]`  : '[Image]'
  if (m.videoMessage)              return m.videoMessage.caption  ? `[Video: ${m.videoMessage.caption}]`  : '[Video]'
  if (m.audioMessage)              return m.audioMessage.ptt      ? '[Voice note]'                        : '[Audio]'
  if (m.documentMessage)           return `[Document: ${m.documentMessage.fileName || 'file'}]`
  if (m.stickerMessage)            return '[Sticker]'
  if (m.contactMessage)            return `[Contact shared: ${m.contactMessage.displayName}]`
  if (m.locationMessage)           return '[Location]'
  if (m.pollCreationMessage)       return `[Poll: ${m.pollCreationMessage.name}]`
  if (m.ephemeralMessage)          return extractText({ message: m.ephemeralMessage.message })
  if (m.viewOnceMessage)           return '[View-once media]'
  if (m.reactionMessage)           return null
  if (m.protocolMessage)           return null
  if (m.pollUpdateMessage)         return null
  return null
}

// ── Markdown builder ──────────────────────────────────────────────────────────

function buildMarkdown(displayName, phone, messages, jid = null, isGroup = false) {
  const byDate = {}
  let count = 0

  for (const msg of messages) {
    const ts = Number(msg.messageTimestamp)
    if (!ts || ts < 1000) continue
    const text = extractText(msg)
    if (!text) continue

    const date = formatDate(ts)
    if (!byDate[date]) byDate[date] = []
    byDate[date].push(`**${formatTime(ts)}** ${msg.key?.fromMe ? SENDER_NAME : displayName}: ${text}`)
    count++
  }

  const dates = Object.keys(byDate).sort()
  if (dates.length === 0) return null

  const today = new Date().toLocaleDateString('sv-SE', { timeZone: TZ })

  const lines = [
    '---',
    `type: whatsapp-conversation`,
    `contact: "${displayName}"`,
    // Groups MUST carry `jid:`, not `phone:`. The daemon's file index maps a
    // `phone:` value to `<digits>@s.whatsapp.net`, which can never match a real
    // `@g.us` group — so a group file written with `phone:` is invisible to the
    // index, and the daemon would treat the conversation as new and overwrite
    // this file, destroying the exported history.
    isGroup ? `jid: "${jid}"` : `phone: "+${phone}"`,
    `message_count: ${count}`,
    `first_message: ${dates[0]}`,
    `last_message: ${dates[dates.length - 1]}`,
    `last_sync: ${today}`,
    `status: pending`,
    '---',
    '',
    `# WhatsApp — ${displayName}`,
    '',
    '## Mensajes',
    '',
  ]

  for (const date of dates) {
    lines.push(`### ${date}`, '', ...byDate[date], '')
  }

  return lines.join('\n')
}

// ── Export ────────────────────────────────────────────────────────────────────

function exportToVault(store) {
  console.log('\nExporting to vault...')
  fs.mkdirSync(OUTPUT_DIR, { recursive: true })

  let synced = 0
  let preserved = 0, skippedGroups = 0, skippedEmpty = 0

  for (const [jid, messages] of store.messages) {
    const isGroup = isJidGroup(jid) || jid.includes('@broadcast')
    if (isGroup && !INCLUDE_GROUPS) { skippedGroups++; continue }

    const phone       = jid.split('@')[0]
    const displayName = isGroup
      ? (store.contacts[jid]?.name || store.contacts[jid]?.notify || jid.split('@')[0])
      : getContactName(jid, store.contacts)

    if (!messages?.length) { skippedEmpty++; continue }

    const markdown = buildMarkdown(displayName, phone, messages, jid, isGroup)
    if (!markdown) { skippedEmpty++; continue }

    // NEVER overwrite an existing conversation. This script is the documented
    // recovery step, and it used to clobber the vault's history with whatever
    // Baileys happened to hold — so the act of recovering could destroy the
    // record of what was lost. If a file exists, the export lands beside it and
    // a human decides what to merge.
    const target = path.join(OUTPUT_DIR, sanitizeFilename(displayName) + INBOX_SUFFIX + '.md')
    if (fs.existsSync(target)) {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
      const side = target.replace(/\.md$/, `.imported-${stamp}.md`)
      fs.writeFileSync(side, markdown, 'utf8')
      preserved++
    } else {
      fs.writeFileSync(target, markdown, 'utf8')
    }
    synced++
    if (synced % 25 === 0) process.stdout.write(`  ${synced} written...\r`)
  }

  saveStore(store)
  fs.writeFileSync(path.join(__dir, '.last_sync'), new Date().toISOString())

  console.log(`\nDone.`)
  console.log(`  ${synced} conversations → ${OUTPUT_DIR}`)
  if (skippedGroups > 0) console.log(`  ${skippedGroups} groups skipped  (re-run with --groups to include)`)
  console.log(`\nSafe to close this window.`)
}

function finishSync(store) {
  try {
    exportToVault(store)
  } finally {
    protectSensitiveFiles()
  }
  process.exit(0)
}

// ── Connection ────────────────────────────────────────────────────────────────

// >>> wa-web-version (identical in daemon.mjs, sync.mjs and win/lib/adapter.mjs; scripts/test/wa-web-version.test.mjs runs all three)
// WhatsApp refuses a socket that announces an outdated web version: on
// 2026-11-30 at 19:14 every install got code 405 on each reconnect because the
// version Baileys publishes on GitHub had fallen behind web.whatsapp.com.
// Order: WA_WEB_VERSION (manual override), then the revision web.whatsapp.com
// serves now (bounded by WA_WEB_VERSION_TIMEOUT_MS, default 5 s), then Baileys.
async function resolveWaWebVersion({ env = process.env, fetchImpl = globalThis.fetch, fetchLatest } = {}) {
  let note = ''
  const MAX_PART = 2 ** 32 - 1
  const manual = String(env.WA_WEB_VERSION || '').trim()
  if (manual) {
    // Only three groups of decimal digits: Number('') is 0 and Number() also
    // takes hex and exponents, so '2.3000.' would announce 2.3000.0 (405 forever).
    const m = /^(\d{1,10})[.,](\d{1,10})[.,](\d{1,10})$/.exec(manual)
    const parts = m ? m.slice(1).map(Number) : []
    if (parts.length === 3 && parts.every((n) => n <= MAX_PART) && parts[2] >= 1) {
      return { version: parts, source: 'WA_WEB_VERSION' }
    }
    note = `WA_WEB_VERSION ignored (expected three numbers like 2.3000.<revision>): ${manual}`
  }
  const limit = Number(env.WA_WEB_VERSION_TIMEOUT_MS) > 0 ? Number(env.WA_WEB_VERSION_TIMEOUT_MS) : 5000
  if (typeof fetchImpl === 'function') {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), limit)
    try {
      const res = await fetchImpl('https://web.whatsapp.com/sw.js', {
        signal: ctrl.signal,
        redirect: 'error',
        // A browser user agent alone gets 400 (seen 2026-11-30); the fetch
        // metadata a browser sends for its service worker gets the page.
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          accept: '*/*',
          'sec-fetch-dest': 'serviceworker',
          'sec-fetch-mode': 'same-origin',
          'sec-fetch-site': 'same-origin',
          'service-worker': 'script',
        },
      })
      if (res && res.ok) {
        const body = await res.text()
        const m = body.length <= 1000000 ? /\\?"client_revision\\?"\s*:\s*(\d{1,10})\b/.exec(body) : null
        const revision = m ? Number(m[1]) : 0
        // A real revision is a 10-digit number today; anything far off is not trusted.
        if (revision >= 1e9 && revision <= MAX_PART) return { version: [2, 3000, revision], source: 'web.whatsapp.com', note }
        note = (note ? `${note}; ` : '') + (m ? `web.whatsapp.com served an implausible client_revision ${m[1]}` : 'web.whatsapp.com answered without a usable client_revision')
      } else {
        note = (note ? `${note}; ` : '') + `web.whatsapp.com answered ${res ? res.status : 'nothing'}`
      }
    } catch (err) {
      note = (note ? `${note}; ` : '') + `web.whatsapp.com unreachable: ${err && err.name === 'AbortError' ? `no answer in ${limit} ms` : (err && err.message) || err}`
    } finally {
      clearTimeout(timer)
    }
  }
  const { version } = await fetchLatest()
  return { version, source: 'baileys', note }
}
// <<< wa-web-version

// >>> retry-crash-guard
// 3.1.5: for an undecryptable message Baileys 6.7.24 first asks the user's own
// phone for a copy (a peer message to our PHONE NUMBER) and only then sends the
// sender a retry receipt. After a re-link the phone talks to us by LID, so there
// is no session under the number; WhatsApp answers that key query `bad-request`,
// the retry receipt is never sent, and the rejection (nobody awaits it) kills
// the process. The server redelivers the same message on reconnect: a crash loop
// that loses messages (22-dic-2026: ~100 restarts in a day, 184 messages).
//
// This is the cache Baileys consults before asking the phone. While there is no
// session under the number it answers "already asked", so Baileys goes straight
// to the retry receipt. With a session, it is an ordinary cache.
function createPlaceholderResendCache({ canAskPhone }) {
  const asked = new Map()
  return {
    get(id) {
      if (asked.has(id)) return asked.get(id)
      let can = true
      try { can = canAskPhone() } catch {}
      return can ? undefined : true
    },
    set(id, value) { asked.set(id, value) },
    del(id) { asked.delete(id) },
    flushAll() { asked.clear() },
  }
}

// A failed request to WhatsApp inside Baileys is not a reason to die: launchd
// would restart us into the same backlog. Anything that is not a Baileys
// server/connection error keeps Node's default outcome (exit), so our own bugs
// stay visible.
function isBaileysRequestRejection(err) {
  return (Number.isInteger(err) && err >= 1000 && err <= 4999) ||
    (Boolean(err?.isBoom) && /@whiskeysockets[\\/]baileys[\\/]/.test(String(err?.stack || '')))
}
// <<< retry-crash-guard

// A pairing that nobody scans, or a socket that never opens, must not run
// forever: while sync.mjs lives, the watchdog and wa-fix keep the daemon down.
const OPEN_DEADLINE_MS = 120_000
const NEVER_OPENED_LIMIT_MS = 15 * 60_000
let currentSock = null
let currentOpened = false
let openDeadline = null
const neverOpened = setTimeout(() => {
  console.error('\nNo connection after 15 minutes; stopping. Run this again when the phone is at hand.')
  try { protectSensitiveFiles() } finally { process.exit(1) }
}, NEVER_OPENED_LIMIT_MS)

function armOpenDeadline(sock) {
  clearTimeout(openDeadline)
  openDeadline = setTimeout(() => {
    if (sock === currentSock && !currentOpened) endSocket(sock)
  }, OPEN_DEADLINE_MS)
}
function endSocket(sock) {
  try { sock.end(undefined) } catch { try { sock.ws?.close?.() } catch {} }
}

// The daemon stays dormant while this PID is pairing.
const PAIRING_FILE = path.join(__dir, '.pairing')
try { fs.writeFileSync(PAIRING_FILE, `${process.pid}\n`, { mode: 0o600 }) } catch {}
process.on('exit', () => {
  try { if (fs.readFileSync(PAIRING_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PAIRING_FILE) } catch {}
})

async function connect() {
  // A legacy store may be 0644. Fix it through an O_NOFOLLOW descriptor before
  // loadStore reads bytes or any later write can replace it.
  protectStoreFile()
  fs.mkdirSync(AUTH_DIR, { recursive: true })

  const isFirstRun = !fs.existsSync(STORE_FILE)
  const store      = loadStore()

  console.log(isFirstRun
    ? 'First run — requesting full history from WhatsApp...'
    : 'Previous session found — fetching new messages only...')
  console.log(`Output: ${OUTPUT_DIR}\n`)

  const sessionBornHere = !fs.existsSync(path.join(AUTH_DIR, 'creds.json'))
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  if (!sessionBornHere) backupAuthVersion({ authDir: AUTH_DIR, version: LOADED_BAILEYS_VERSION })
  const waWeb                = await resolveWaWebVersion({ fetchLatest: fetchLatestBaileysVersion })
  const { version }          = waWeb
  console.log(`WhatsApp web version ${version.join('.')} (from ${waWeb.source}${waWeb.note ? `; ${waWeb.note}` : ''})`)

  const sock = makeWASocket({
    version,
    auth:                state,
    logger:              silent,
    printQRInTerminal:   false,
    syncFullHistory:     true,
    markOnlineOnConnect: false,
    // Same identity as daemon.mjs: 'Chrome' puts us in the web-session
    // companion slot, separate from the official WhatsApp Desktop app slot.
    // The platform is locked in during pairing — sync.mjs and daemon.mjs MUST
    // agree, otherwise a daemon-side identity change is silently ignored by
    // the server until the next re-pair.
    browser:             ['Vault Sync', 'Chrome', '120.0.0'],
    placeholderResendCache: createPlaceholderResendCache({
      canAskPhone: () => {
        const user = String(state.creds?.me?.id || '').split('@')[0].split(':')[0]
        return !user || fs.existsSync(path.join(AUTH_DIR, `session-${user}.0.json`))
      },
    }),
  })

  currentSock = sock
  currentOpened = false
  armOpenDeadline(sock)

  sock.ev.on('creds.update', saveCreds)

  const mergeContacts = (contacts) => {
    for (const c of contacts || []) {
      if (c.id) store.contacts[c.id] = { ...store.contacts[c.id], ...c }
    }
  }
  sock.ev.on('contacts.set',    ({ contacts }) => mergeContacts(contacts))
  sock.ev.on('contacts.upsert', (contacts)     => mergeContacts(contacts))

  const mergeMessages = (msgs) => {
    for (const msg of msgs || []) {
      const jid = msg.key?.remoteJid
      if (!jid) continue
      if (!store.messages.has(jid)) store.messages.set(jid, [])
      const arr = store.messages.get(jid)
      if (!arr.find(m => m.key?.id === msg.key?.id)) arr.push(msg)
    }
  }
  sock.ev.on('messages.set', ({ messages }) => mergeMessages(messages))

  let historyDone = false
  let idleTimer   = null

  const scheduleIdleCheck = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (!historyDone) {
        historyDone = true
        finishSync(store)
      }
    }, 45_000)
  }

  sock.ev.on('messaging-history.set', ({ chats, contacts, messages, isLatest }) => {
    mergeContacts(contacts || [])
    mergeMessages(messages || [])

    let totalMsgs = 0
    for (const [, msgs] of store.messages) totalMsgs += msgs.length
    process.stdout.write(
      `  History: ${store.messages.size} chats | ${totalMsgs} total msgs | +${(messages || []).length} batch\r`
    )

    // Don't trust isLatest — WhatsApp often sends it before all history arrives.
    // Rely on idle timeout instead: export only when no new batches for 45s.
    if (isLatest) {
      console.log(`\n  WhatsApp signaled isLatest — waiting 45s for any remaining batches...`)
    }

    scheduleIdleCheck()
  })

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      armOpenDeadline(sock)
      process.stdout.write('\x1Bc')
      console.log('────────────────────────────────────────────────────────')
      console.log('  whatsapp-vault-sync — Scan to connect')
      console.log('────────────────────────────────────────────────────────')
      console.log('  On your phone:')
      console.log('  Settings › Linked Devices › Link a Device\n')
      qrcodeTerminal.generate(qr, { small: true })
      console.log('\n  (QR expires in ~20 s and refreshes automatically)\n')
      // Persist the raw QR string so external tools (PNG renderer, browser preview)
      // can pick it up without parsing the terminal ASCII art. The file is rewritten
      // on every QR rotation, so consumers should watch its mtime.
      // The QR is a live credential: whoever scans it while valid links their own
    // device to this account. Never write it to /tmp (mode 1777).
    try {
      const qrPath = process.env.WA_QR_PATH || path.join(__dir, '.pair', 'qr-raw.txt')
      fs.mkdirSync(path.dirname(qrPath), { recursive: true, mode: 0o700 })
      fs.writeFileSync(qrPath, qr, { mode: 0o600 })
    } catch {}
    }

    if (connection === 'open') {
      currentOpened = true
      clearTimeout(openDeadline)
      clearTimeout(neverOpened)
      if (sessionBornHere) {
        const metadata = path.join(AUTH_DIR, '.baileys-version')
        const temp = `${metadata}.tmp-${process.pid}`
        fs.writeFileSync(temp, `${LOADED_BAILEYS_VERSION}\n`, { mode: 0o600 })
        fs.renameSync(temp, metadata)
        fs.chmodSync(metadata, 0o600)
      }
      console.log('\nConnected. Receiving history...\n')
      setTimeout(() => {
        if (!historyDone) {
          historyDone = true
          if (idleTimer) clearTimeout(idleTimer)
          finishSync(store)
        }
      }, 120_000)
    }

    if (connection === 'close') {
      clearTimeout(openDeadline)
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        console.log('\nLogged out. To link the phone again, run: python3 wa-fix.py repair')
        try { protectSensitiveFiles() } finally { process.exit(1) }
      }
      console.log('Connection dropped — reconnecting...')
      setTimeout(connect, 3_000)
    }
  })
}

process.on('unhandledRejection', (err) => {
  if (isBaileysRequestRejection(err)) {
    console.warn('Baileys request failed in background; sync remains available')
    if (currentSock && !currentOpened) endSocket(currentSock)
    return
  }
  console.error('\nUnhandled rejection:', err && err.message ? err.message : err)
  try { protectSensitiveFiles() } finally { process.exit(1) }
})

connect().catch(err => {
  console.error('\nFatal error:', err.message)
  try { protectSensitiveFiles() } finally { process.exit(1) }
})
