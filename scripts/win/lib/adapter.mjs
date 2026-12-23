/**
 * whatsapp-vault-connector
 * Copyright (c) 2026 Danny Bravo
 * MIT License — see LICENSE
 * https://github.com/danilobrando/whatsapp-vault-connector
 */

/**
 * The real Baileys adapter — the only file in `win/` that imports the WhatsApp
 * library. Everything else talks to the object this returns, which is why the
 * test suite can run the whole CLI against a double with no network.
 *
 * It is read-only by construction: there is no outgoing command or message-sending call and
 * no IPC that accepts a message. The build script enforces that absence at
 * package time (`check-readonly.mjs`).
 */
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { isAllowed } from './allowlist.mjs'
import { rmrf, writeFileAtomic } from './fsutil.mjs'

const require = createRequire(import.meta.url)

async function loadBaileys() {
  const baileys = await import('@whiskeysockets/baileys')
  const makeWASocket = baileys.makeWASocket ?? baileys.default?.default ?? baileys.default
  if (typeof makeWASocket !== 'function') {
    const err = new Error('Baileys makeWASocket not found')
    err.kind = 'bad-session'
    throw err
  }
  return { baileys, makeWASocket }
}

function tagged(kind, message) {
  const err = new Error(message)
  err.kind = kind
  return err
}

function maskFromJid(jid) {
  const digits = String(jid || '').split(/[:@]/)[0].replace(/\D/g, '')
  if (!digits) return null
  return `+${'*'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`
}

function readCreds(authDir, BufferJSON) {
  const file = path.join(authDir, 'creds.json')
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'), BufferJSON.reviver)
  } catch {
    return null
  }
}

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

// ── Message mapping ──────────────────────────────────────────────────────────

function extractDocument(m) {
  const d = m.documentMessage
  if (!d) return null
  return { kind: 'document', fileName: d.fileName || 'documento', mime: d.mimetype || null, raw: d }
}

function extractAttachment(m) {
  if (m.documentMessage) return extractDocument(m)
  if (m.imageMessage) return { kind: 'image', fileName: 'imagen.jpg', mime: m.imageMessage.mimetype || null }
  if (m.videoMessage) return { kind: 'video', fileName: 'video.mp4', mime: m.videoMessage.mimetype || null }
  if (m.audioMessage) return { kind: 'audio', fileName: m.audioMessage.ptt ? 'nota-de-voz.opus' : 'audio.opus', mime: m.audioMessage.mimetype || null }
  if (m.stickerMessage) return { kind: 'sticker', fileName: 'sticker.webp', mime: m.stickerMessage.mimetype || null }
  return null
}

const SILENT_LOGGER = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this } }

async function downloadDocument(sock, msg, baileys) {
  try {
    return await baileys.downloadMediaMessage(msg, 'buffer', {}, { logger: SILENT_LOGGER, reuploadRequest: sock.updateMediaMessage })
  } catch {
    return null
  }
}

function extractText(m) {
  if (m.conversation) return m.conversation
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text
  if (m.imageMessage) return m.imageMessage.caption || ''
  if (m.videoMessage) return m.videoMessage.caption || ''
  if (m.documentMessage) return m.documentMessage.caption || ''
  return ''
}

function authorFor(msg, contacts, senderName) {
  if (msg.key?.fromMe) return senderName
  const jid = msg.key?.participant || msg.key?.remoteJid
  const bare = String(jid || '').split('@')[0]
  const c = contacts[jid] || contacts[`${bare}@s.whatsapp.net`]
  return msg.pushName || c?.notify || c?.name || `+${bare}`
}

async function mapMessage(sock, msg, contacts, senderName, baileys) {
  const ts = Number(msg.messageTimestamp) || 0
  const m = msg.message || {}
  const attachment = extractAttachment(m)
  const text = extractText(m)
  const fromMe = !!msg.key?.fromMe
  const author = authorFor(msg, contacts, senderName)

  if (attachment && attachment.kind === 'document' && fromMe) {
    // Documents arrive from the send path; in read-only mode we still receive
    // third-party documents, so only fetch for inbound messages.
  }
  if (attachment && attachment.kind === 'document') {
    attachment.data = await downloadDocument(sock, msg, baileys)
    delete attachment.raw
  }

  if (!text && !attachment) return null
  return { ts, fromMe, author, text, system: false, attachment }
}

// ── Adapter ──────────────────────────────────────────────────────────────────

// >>> offline-buffer
// Guard Baileys 6.7.24's offline event buffer without touching its internals.
function bufferCapMs(raw) {
  if (raw === undefined || raw === '') return 30_000
  if (!/^[1-9]\d*$/.test(String(raw))) return 30_000
  const seconds = Number(raw)
  return Number.isSafeInteger(seconds) && seconds <= 3600 ? seconds * 1000 : 30_000
}

function protectOfflineBuffer(sock, { env = process.env, log = () => {}, timers = globalThis } = {}) {
  const cap = bufferCapMs(env.WA_OFFLINE_BUFFER_MAX_SECONDS)
  let started = 0
  let count = 0
  let forcedFlushes = 0
  let active = true
  let stopped = false
  let tick = null
  const originalEmit = sock.ev.emit
  sock.ev.emit = function (name, value) {
    if (active && name === 'messages.upsert' && sock.ev.isBuffering?.()) count += value?.messages?.length || 0
    return originalEmit.call(this, name, value)
  }
  const sync = () => {
    if (!sock.ev.isBuffering?.()) { started = 0; count = 0; return false }
    if (!started) started = Date.now()
    return true
  }
  const flush = (forced = false) => {
    if (!active || !sync()) return false
    const durationSeconds = Math.round((Date.now() - started) / 1000)
    const messages = count
    let didFlush = false
    // A throwing listener must not stop the timer, crash the daemon or keep the
    // caller from scheduling its reconnect.
    try { didFlush = sock.ev.flush() } catch { log({ messages }, 'Offline event buffer flush failed') }
    started = 0
    count = 0
    if (didFlush) {
      if (forced) forcedFlushes++
      log({ messages, durationSeconds, forced }, 'Offline event buffer flushed')
    }
    return didFlush
  }
  // Baileys emits CB:status only if the stanza is received. Its 6.7.24
  // handlers do not subscribe to this tag. If a newer version does, defer.
  const onStatus = (node) => {
    if (node?.tag !== 'status' || !node.attrs?.id) return
    if (sock.ws.listenerCount?.('CB:status') > 1) return
    Promise.resolve().then(() => sock.sendMessageAck(node)).catch(() => {
      log({}, 'Status stanza ack failed')
    })
  }
  // A missing hook must never keep the connector from connecting.
  sock.ws?.on?.('CB:status', onStatus)
  const open = () => {
    if (!active || stopped || tick) return
    sync()
    tick = timers.setInterval(() => {
      if (!active || !sync()) return
      if (Date.now() - started >= cap) flush(true)
    }, Math.min(1000, Math.max(100, Math.floor(cap / 4))))
  }
  const close = () => {
    if (!active || stopped) return
    stopped = true
    if (tick) timers.clearInterval(tick)
    tick = null
    sock.ws?.off?.('CB:status', onStatus)
    flush()
  }
  const dispose = () => {
    if (!active) return
    close()
    flush()
    active = false
    sock.ws?.off?.('CB:status', onStatus)
    sock.ev.emit = originalEmit
  }
  return { open, flush, close, dispose, health: () => ({ secondsBuffered: active && sync() ? Math.floor((Date.now() - started) / 1000) : 0, forcedFlushes }) }
}
// <<< offline-buffer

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

export async function createAdapter({ paths, tz = 'America/Bogota', env = process.env, senderName = 'Me' }) {
  const { baileys, makeWASocket } = await loadBaileys()
  const { useAtomicMultiFileAuthState, cleanupAuthTemps } = await import('../../atomic-auth-state.mjs')

  function assertNetwork(err) {
    const msg = String(err && err.message || err)
    if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|fetch failed|network|getaddrinfo/i.test(msg)) {
      return tagged('no-net', msg)
    }
    return err
  }

  async function newSocket(onEvent) {
    fs.mkdirSync(paths.authDir, { recursive: true })
    let auth
    try {
      auth = await useAtomicMultiFileAuthState(paths.authDir)
    } catch (err) {
      throw tagged('bad-session', `Auth store unreadable: ${err.message}`)
    }
    let version
    try {
      version = (await resolveWaWebVersion({ env, fetchLatest: baileys.fetchLatestBaileysVersion })).version
    } catch (err) {
      throw assertNetwork(tagged('no-net', `Cannot determine WhatsApp version: ${err.message}`))
    }
    // `registered` stays false on a QR-linked device; `me.id` is what Baileys checks.
    const linkedAtCreation = !!auth.state?.creds?.me?.id
    const sock = makeWASocket({
      version,
      auth: auth.state,
      logger: SILENT_LOGGER,
      printQRInTerminal: false,
      syncFullHistory: true,
      markOnlineOnConnect: false,
      browser: ['Vault Connector', 'Chrome', '120.0.0'],
      placeholderResendCache: createPlaceholderResendCache({
        canAskPhone: () => {
          const user = String(auth.state?.creds?.me?.id || '').split('@')[0].split(':')[0]
          return !user || fs.existsSync(path.join(paths.authDir, `session-${user}.0.json`))
        },
      }),
    })
    // A full first-link history may take longer than the daemon's cap. The
    // adapter's fetch window ends at 30 s, so guard only subsequent sockets.
    const requestedCap = Number(env.WA_OFFLINE_BUFFER_MAX_SECONDS)
    const captureCap = Number.isInteger(requestedCap) && requestedCap > 0
      ? Math.min(requestedCap, 20) : 8
    const guard = protectOfflineBuffer(sock, { env: { ...env, WA_OFFLINE_BUFFER_MAX_SECONDS: String(captureCap) } })
    sock.offlineBufferGuard = guard
    sock.ev.on('connection.update', ({ connection }) => {
      if (connection === 'open' && linkedAtCreation) guard.open()
      if (connection === 'close') guard.close()
    })
    const end = sock.end.bind(sock)
    sock.end = (...args) => { guard.close(); guard.dispose(); return end(...args) }
    sock.ev.on('creds.update', auth.saveCreds)
    if (onEvent) onEvent(sock)
    return sock
  }

  function attachCollectors(sock) {
    const contacts = {}
    const chats = new Map()
    const chatMeta = new Map()
    const mergeContacts = (list) => { for (const c of list || []) if (c.id) contacts[c.id] = { ...contacts[c.id], ...c } }
    sock.ev.on('contacts.set', ({ contacts: list }) => mergeContacts(list))
    sock.ev.on('contacts.upsert', (list) => mergeContacts(list))
    const mergeChatRecords = (list) => {
      for (const chat of list || []) {
        const jid = chat.id || chat.jid
        if (!jid) continue
        chatMeta.set(jid, { ...chatMeta.get(jid), ...chat })
        if (!chats.has(jid)) chats.set(jid, [])
      }
    }
    const mergeMessages = (list) => {
      for (const msg of list || []) {
        const jid = msg.key?.remoteJid
        if (!jid) continue
        if (!chats.has(jid)) chats.set(jid, [])
        const arr = chats.get(jid)
        if (!arr.find((m) => m.key?.id === msg.key?.id)) arr.push({ __raw: msg })
      }
    }
    sock.ev.on('messaging-history.set', ({ contacts: c, chats: list, messages }) => {
      mergeContacts(c || [])
      mergeChatRecords(list || [])
      mergeMessages(messages || [])
    })
    sock.ev.on('messages.upsert', ({ messages }) => mergeMessages(messages || []))
    return { contacts, chats, chatMeta }
  }

  function nameFor(jid, isGroup, contacts, chatMeta) {
    const bare = jid.split('@')[0]
    const meta = chatMeta?.get(jid) || {}
    return isGroup
      ? (meta.name || meta.subject || contacts[jid]?.name || contacts[jid]?.notify || bare)
      : (meta.name || contacts[jid]?.notify || contacts[jid]?.name || `+${bare}`)
  }

  async function toModel(sock, contacts, chats, chatMeta, allow) {
    const out = []
    for (const [jid, list] of chats) {
      // This is deliberately before mapMessage: a disallowed chat must not
      // cause media downloads, even transiently.
      if (!isAllowed(jid, allow)) continue
      const isGroup = baileys.isJidGroup(jid) || jid.includes('@broadcast')
      const name = nameFor(jid, isGroup, contacts, chatMeta)
      const mensajes = []
      for (const entry of list) {
        const mapped = await mapMessage(sock, entry.__raw, contacts, senderName, baileys)
        if (mapped) mensajes.push(mapped)
      }
      mensajes.sort((a, b) => a.ts - b.ts)
      out.push({ jid, nombre: name, es_grupo: isGroup, mensajes })
    }
    return out
  }

  function toInventory(contacts, chats, chatMeta) {
    const out = []
    for (const [jid] of chats) {
      const isGroup = baileys.isJidGroup(jid) || jid.includes('@broadcast')
      out.push({ jid, nombre: nameFor(jid, isGroup, contacts, chatMeta), es_grupo: isGroup })
    }
    return out
  }

  function disconnectError(code) {
    const badSessionCodes = new Set([
      baileys.DisconnectReason?.badSession,
      baileys.DisconnectReason?.loggedOut,
      baileys.DisconnectReason?.connectionReplaced,
      baileys.DisconnectReason?.forbidden,
      baileys.DisconnectReason?.multideviceMismatch,
      401, 403, 411, 440, 500,
    ])
    if (badSessionCodes.has(code)) return tagged('bad-session', `Session rejected by WhatsApp (${code})`)
    return tagged('no-net', `Connection closed (${code ?? 'unknown'})`)
  }

  function awaitConnection(sock, { onQR, onCode, phone, timeoutMs = 180000 }) {
    return new Promise((resolve, reject) => {
      let settled = false
      let timeout
      const finish = (fn, arg) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        fn(arg)
      }
      sock.ev.on('creds.update', () => {})
      sock.ev.on('connection.update', async (u) => {
        const { connection, lastDisconnect, qr } = u
        if (qr && onQR) await onQR(qr)
        if (qr && phone && onCode) {
          try {
            const code = await sock.requestPairingCode(phone)
            onCode(code)
          } catch (err) { finish(reject, assertNetwork(err)) }
        }
        if (connection === 'open') finish(resolve, { jid: sock.user?.id || null })
        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode
          if (code === baileys.DisconnectReason.restartRequired) {
            // benign; Baileys will reconnect
          } else {
            finish(reject, disconnectError(code))
          }
        }
      })
      timeout = setTimeout(() => finish(reject, tagged('no-net', 'Timed out waiting for WhatsApp')), timeoutMs)
    })
  }

  return {
    name: 'baileys',
    async linked() {
      const creds = readCreds(paths.authDir, baileys.BufferJSON)
      return !!(creds && creds.registered)
    },
    async account() {
      const creds = readCreds(paths.authDir, baileys.BufferJSON)
      const id = creds?.me?.id || creds?.me?.jid || null
      if (!id) return null
      return { jid: id, mask: maskFromJid(id) }
    },
    async linkQR({ onQR } = {}) {
      const sock = await newSocket()
      try {
        await awaitConnection(sock, { onQR })
        return this.account()
      } finally {
        try { await sock.end(undefined) } catch { sock.ws?.close?.() }
      }
    },
    async linkCode(phone, { onCode } = {}) {
      const sock = await newSocket()
      try {
        await awaitConnection(sock, { phone, onCode })
        return this.account()
      } finally {
        try { await sock.end(undefined) } catch { sock.ws?.close?.() }
      }
    },
    async fetchChats({ allow = new Set() } = {}) {
      const sock = await newSocket()
      const { contacts, chats, chatMeta } = attachCollectors(sock)
      let opened = false
      let historyTimer
      try {
        await new Promise((resolve, reject) => {
          let settled = false
          const finish = (fn, value) => {
            if (settled) return
            settled = true
            clearTimeout(historyTimer)
            clearTimeout(timeout)
            fn(value)
          }
          const timeout = setTimeout(() => {
            sock.offlineBufferGuard?.flush()
            if (chats.size) finish(resolve)
            else finish(reject, tagged('no-net', 'Timed out waiting for WhatsApp'))
          }, 30000)
          const finishAfterHistory = () => {
            clearTimeout(historyTimer)
            historyTimer = setTimeout(() => {
              if (opened) finish(resolve)
            }, 3000)
          }
          sock.ev.on('messaging-history.set', finishAfterHistory)
          sock.ev.on('connection.update', (u) => {
            if (u.connection === 'open') {
              opened = true
              historyTimer = setTimeout(() => finish(resolve), 30000)
            }
            if (u.connection === 'close') {
              const code = u.lastDisconnect?.error?.output?.statusCode
              if (code === baileys.DisconnectReason.restartRequired) return
              finish(reject, disconnectError(code))
            }
          })
        })
        if (!opened && !chats.size) throw tagged('no-net', 'WhatsApp never opened a connection')
        sock.offlineBufferGuard?.flush()
        return await toModel(sock, contacts, chats, chatMeta, allow)
      } catch (err) {
        throw assertNetwork(err)
      } finally {
        clearTimeout(historyTimer)
        try { await sock.end(undefined) } catch { sock.ws?.close?.() }
      }
    },
    async fetchChatInventory() {
      const sock = await newSocket()
      const { contacts, chats, chatMeta } = attachCollectors(sock)
      let opened = false
      let historyTimer
      try {
        await new Promise((resolve, reject) => {
          let settled = false
          const finish = (fn, value) => {
            if (settled) return
            settled = true
            clearTimeout(historyTimer)
            clearTimeout(timeout)
            fn(value)
          }
          const timeout = setTimeout(() => {
            sock.offlineBufferGuard?.flush()
            if (chats.size) finish(resolve)
            else finish(reject, tagged('no-net', 'Timed out waiting for WhatsApp'))
          }, 30000)
          sock.ev.on('messaging-history.set', () => {
            clearTimeout(historyTimer)
            historyTimer = setTimeout(() => { if (opened) finish(resolve) }, 3000)
          })
          sock.ev.on('connection.update', (u) => {
            if (u.connection === 'open') {
              opened = true
              historyTimer = setTimeout(() => finish(resolve), 30000)
            }
            if (u.connection === 'close') {
              const code = u.lastDisconnect?.error?.output?.statusCode
              if (code === baileys.DisconnectReason.restartRequired) return
              finish(reject, disconnectError(code))
            }
          })
        })
        if (!opened && !chats.size) throw tagged('no-net', 'WhatsApp never opened a connection')
        sock.offlineBufferGuard?.flush()
        return toInventory(contacts, chats, chatMeta)
      } catch (err) {
        throw assertNetwork(err)
      } finally {
        clearTimeout(historyTimer)
        try { await sock.end(undefined) } catch { sock.ws?.close?.() }
      }
    },
    async logout() {
      try {
        const sock = await newSocket()
        await sock.logout().catch(() => {})
        try { sock.ws?.close?.() } catch {}
      } catch { /* fall through to local wipe */ }
      rmrf(paths.authDir)
      try { await cleanupAuthTemps(paths.authDir) } catch {}
    },
    async stop() {
      writeFileAtomic(paths.stopFile, String(Date.now()), { tempRoot: path.join(paths.stateDir, '.tmp') })
      return { stopRequested: true }
    },
  }
}

export const _internal = { maskFromJid, readCreds, extractAttachment }
