#!/usr/bin/env node
/**
 * whatsapp-vault-connector
 * Copyright (c) 2026 Danny Bravo
 * MIT License — see LICENSE
 * https://github.com/danilobrando/whatsapp-vault-connector
 */

/**
 * WhatsApp Vault Daemon
 *
 * Persistent process that maintains a Baileys connection,
 * listens for real-time messages, and appends them to vault
 * markdown files. Also exposes a Unix socket for sending.
 *
 * Managed by launchd (label configurable per install; default
 * com.whatsapp-connector.daemon).
 */

const baileys = await import('@whiskeysockets/baileys')
let resolveBaileys
try {
  ;({ resolveBaileys } = await import('./lib/baileys-compat.mjs'))
} catch (err) {
  // Older clone-based updaters replace daemon.mjs before they know to copy lib/.
  // Keep this local resolver until the installed updater has made the transition.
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
      isJidStatusBroadcast: read('isJidStatusBroadcast'),
      isJidNewsletter: read('isJidNewsletter'),
      downloadMediaMessage: read('downloadMediaMessage'),
    }
    for (const name of ['makeWASocket', 'useMultiFileAuthState', 'fetchLatestBaileysVersion', 'isJidGroup', 'isJidStatusBroadcast']) {
      if (typeof resolved[name] !== 'function') throw new Error(`Baileys ${name} export not found — incompatible version?`)
    }
    if (!resolved.DisconnectReason || typeof resolved.DisconnectReason !== 'object') throw new Error('Baileys DisconnectReason export not found — incompatible version?')
    return resolved
  }
}
const {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  isJidGroup,
  isJidStatusBroadcast,
  isJidNewsletter,
  downloadMediaMessage,
} = resolveBaileys(baileys)
import pino from 'pino'
import crypto from 'crypto'
import fs from 'fs'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import path from 'path'
import net from 'net'
import { execFile, spawnSync } from 'node:child_process'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'

const __dir = path.dirname(fileURLToPath(import.meta.url))
// Attachment helpers live in lib/. Older clone-based updaters replace daemon.mjs
// before they copy lib/, so the daemon must still start without it: media
// saving then stays inert (no attachment is recognised) until lib/ arrives.
let attachmentInfo = () => null
let mediaCandidateType = () => null
let realRoot = (r) => path.resolve(r)
let recoverDailyReservations = () => {}
let mediaAvailable = false
let mediaMissingAnnounced = false
let dailyReservationsRecovered = false
async function loadMediaStore() {
  try { ({ attachmentInfo, mediaCandidateType, realRoot, recoverDailyReservations } = await import('./lib/media-store.mjs')); mediaAvailable = true; return true }
  catch (err) { if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err; mediaAvailable = false; return false }
}
try {
  await loadMediaStore()
} catch (err) {
  if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err
}
let createHumanSender = () => ({ add() {}, clearOwnRead() {}, send: (sock, jid, content) => sock.sendMessage(jid, content) })
let humanSenderAvailable = true
try { ;({ createHumanSender } = await import('./lib/human-send.mjs')) }
catch (err) { if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err; humanSenderAvailable = false }
// Standard install path: <vault>/connectors/whatsapp/  (this file lives 2 dirs deep)
const VAULT_ROOT = process.env.VAULT_ROOT || path.resolve(__dir, '..', '..')
// Inbox can be overridden via env (e.g. for upgrades from legacy installs that
// kept conversation files under ⚙️ Meta/whatsapp-inbox/).
const WA_INBOX = process.env.WA_INBOX_PATH || path.join(VAULT_ROOT, '⚙️ Meta', 'whatsapp-inbox')
const MEDIA_CONFIG = path.join(__dir, '.media_config.json')
const MEDIA_MAX_BYTES = 25 * 1024 * 1024
const MEDIA_DAILY_BYTES = 500 * 1024 * 1024
function mediaEnabled() { try { return JSON.parse(fs.readFileSync(MEDIA_CONFIG, 'utf8')).saveMedia === true } catch { return false } }
function mediaLimits() { try { const c=JSON.parse(fs.readFileSync(MEDIA_CONFIG,'utf8')); return { max: Number.isSafeInteger(c.mediaMaxMb)&&c.mediaMaxMb>0&&c.mediaMaxMb<=10240?c.mediaMaxMb*1048576:MEDIA_MAX_BYTES, daily: Number.isSafeInteger(c.mediaDailyMb)&&c.mediaDailyMb>0&&c.mediaDailyMb<=10240?c.mediaDailyMb*1048576:MEDIA_DAILY_BYTES } } catch { return {max:MEDIA_MAX_BYTES,daily:MEDIA_DAILY_BYTES} } }
function mediaLogMetadata(source, kind) { return { source: String(source).slice(0,32), ...(kind ? { kind: String(kind).slice(0,16) } : {}) } }
function mediaAuditMetadata(fields) { const keys=['type','size','chatType','chatHash','sha256','reason','errorClass']; return Object.fromEntries(keys.filter(k=>fields[k]!==undefined).map(k=>[k,fields[k]])) }
function safePart(s) { return String(s).normalize('NFKC').replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').replace(/\.\./g, '-').replace(/[^\p{L}\p{N}._ -]/gu, '-').trim().slice(0, 100) || 'unknown' }
async function saveIncomingMedia(msg, jid, ts) {
  let info = null
  let auditMedia = () => {}
  try {
  if (!mediaEnabled()) return null
  if (!mediaAvailable && !await loadMediaStore()) {
    const m=msg?.message||{}, type=m.documentMessage?'document':m.imageMessage?'image':m.audioMessage?(m.audioMessage.ptt?'voice':'audio'):m.videoMessage?'video':m.stickerMessage?'sticker':'unknown'
    const candidate=m.documentMessage||m.imageMessage||m.audioMessage||m.videoMessage||m.stickerMessage
    const hash=crypto.createHash('sha256').update(String(jid)).digest('hex').slice(0,12)
    const fields={type:type||'unknown',size:Number(candidate?.fileLength)||0,chatType:jid.includes('@g.us')?'group':'individual',chatHash:hash,reason:'module_missing'}
    if(!mediaMissingAnnounced){ audit('media.unavailable',mediaAuditMetadata(fields)); mediaMissingAnnounced=true }
    audit('media.skipped',mediaAuditMetadata(fields)); return null
  }
  if (!dailyReservationsRecovered) {
    try { recoverDailyReservations(path.join(__dir,'.media_daily.json'),todayStr()); dailyReservationsRecovered=true }
    catch (e) { audit('media.failed',{reason:'daily_recovery_failed',errorClass:e.name||'Error'}) }
  }
  info=attachmentInfo(msg)
  if (!info) return null
  const hash=crypto.createHash('sha256').update(String(jid)).digest('hex').slice(0,12)
  auditMedia=(event, extra={})=>audit(event,mediaAuditMetadata({type:info.kind,size:info.size,chatType:jid.includes('@g.us')?'group':'individual',chatHash:hash,...extra}))
  const limits=mediaLimits()
  if (info.size>limits.max) { auditMedia('media.skipped',{reason:'too_large'}); return 'archivo no guardado: muy grande' }
  const day=new Date(ts*1000).toLocaleDateString('sv-SE',{timeZone:TZ}); const today=todayStr()
  try {
    const root=realRoot(WA_INBOX), chatPart=safePart(getContactName(jid)), stem=safePart(path.basename(info.name||'file',info.ext))
    const { saveStreamExclusive, downloadStreamWithSocket } = await import('./lib/media-store.mjs')
    const saved=await saveStreamExclusive({root,parts:['adjuntos',chatPart,day],filename:stem+info.ext,source:()=>downloadStreamWithSocket(msg,{downloadMediaMessage,sock,logger}),maxBytes:limits.max,reserveBytes:info.size||limits.max,dailyFile:path.join(__dir,'.media_daily.json'),day:today,dailyMax:limits.daily})
    if(saved.skipped){auditMedia('media.skipped',{reason:saved.skipped});return 'archivo no guardado: muy grande'}
    auditMedia('media.saved',{size:saved.bytes,sha256:saved.sha256})
    return `[${info.kind}: ${path.relative(root,saved.path)}]`
  } catch(e) { try{auditMedia('media.failed',{reason:'io_error',errorClass:/^[A-Za-z0-9_.-]{1,64}$/.test(e?.name||'')?e.name:'Error'})}catch{}; return false }
  } catch(e) { try { if(info) auditMedia('media.failed',{reason:'preparation_error',errorClass:/^[A-Za-z0-9_.-]{1,64}$/.test(e?.name||'')?e.name:'Error'}) } catch {}; return false }
}
// Optional suffix appended to conversation filenames, e.g. " (WhatsApp)".
// Empty by default so existing installs are untouched. Set it in the daemon
// plist to disambiguate WhatsApp files from other notes in a shared vault.
// The read-back below strips it, so contact lookup works either way.
const INBOX_SUFFIX = process.env.WA_INBOX_SUFFIX || ''
// Every file this process creates is private to this user. Baileys rewrites
// the Signal key files every few minutes via plain writeFile with no mode, so
// they were born 0644 and a reactive chmod could never win the race: on
// 2026-09-05 a chmod of 145 key files was undone within minutes. umask is the
// only fix that holds, because it constrains a writer we do not control.
process.umask(0o077)

const AUTH_DIR = path.join(__dir, 'baileys_auth')
const STORE_FILE = path.join(__dir, 'baileys_store.json')
const STATE_FILE = path.join(__dir, '.daemon_state.json')
const LOCK_FILE = path.join(__dir, '.daemon.lock')
// The socket accepts `send` with no authentication, so its directory is the
// only access control there is. /tmp is mode 1777 — every user and every
// process on the machine can reach a socket there. A private run directory
// under the connector is the containment boundary.
const AUDIT_FILE = path.join(__dir, 'audit.jsonl')
const SEND_LIMIT_FILE = path.join(__dir, '.send_limits.json')
// Audit retention. The trail is append-only and grows one line per send, so it
// needs a policy or it becomes an unbounded file of send metadata that nobody
// ever prunes — which is a privacy problem, not just a disk one.
//
// Rotation is by size, retention by age: forensic value here is time-based
// ("who sent what last quarter"), not volume-based. Archives are dated rather
// than a single .1 that each cycle destroys, because an incident can be older
// than one rotation — that mistake already cost this project its forensic
// window once, in the daemon log.
const AUDIT_MAX_BYTES = Number(process.env.WA_AUDIT_MAX_BYTES || 5 * 1024 * 1024)
const AUDIT_RETENTION_DAYS = Number(process.env.WA_AUDIT_RETENTION_DAYS || 90)
const RUN_DIR = path.join(__dir, '.run')
const SOCKET_PATH = process.env.WA_SOCKET_PATH || path.join(RUN_DIR, 'daemon.sock')
const LEGACY_SOCKET_PATH = process.env.WA_LEGACY_SOCKET_PATH || '/tmp/whatsapp-daemon.sock'
const MSGSTORE_FILE = path.join(__dir, '.message_store.json')
const HEARTBEAT_FILE = path.join(__dir, '.daemon_heartbeat')
const PAUSE_FILE = path.join(__dir, '.wa-paused')
const LOGGED_OUT_FILE = path.join(__dir, '.wa-logged-out')
const PROCESS_HISTORY_MS = 7 * 24 * 60 * 60 * 1000
// Product decision D-1714: the connector is generic. Flip this one constant
// only if Danny changes the policy protecting this connector's own credentials.
const PROTECT_OWN_CREDENTIALS = true
const configuredDocumentMax = Number(process.env.WA_DOCUMENT_MAX_BYTES)
const DOCUMENT_MAX_BYTES = process.env.WA_DOCUMENT_MAX_BYTES && Number.isSafeInteger(configuredDocumentMax) && configuredDocumentMax > 0
  ? configuredDocumentMax
  : null

function cleanupOrphanDocumentTemps() {
  try {
    for (const name of fs.readdirSync(RUN_DIR)) {
      if (!/^document-.*\.tmp$/.test(name)) continue
      try { fs.rmSync(path.join(RUN_DIR, name), { force: true }) }
      catch (err) { logger.warn({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Failed to remove orphan document temp') }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.warn({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Failed to scan document temps')
  }
}

function cleanupOrphanMediaTemps() {
  try {
    const root=realRoot(WA_INBOX), base=path.join(root,'adjuntos')
    const walk=(dir,depth=0)=>{ if(depth>2)return; const st=fs.lstatSync(dir); if(!st.isDirectory()||st.isSymbolicLink()||(dir!==root&&!fs.realpathSync(dir).startsWith(root+path.sep)))return
      for(const name of fs.readdirSync(dir)){const full=path.join(dir,name);try{const child=fs.lstatSync(full);if(child.isDirectory()&&!child.isSymbolicLink())walk(full,depth+1);else if(child.isFile()&&/^\.media-[a-f0-9-]+\.tmp$/.test(name)){try{fs.rmSync(full,{force:true})}catch(err){logger.warn({errorClass:err?.name||'Error'},'Failed to clean media temp')}}}catch{}}
    }
    walk(base)
  } catch(err) { if(err?.code!=='ENOENT')logger.warn({errorClass:err?.name||'Error'},'Failed to scan media temps') }
}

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

function ensureAuthVersionBackup() {
  backupAuthVersion({ authDir: AUTH_DIR, version: LOADED_BAILEYS_VERSION, logger })
}

// Tunables. Lower keepAlive than Baileys default (30s) reduces 408 timeouts
// because WhatsApp's server-side timeout is ~30s; missing one ping is fatal.
const KEEPALIVE_INTERVAL_MS = 10_000
const CONNECT_TIMEOUT_MS = 30_000
const DEFAULT_QUERY_TIMEOUT_MS = 60_000
const SEND_ACK_TIMEOUT_MS = 15_000
const MSGSTORE_SAVE_INTERVAL_MS = 30_000
// Heartbeat at 10s (down from 30s) gives the watchdog tighter granularity to
// distinguish "main loop momentarily saturated" from "main loop genuinely
// stuck." Async write (vs sync) prevents the heartbeat itself from contributing
// to event-loop pressure during heavy history-sync processing.
const HEARTBEAT_INTERVAL_MS = 10_000

const logger = pino({
  level: 'info',
  transport: {
    target: 'pino/file',
    options: { destination: path.join(__dir, 'logs', 'daemon.log') },
  },
})

// ── State ────────────────────────────────────────────────────────────────────

let sock = null
let connectionGeneration = 0
let offlineGuard = null
let undecryptableAckGuard = null
let undecryptableAcksTotal = 0
let undecryptableAcksFailed = 0
let lidSenderAcksTotal = 0
let lidSenderAcksFailed = 0
let generalMessageAcksTotal = 0
let generalMessageAcksFailed = 0
const retiringSockets = new Map()
let offlineNodesSeen = 0
let lastOfflineProgressAt = null
let forcedFlushesTotal = 0
let connected = false
let contacts = {}
let jidToFile = new Map()
let processedIds = new Map()
let messageStore = new Map()
// Capacity raised 2026-05-31 from 5,000 → 50,000. Previous cap was tight enough
// that retries for messages older than ~24h could MISS, leaving the recipient
// stuck on "waiting for this message" forever. On-disk cost scales linearly
// (~10MB at 5K → ~100MB at 50K), well within budget for any modern machine.
const MESSAGE_STORE_MAX = 50000
let startedAt = new Date().toISOString()
let reconnectDelay = 3000
let connecting = false          // single-flight guard for connect()
let contactsLoaded = false      // contact store is ~316 MB; parse it once
let reconnectScheduled = false  // exactly one pending reconnect timer
let disconnectedSince = null
let openDeadline = null
let processRuns = []
let currentProcessRun = null
let loggedOutDormant = false
let servicePaused = false

// Disconnect codes worth acting on differently. Deliberately SHORT: a full
// code->action table was tested against this vault's own history and refuted —
// July 2026 was a healthy month (18,900 messages) and still produced 337
// `500 badSession` closes. Treating 500 as "session invalid" and giving up
// would have killed a working connector hundreds of times. So we classify and
// log everything, but only two codes change behaviour.
const DISCONNECT_ACTIONS = {
  515: { klass: 'EXPECTED',  delayMs: 0,      note: 'restartRequired after pairing — reconnect at once' },
  440: { klass: 'CONFLICT',  delayMs: 120000, note: 'connectionReplaced — another device took the slot; back off' },
}

// ── Inbound/outbound signal separation ───────────────────────────────────────
// Added 2026-09-05 after a 28-day outage in which reception was completely
// dead while the daemon reported connected=true the whole time.
//
// The old `lastMessageAt` was written from BOTH the IPC send path and the
// message-ingest path. Because this vault also sends itself scheduled
// reminders, that single field stayed fresh for 28 days of total deafness —
// the alert channel was feeding the blindness. It is deliberately deleted
// rather than reinterpreted: while it exists, someone will use it again.
//
// `lastInboundRealAt` moves ONLY for a message from a third party. Echoes of
// our own phone (fromMe) and our own number are tracked separately: they
// prove the phone<->companion link is alive, but they are NOT evidence that
// anyone reached us.
let lastInboundRealAt = null   // third-party message actually written to vault
let lastOwnEchoAt = null       // echo of a message sent from the user's phone
let lastOutboundAt = null      // message we sent via IPC
let ownJidBare = null          // our own number, resolved on connect
// When the inbound signal first started collecting. The 24h counters are only
// trustworthy once a full window has actually been observed; without this a
// fresh deploy looks identical to a dead connector (zero traffic recorded)
// and would raise a false alarm on its first quiet night. Persisted, so it
// survives the frequent watchdog restarts.
let signalSince = null
let lastPreKeyRepairAt = 0
let preKeyRepairBaseline = 0
let preKeyRepairBaselineStart = 0
let preKeyRepairOutcome = null
let decryptFingerprintKey = crypto.randomBytes(32)
const inboundRing = []         // [{ts, jid}] real inbound, pruned to 24h
const decryptFailRing = []     // One pending entry per HMAC(chat + message id), pruned to 24h
const decryptRecoveredRing = [] // [{ts}] failed messages later received decrypted, pruned to 24h
const unavailableSkippedRing = [] // [{ts}] unavailable nodes whose phone retry was skipped
const RING_WINDOW_MS = 24 * 60 * 60 * 1000

// Bare number/id of a jid: "PHONE_NUMBER@s.whatsapp.net" -> "PHONE_NUMBER"
// Append-only forensic trail for every outbound attempt.
//
// The IPC socket accepts `send` from any process running as this user — that is
// a documented limit, not something a token can fix, since the same process
// could read any token we wrote. What we CAN do is make every send
// attributable after the fact: what went where, when, at whose request, and
// whether it succeeded.
//
// The message body is never recorded — only its length and an 8-char digest, so
// a specific message can be confirmed or ruled out without the audit log
// becoming a second copy of the user's conversations.
function audit(event, fields) {
  try {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...fields,
    }) + '\n'
    fs.appendFileSync(AUDIT_FILE, line, { mode: 0o600 })
  } catch { /* auditing must never break the send path */ }
}
if (!mediaAvailable && !mediaMissingAnnounced) {
  audit('media.unavailable', { reason: 'module_missing' })
  mediaMissingAnnounced = true
}
if (!humanSenderAvailable) audit('human-send.unavailable', { reason: 'module_missing' })

function outboundOptions() {
  try { const c = JSON.parse(fs.readFileSync(MEDIA_CONFIG, 'utf8')); return { readBeforeReply: c.readBeforeReply !== false, humanSend: c.humanSend !== false } }
  catch { return { readBeforeReply: true, humanSend: true } }
}
const humanSender = createHumanSender({ audit })

function takeSendSlot(jid) {
  let config = {}
  try { config = JSON.parse(fs.readFileSync(MEDIA_CONFIG, 'utf8')) } catch {}
  const max = Number.isSafeInteger(config.maxPerHour) && config.maxPerHour > 0 ? config.maxPerHour : 0
  const maxNew = Number.isSafeInteger(config.maxNewRecipientsPerHour) && config.maxNewRecipientsPerHour > 0 ? config.maxNewRecipientsPerHour : 0
  let state = { sends: [], newRecipients: [] }
  try { state = JSON.parse(fs.readFileSync(SEND_LIMIT_FILE, 'utf8')) } catch {}
  const cutoff = Date.now() - 3600000
  state.sends = (Array.isArray(state.sends) ? state.sends : []).filter(ts => Number.isFinite(ts) && ts > cutoff)
  state.newRecipients = (Array.isArray(state.newRecipients) ? state.newRecipients : []).filter(x => Number.isFinite(x.ts) && x.ts > cutoff)
  const fresh = !jidToFile.has(jid)
  const hash = crypto.createHash('sha256').update(jid).digest('hex')
  if (max && state.sends.length >= max) return 'rate_limited'
  if (fresh && maxNew && !state.newRecipients.some(x => x.hash === hash) && state.newRecipients.length >= maxNew) return 'recipient_limit'
  const now = Date.now()
  state.sends.push(now)
  if (fresh && !state.newRecipients.some(x => x.hash === hash)) state.newRecipients.push({ ts: now, hash })
  try {
    const tmp = SEND_LIMIT_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    fs.renameSync(tmp, SEND_LIMIT_FILE)
    fs.chmodSync(SEND_LIMIT_FILE, 0o600)
  } catch {}
  return null
}

function bodyDigest(text) {
  try {
    return crypto.createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 8)
  } catch { return null }
}

function jidBare(jid) {
  return String(jid || '').split('@')[0].split(':')[0]
}

// Record a Signal decryption failure. This is the EARLIEST possible signal of
// session drift — it fires within minutes, where inbound silence takes hours.
// Failures in the first moments after a start are expected: WhatsApp re-delivers
// a backlog encrypted with sessions that were mid-rotation when the process went
// away. Counting those as drift means any maintenance restart blocks sending for
// an hour — observed on 2026-09-07, when six controlled restarts during a Baileys
// upgrade produced 58 failures/h and the daemon began refusing sends while
// reception was demonstrably fine (41 messages in the following 15 minutes).
// They are still recorded; they just do not vote on the drift verdict.
const DECRYPT_GRACE_MS = Number(process.env.WA_DECRYPT_GRACE_MS ?? 180000)

// >>> message-failure-accounting
function decryptMessageFingerprint(jid, msgId) {
  const bare = jidBare(jid)
  const kind = String(jid || '').endsWith('@g.us') ? 'group' : 'individual'
  return crypto.createHmac('sha256', decryptFingerprintKey)
    .update(`${kind}:${bare}\0${String(msgId || '')}`).digest('hex')
}

function pushDecryptFail(jid, msgId, reason) {
  const now = Date.now()
  const grace = (now - new Date(startedAt).getTime()) < DECRYPT_GRACE_MS
  const bare = jidBare(jid)
  const kind = String(jid || '').endsWith('@g.us') ? 'group' : 'individual'
  const chat = crypto.createHmac('sha256', decryptFingerprintKey).update(`${kind}:${bare}`).digest('hex').slice(0, 10)
  const message = decryptMessageFingerprint(jid, msgId)
  if (decryptFailRing.some(entry => entry.message === message)) return false
  decryptFailRing.push({ ts: now, message, chat, kind, fingerprintVersion: 3, reason: String(reason || 'unknown'), grace })
  return true
}

function recoverDecryptFail(jid, msgId) {
  const message = decryptMessageFingerprint(jid, msgId)
  const index = decryptFailRing.findIndex(entry => entry.message === message)
  if (index < 0) return false
  decryptFailRing.splice(index, 1)
  decryptRecoveredRing.push({ ts: Date.now() })
  return true
}
// <<< message-failure-accounting

// Steady-state rate: what the drift verdict is allowed to see.
function countDecryptSteady(ms) {
  const cutoff = Date.now() - ms
  let n = 0
  for (let i = decryptFailRing.length - 1; i >= 0 && decryptFailRing[i].ts >= cutoff; i--) {
    if (!decryptFailRing[i].grace) n++
  }
  return n
}

// Prune both rings. Called from the heartbeat tick (every 10s), never from the
// messages.upsert hot path — that handler already rewrites the conversation
// file and serialises the message store, and extra work there would push the
// event loop past the watchdog's staleness threshold. The observer must not
// degrade the observed.
function pruneRings() {
  const cutoff = Date.now() - RING_WINDOW_MS
  while (inboundRing.length && inboundRing[0].ts < cutoff) inboundRing.shift()
  while (decryptFailRing.length && decryptFailRing[0].ts < cutoff) decryptFailRing.shift()
  while (decryptRecoveredRing.length && decryptRecoveredRing[0].ts < cutoff) decryptRecoveredRing.shift()
  while (unavailableSkippedRing.length && unavailableSkippedRing[0].ts < cutoff) unavailableSkippedRing.shift()
}

// >>> process-history-health
function processHistoryHealth() {
  const now = Date.now()
  const starts24h = processRuns.filter(run => {
    const ts = new Date(run.startedAt).getTime()
    return Number.isFinite(ts) && ts >= now - 86400000
  }).length
  const crashes = processRuns.filter(run => {
    const ts = new Date(run.endedAt || '').getTime()
    return run.clean === false && run.reason !== 'logged_out' && Number.isFinite(ts)
  })
  return {
    starts24h,
    crashes1h: crashes.filter(run => new Date(run.endedAt).getTime() >= now - 3600000).length,
    crashes24h: crashes.filter(run => new Date(run.endedAt).getTime() >= now - 86400000).length,
  }
}
// <<< process-history-health

function countSince(ring, ms) {
  const cutoff = Date.now() - ms
  let n = 0
  for (let i = ring.length - 1; i >= 0 && ring[i].ts >= cutoff; i--) n++
  return n
}

function countDecryptBetween(start, end) {
  return decryptFailRing.filter(e => !e.grace && e.ts >= start && e.ts < end).length
}

function countDecryptAfter(start, end) {
  return decryptFailRing.filter(e => !e.grace && e.ts > start && e.ts < end).length
}

// Health snapshot shared by the heartbeat file and the IPC status response, so
// both surfaces can never disagree about what "healthy" means.
function inboundHealth() {
  if (preKeyRepairOutcome?.ok && !preKeyRepairOutcome.evaluated && Date.now() >= preKeyRepairOutcome.at + 15 * 60 * 1000) {
    const posterior = countDecryptAfter(preKeyRepairOutcome.at, preKeyRepairOutcome.at + 15 * 60 * 1000)
    preKeyRepairOutcome = { ...preKeyRepairOutcome, evaluated: true, rateAfter: posterior,
      needsQuestion: posterior > 0 && posterior >= preKeyRepairBaseline }
    try { saveState() } catch { /* status must remain available */ }
  }
  if (preKeyRepairOutcome?.needsQuestion && Date.now() > preKeyRepairOutcome.at + 30 * 60 * 1000) {
    preKeyRepairOutcome = { ...preKeyRepairOutcome, needsQuestion: false }
    try { saveState() } catch { /* status must remain available */ }
  }
  // Silence is measured from the most recent real inbound, or from the first
  // observed signal / daemon start when no real inbound has arrived yet.
  const quietOrigin = lastInboundRealAt || signalSince || startedAt
  const quietForHours = quietOrigin
    ? Math.max(0, (Date.now() - new Date(quietOrigin).getTime()) / 3600000)
    : null
  return {
    mediaAvailable,
    lastInboundRealAt,
    quietForHours,
    inboundQuiet: quietForHours !== null && quietForHours >= 18,
    lastOwnEchoAt,
    lastOutboundAt,
    inboundReal1h: countSince(inboundRing, 60 * 60 * 1000),
    inboundReal24h: inboundRing.length,
    inboundRealJids24h: new Set(inboundRing.map(e => e.jid)).size,
    decryptFail1h: countSince(decryptFailRing, 60 * 60 * 1000),
    decryptFail1hSteady: countDecryptSteady(60 * 60 * 1000),
    decryptFail24h: decryptFailRing.length,
    decryptRecovered24h: decryptRecoveredRing.length,
    unavailableSkipped24h: unavailableSkippedRing.length,
    decryptReceptionDegraded: countDecryptSteady(60 * 60 * 1000) >= DRIFT_DECRYPT_1H,
    preKeyRepairNeedsRelinkQuestion: Boolean(preKeyRepairOutcome?.needsQuestion && Date.now() <= preKeyRepairOutcome.at + 30 * 60 * 1000),
    decryptFailureChats1h: [...new Map(decryptFailRing.filter(e => e.ts >= Date.now() - 3600000 && !e.grace).map(e => [`${e.kind}:${e.chat}`, { kind: e.kind, fingerprint: e.chat }])).values()],
    daemonStartedAt: startedAt,
    disconnectedSince,
    signalSince,
    signalWindowComplete: Boolean(signalSince && (Date.now() - new Date(signalSince).getTime()) >= RING_WINDOW_MS),
    ...processHistoryHealth(),
  }
}

// Recover the display name from a conversation filename, tolerating both the
// configured suffix and the legacy " (2)" disambiguation counter.
function stripInboxSuffix(file) {
  let name = file.replace(/\.md$/, '')
  if (INBOX_SUFFIX && name.endsWith(INBOX_SUFFIX)) name = name.slice(0, -INBOX_SUFFIX.length)
  return name.replace(/ \(WhatsApp\)$/, '').replace(/ \(\d+\)$/, '')
}

// ── Explicit daemon state machine ────────────────────────────────────────────
// Added 2026-05-31 after observing that under recurring session drift the
// daemon happily accepted IPC sends that would silently end up in "waiting
// for this message" on the user's phone. With explicit DRIFT_DETECTED, the
// daemon now refuses sends with a clear error pointing to `wa-fix repair`
// instead of leaving messages in undefined-behaviour limbo.
//
// States:
//   STARTING       — process boot, before first connection.update
//   CONNECTED      — handshake OK, sends allowed
//   RECONNECTING   — socket closed, waiting on backoff
//   DRIFT_DETECTED — enough steady-state decryption failures to prove messages fail; sends rejected
const DAEMON_STATE = {
  STARTING: 'STARTING',
  CONNECTED: 'CONNECTED',
  RECONNECTING: 'RECONNECTING',
  UNSTABLE: 'UNSTABLE',
  DRIFT_DETECTED: 'DRIFT_DETECTED',
}
let daemonState = DAEMON_STATE.STARTING

// Rolling timestamps of recent reconnects and successful sends are used to
// surface instability; neither alone proves Signal session drift.
const DRIFT_WINDOW_MS = 5 * 60 * 1000  // 5 minutes
const DRIFT_RECONNECT_THRESHOLD = 4

// Evidence thresholds for declaring the Signal session actually broken.
//
// The original rule was "many reconnects AND zero successful sends". That
// invariant is false: zero successful sends usually means nobody tried to send
// anything, not that sending is broken. Observed 2026-09-05 — five reconnects
// from transient network timeouts (codes 408/405) with nobody sending put the
// daemon into DRIFT_DETECTED and made it refuse outbound, while reception was
// demonstrably fine (447 inbound from 29 contacts that day).
//
// Drift requires POSITIVE evidence that messages are not getting through:
// undecryptable messages piling up. A long inbound silence stays visible in
// health checks, but alone it does not prove a failure and must not block sends.
const DRIFT_DECRYPT_1H = 10              // reception degradation notice threshold
const recentReconnects = []  // array of unix ms timestamps
const recentSuccessfulSends = []  // array of unix ms timestamps

function _trimWindow(arr, now) {
  const cutoff = now - DRIFT_WINDOW_MS
  while (arr.length > 0 && arr[0] < cutoff) arr.shift()
}

function _recomputeDaemonState(reason) {
  if (loggedOutDormant || servicePaused) return
  const prev = daemonState
  const now = Date.now()
  _trimWindow(recentReconnects, now)
  _trimWindow(recentSuccessfulSends, now)

  // Positive evidence that the Signal session is broken.
  // Steady-state only: post-restart renegotiation churn must not read as drift.
  const decrypt1h = countDecryptSteady(60 * 60 * 1000)
  const driftEvidence = null // Inbound decryption failures do not establish outbound failure.

  let next = daemonState
  if (!connected) {
    next = DAEMON_STATE.RECONNECTING
  } else if (recentReconnects.length >= DRIFT_RECONNECT_THRESHOLD) {
    // Churning, but nothing proves messages are failing. Surfaced, not blocking:
    // refusing sends here would punish the user for a flaky network.
    next = DAEMON_STATE.UNSTABLE
  } else {
    next = DAEMON_STATE.CONNECTED
  }

  if (next !== prev) {
    daemonState = next
    logger.warn({
      from: prev, to: next, reason,
      reconnectsInWindow: recentReconnects.length,
      successfulSendsInWindow: recentSuccessfulSends.length,
      decryptFail1h: decrypt1h,
      driftEvidence,
    }, 'Daemon state transition')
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

function todayStr() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: TZ })
}

function sanitizeFilename(name) {
  return name.replace(/[/\\?%*:|"<>[\]]/g, '-').trim() || 'Unknown'
}

// ── Message text extraction (same as sync.mjs) ──────────────────────────────

function extractText(msg) {
  if (!msg?.message) return null
  const m = msg.message
  if (m.conversation)              return m.conversation
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text
  if (m.imageMessage)              return m.imageMessage.caption ? `[Image: ${m.imageMessage.caption}]` : '[Image]'
  if (m.videoMessage)              return m.videoMessage.caption ? `[Video: ${m.videoMessage.caption}]` : '[Video]'
  if (m.audioMessage)              return m.audioMessage.ptt ? '[Voice note]' : '[Audio]'
  if (m.documentMessage)           return `[Document: ${m.documentMessage.fileName || 'file'}]`
  if (m.stickerMessage)            return '[Sticker]'
  if (m.contactMessage)            return `[Contact shared: ${m.contactMessage.displayName}]`
  if (m.locationMessage)           return '[Location]'
  if (m.pollCreationMessage)       return `[Poll: ${m.pollCreationMessage.name}]`
  if (m.ephemeralMessage)          return extractText({ message: m.ephemeralMessage.message })
  if (m.viewOnceMessage)           return '[View-once media]'
  if (m.viewOnceMessageV2)         return '[View-once media]'
  if (m.reactionMessage)           return null
  if (m.protocolMessage)           return null
  if (m.pollUpdateMessage)         return null
  return null
}

// ── Contact resolution ───────────────────────────────────────────────────────

function getContactName(jid) {
  const bare = jid.split('@')[0]
  const c = contacts[jid]
           || contacts[bare + '@s.whatsapp.net']
           || contacts[bare + '@c.us']
  return c?.notify || c?.name || c?.pushName || ('+' + bare)
}

function getSenderName(msg, isGroup) {
  if (msg.key?.fromMe) return SENDER_NAME
  if (isGroup && msg.key?.participant) {
    return msg.pushName || getContactName(msg.key.participant)
  }
  return msg.pushName || getContactName(msg.key?.remoteJid)
}

// ── JID-to-file index ────────────────────────────────────────────────────────

function buildFileIndex() {
  jidToFile.clear()
  if (!fs.existsSync(WA_INBOX)) return

  const phoneToFiles = new Map()

  for (const file of fs.readdirSync(WA_INBOX)) {
    if (!file.endsWith('.md')) continue
    const fullPath = path.join(WA_INBOX, file)
    let content
    try { content = fs.readFileSync(fullPath, 'utf8') } catch { continue }

    const jidMatch = content.match(/jid:\s*"?([^\s"]+)"?/)
    if (jidMatch) {
      jidToFile.set(jidMatch[1], fullPath)
      continue
    }

    const phoneMatch = content.match(/phone:\s*"?\+?(\d+)"?/)
    if (phoneMatch) {
      const phone = phoneMatch[1]
      const jid = phone + '@s.whatsapp.net'
      const countMatch = content.match(/message_count:\s*(\d+)/)
      const count = countMatch ? parseInt(countMatch[1]) : 0

      if (!phoneToFiles.has(phone)) phoneToFiles.set(phone, [])
      phoneToFiles.get(phone).push({ path: fullPath, count })
    }
  }

  for (const [phone, files] of phoneToFiles) {
    files.sort((a, b) => b.count - a.count)
    const jid = phone + '@s.whatsapp.net'
    if (!jidToFile.has(jid)) {
      jidToFile.set(jid, files[0].path)
    }
  }

  logger.info({ indexSize: jidToFile.size }, 'File index built')
}

function resolveFilePath(jid, displayName) {
  if (jidToFile.has(jid)) return jidToFile.get(jid)

  fs.mkdirSync(WA_INBOX, { recursive: true })
  const phone = jid.split('@')[0]
  const isGroup = isJidGroup(jid) || jid.includes('@broadcast')
  const today = todayStr()

  const frontmatter = [
    '---',
    `type: whatsapp-conversation`,
    `contact: "${displayName}"`,
    // Record the AUTHORITATIVE jid for every conversation, not just groups.
    //
    // Until v2.12.0 only groups got `jid:`; everyone else got `phone: "+<digits>"`,
    // which silently discarded the domain. WhatsApp identifies newer contacts with
    // LIDs (privacy identifiers, ~14-16 digits) whose jid ends in @lid — so a LID
    // contact was stored as a phone, and the index rebuilt it as
    // <digits>@s.whatsapp.net: a number that does not exist. The daemon then logged
    // "Outbound message sent + persisted" with no error while the message went
    // nowhere. Measured on this vault: 822 of 1,659 conversation files had a
    // recoverable jid that did not match what the index was inferring.
    //
    // `phone:` is still written for real phone numbers, because it is what makes a
    // contact dialable and existing tooling reads it.
    `jid: "${jid}"`,
    ...(jid.endsWith('@s.whatsapp.net') ? [`phone: "+${phone}"`] : []),
    `message_count: 0`,
    `first_message: ${today}`,
    `last_message: ${today}`,
    `last_sync: ${today}`,
    `status: pending`,
    '---',
    '',
    `# WhatsApp — ${displayName}`,
    '',
    '## Mensajes',
    '',
  ].join('\n')

  let filePath = path.join(WA_INBOX, sanitizeFilename(displayName) + INBOX_SUFFIX + '.md')

  // NEVER clobber an existing conversation. Reaching here means the index has
  // no entry for this jid — but a file can exist at the computed path anyway if
  // its frontmatter was unreadable, was written by an older version, or came
  // from a history export that recorded the id differently. Blindly writing the
  // empty frontmatter over it would silently destroy months of conversation.
  // Adopt the file if it turns out to be the same conversation; otherwise step
  // aside to a suffixed name and let the human reconcile.
  if (fs.existsSync(filePath)) {
    try {
      const head = fs.readFileSync(filePath, 'utf8').slice(0, 600)
      const known = head.match(/jid:\s*"?([^\s"]+)"?/)?.[1]
        || (head.match(/phone:\s*"?\+?(\d+)"?/)?.[1] ?? null)
      if (known && (known === jid || known === phone)) {
        logger.info({ jid, file: path.basename(filePath) }, 'Adopted existing conversation file')
        jidToFile.set(jid, filePath)
        return filePath
      }
    } catch { /* unreadable — fall through to the safe rename below */ }
    let n = 2
    while (fs.existsSync(path.join(WA_INBOX, sanitizeFilename(displayName) + INBOX_SUFFIX + ` (${n})` + '.md'))) n++
    filePath = path.join(WA_INBOX, sanitizeFilename(displayName) + INBOX_SUFFIX + ` (${n})` + '.md')
    logger.warn({ jid, file: path.basename(filePath) },
                'Name collision with a different conversation; wrote to a new file instead of overwriting')
  }

  fs.writeFileSync(filePath, frontmatter, 'utf8')
  jidToFile.set(jid, filePath)
  logger.info({ jid, file: path.basename(filePath) }, 'Created new conversation file')
  return filePath
}

// ── Append message to vault file ─────────────────────────────────────────────

function appendMessage(jid, senderName, text, timestamp) {
  const isGroup = isJidGroup(jid) || jid.includes('@broadcast')
  const displayName = isGroup
    ? (contacts[jid]?.name || contacts[jid]?.notify || jid.split('@')[0])
    : getContactName(jid)

  const filePath = resolveFilePath(jid, displayName)
  let content = fs.readFileSync(filePath, 'utf8')

  const date = formatDate(timestamp)
  const time = formatTime(timestamp)
  const line = `**${time}** ${senderName}: ${text}`

  const dateHeader = `### ${date}`
  if (content.includes(dateHeader)) {
    const headerIdx = content.indexOf(dateHeader)
    const nextHeaderIdx = content.indexOf('\n### ', headerIdx + dateHeader.length)
    if (nextHeaderIdx === -1) {
      content = content.trimEnd() + '\n' + line + '\n'
    } else {
      content = content.slice(0, nextHeaderIdx).trimEnd() + '\n' + line + '\n' + content.slice(nextHeaderIdx)
    }
  } else {
    content = content.trimEnd() + '\n\n' + dateHeader + '\n\n' + line + '\n'
  }

  // Update frontmatter counters
  content = content.replace(/message_count:\s*\d+/, (m) => {
    const old = parseInt(m.split(':')[1])
    return `message_count: ${old + 1}`
  })
  content = content.replace(/last_message:\s*\S+/, `last_message: ${date}`)
  content = content.replace(/last_sync:\s*\S+/, `last_sync: ${todayStr()}`)

  // Atomic: write a sibling temp file, then rename. A conversation file can be
  // megabytes, and the watchdog may SIGKILL this process at any moment — a
  // partial write would truncate months of a real conversation with no backup.
  // rename(2) within the same directory is atomic, so a reader sees either the
  // old file or the complete new one.
  const tmpPath = `${filePath}.tmp-${process.pid}`
  fs.writeFileSync(tmpPath, content, 'utf8')
  fs.renameSync(tmpPath, filePath)
}

// ── Dedup tracking ───────────────────────────────────────────────────────────

function loadState() {
  if (fs.existsSync(STATE_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
      const persistedDecryptKeyValid = /^[a-f0-9]{64}$/i.test(raw.decryptFingerprintKey || '')
      if (persistedDecryptKeyValid) {
        decryptFingerprintKey = Buffer.from(raw.decryptFingerprintKey, 'hex')
      }
      processRuns = Array.isArray(raw.processRuns) ? raw.processRuns.filter(run => run && typeof run.startedAt === 'string') : []
      processedIds = new Map(Object.entries(raw.processedIds || {}).map(([jid, ids]) => [jid, Array.isArray(ids) ? ids.slice(-2000) : []]))
      // Restore the inbound signal across restarts so the 24-hour observation
      // window and inbound-freshness health check survive watchdog restarts.
      signalSince = raw.signalSince || null
      lastInboundRealAt = raw.lastInboundRealAt || null
      lastOwnEchoAt = raw.lastOwnEchoAt || null
      lastOutboundAt = raw.lastOutboundAt || null
      lastPreKeyRepairAt = Number(raw.lastPreKeyRepairAt || 0)
      preKeyRepairBaseline = Number(raw.preKeyRepairBaseline || 0)
      preKeyRepairBaselineStart = Number(raw.preKeyRepairBaselineStart || 0)
      preKeyRepairOutcome = raw.preKeyRepairOutcome || null
      const cutoff = Date.now() - RING_WINDOW_MS
      for (const e of raw.inboundRing || []) if (e && e.ts > cutoff) inboundRing.push(e)
      for (const e of raw.decryptRecoveredRing || []) if (e && e.ts > cutoff) decryptRecoveredRing.push(e)
      for (const e of raw.unavailableSkippedRing || []) if (e && e.ts > cutoff) unavailableSkippedRing.push(e)
      // Backfill the grace flag on entries recorded before it existed, using the
      // same rule new entries get: a failure within DECRYPT_GRACE_MS of a process
      // start is renegotiation churn, not drift. Without this, an upgrade's own
      // restarts keep the daemon in DRIFT_DETECTED — refusing sends — for a full
      // hour after the upgrade succeeded. The rule is applied, not the verdict:
      // entries outside that window keep counting.
      const startMs = new Date(raw.startedAt || startedAt).getTime()
      for (const e of raw.decryptFailRing || []) {
        if (!e || e.ts <= cutoff) continue
        if (e.grace === undefined) {
          e.grace = Math.abs(e.ts - startMs) < DECRYPT_GRACE_MS
        }
        if (persistedDecryptKeyValid && e.fingerprintVersion === 3 && typeof e.message === 'string' && /^[a-f0-9]{64}$/.test(e.message)) decryptFailRing.push(e)
      }
      return
    } catch { /* corrupt — start fresh */ }
  }
  processedIds = new Map()
}

function saveState() {
  const obj = {}
  for (const [jid, ids] of processedIds) {
    obj[jid] = ids.slice(-2000)
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify({
    processedIds: obj,
    startedAt,
    signalSince,
    lastInboundRealAt,
    lastOwnEchoAt,
    lastOutboundAt,
    inboundRing,
    decryptFailRing,
    decryptRecoveredRing,
    unavailableSkippedRing,
    decryptFingerprintKey: decryptFingerprintKey.toString('hex'),
    processRuns,
    lastPreKeyRepairAt,
    preKeyRepairBaseline,
    preKeyRepairBaselineStart,
    preKeyRepairOutcome,
  }), 'utf8')
}

// >>> process-run-lifecycle
function beginProcessRun() {
  const now = Date.now()
  const iso = new Date(now).toISOString()
  for (const run of processRuns) {
    if (!run.endedAt) {
      run.endedAt = iso
      run.clean = false
      run.reason = 'unobserved_exit'
    }
  }
  currentProcessRun = { startedAt: iso, endedAt: null, clean: null, reason: null }
  processRuns.push(currentProcessRun)
  processRuns = processRuns.filter(run => {
    const started = new Date(run.startedAt).getTime()
    const ended = new Date(run.endedAt || '').getTime()
    return started >= now - PROCESS_HISTORY_MS || ended >= now - PROCESS_HISTORY_MS
  })
  try { saveState() } catch (err) { logger.warn({ errorClass: err?.name || 'Error' }, 'Could not persist daemon start history') }
}

function finishProcessRun(clean, reason) {
  if (!currentProcessRun || currentProcessRun.endedAt) return
  currentProcessRun.endedAt = new Date().toISOString()
  currentProcessRun.clean = Boolean(clean)
  currentProcessRun.reason = String(reason || (clean ? 'signal' : 'unexpected_exit'))
  try { saveState() } catch (err) { logger.warn({ errorClass: err?.name || 'Error' }, 'Could not persist daemon exit history') }
}
// <<< process-run-lifecycle

// Baileys 6.7.24 checks the actual server inventory and uploads only when it
// falls below its own operational threshold. Persist the throttle in existing
// daemon state so a restart cannot turn one incident into heartbeat retries.
async function maybeRepairPreKeys() {
  const repairSocket = sock
  const repairGeneration = connectionGeneration
  if (!connected || !repairSocket || Date.now() - lastPreKeyRepairAt < 6 * 60 * 60 * 1000) return
  const recent = decryptFailRing.filter(e => !e.grace && e.ts >= Date.now() - 60 * 60 * 1000)
  const invalid = recent.filter(e => /Invalid PreKey ID/i.test(e.reason)).length
  if (invalid < 10 || invalid <= recent.length / 2) return
  if (typeof repairSocket.uploadPreKeys !== 'function') {
    logger.warn({ failures: recent.length, invalidPreKey: invalid }, 'Pre-key repair API unavailable')
    return
  }
  const attemptedAt = Date.now()
  const rateBefore = countDecryptSteady(60 * 60 * 1000)
  preKeyRepairBaselineStart = attemptedAt - 30 * 60 * 1000
  preKeyRepairBaseline = countDecryptBetween(preKeyRepairBaselineStart, attemptedAt - 15 * 60 * 1000)
  preKeyRepairOutcome = { at: attemptedAt, ok: false, evaluated: false }
  if (!connected || sock !== repairSocket || connectionGeneration !== repairGeneration || !repairSocket.ws?.isOpen) return
  lastPreKeyRepairAt = attemptedAt
  saveState()
  const started = Date.now()
  try {
    await repairSocket.uploadPreKeys()
    if (!connected || sock !== repairSocket || connectionGeneration !== repairGeneration || !repairSocket.ws?.isOpen) throw new Error('Socket closed during pre-key upload')
    preKeyRepairOutcome = { at: attemptedAt, ok: true, evaluated: false, rateBefore }
    logger.info({ trigger: 'invalid-prekey-majority', failures: recent.length, invalidPreKey: invalid, rateBefore, durationMs: Date.now() - started }, 'Pre-key batch uploaded')
  } catch (err) {
    preKeyRepairOutcome = { at: attemptedAt, ok: false, evaluated: true, rateBefore }
    logger.warn({ trigger: 'invalid-prekey-majority', failures: recent.length, invalidPreKey: invalid, rateBefore, durationMs: Date.now() - started, errorClass: err?.name || 'Error' }, 'Pre-key repair failed')
  }
  saveState()
}

function isProcessed(jid, msgId) {
  const ids = processedIds.get(jid)
  return ids ? ids.includes(msgId) : false
}

function markProcessed(jid, msgId) {
  if (!processedIds.has(jid)) processedIds.set(jid, [])
  const ids = processedIds.get(jid)
  ids.push(msgId)
  if (ids.length > 2000) ids.splice(0, ids.length - 2000)
}

// ── Persistent messageStore ──────────────────────────────────────────────────
// Baileys' getMessage callback is invoked by WhatsApp when the user's phone
// (or any other companion device) requests a re-send of a message it could
// not decrypt. If we cannot return the original message, the phone is stuck
// on "processing" forever. Persisting the store across restarts is required
// for sender-side sync to survive daemon disconnects.
//
// Buffer fields (e.g. media keys, encrypted payloads) are base64-encoded
// under {__b: '...'} so JSON round-trips losslessly.

function encodeBuffers(value) {
  if (Buffer.isBuffer(value)) return { __b: value.toString('base64') }
  if (value instanceof Uint8Array) return { __b: Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return value.map(encodeBuffers)
  if (value && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value)) out[k] = encodeBuffers(value[k])
    return out
  }
  return value
}

function decodeBuffers(value) {
  if (value && typeof value === 'object') {
    if (typeof value.__b === 'string') return Buffer.from(value.__b, 'base64')
    if (Array.isArray(value)) return value.map(decodeBuffers)
    const out = {}
    for (const k of Object.keys(value)) out[k] = decodeBuffers(value[k])
    return out
  }
  return value
}

function loadMessageStore() {
  if (!fs.existsSync(MSGSTORE_FILE)) return
  try {
    const raw = JSON.parse(fs.readFileSync(MSGSTORE_FILE, 'utf8'))
    let loaded = 0
    for (const [id, msg] of Object.entries(raw)) {
      messageStore.set(id, decodeBuffers(msg))
      loaded++
    }
    logger.info({ loaded }, 'Loaded persistent messageStore (enables getMessage retry across restarts)')
  } catch (err) {
    logger.warn({ err: err.message }, 'messageStore corrupt; starting fresh')
    messageStore = new Map()
  }
}

let _saveMessageStoreInFlight = false
function saveMessageStore() {
  if (_saveMessageStoreInFlight) return
  _saveMessageStoreInFlight = true
  try {
    const obj = {}
    const entries = Array.from(messageStore.entries())
    const keep = entries.slice(-MESSAGE_STORE_MAX)
    for (const [k, v] of keep) obj[k] = encodeBuffers(v)
    const tmp = MSGSTORE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8')
    fs.renameSync(tmp, MSGSTORE_FILE) // atomic on POSIX
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to save messageStore')
  } finally {
    _saveMessageStoreInFlight = false
  }
}

function rememberMessage(key, message) {
  if (!key?.id || !message) return
  messageStore.set(key.id, message)
  if (messageStore.size > MESSAGE_STORE_MAX) {
    const oldest = messageStore.keys().next().value
    messageStore.delete(oldest)
  }
}

// ── Lock file ────────────────────────────────────────────────────────────────

// >>> lock-owner
// After a power cut the lock survives and its PID can belong to any process.
// Only a node running daemon.mjs from this directory holds it; when ps cannot
// say, a live PID keeps the lock.
function lockHeldBy(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try { process.kill(pid, 0) } catch { return false }
  const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } })
  const ps = run('ps', ['-p', String(pid), '-o', 'args='])
  if (ps.error || ps.status !== 0 || !ps.stdout?.trim()) return true
  const [command, ...args] = ps.stdout.trim().split(/\s+/)
  if (!path.basename(command).startsWith('node') || !args.some(a => path.basename(a) === 'daemon.mjs')) return false
  const lsof = run(fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])
  const cwd = /^n(.+)$/m.exec(lsof.stdout || '')?.[1]
  try {
    const theirs = fs.statSync(cwd), ours = fs.statSync(__dir)
    return theirs.ino === ours.ino && theirs.dev === ours.dev
  } catch { return true }
}
// <<< lock-owner

function acquireLock() {
  if (fs.existsSync(LOCK_FILE)) {
    const pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10)
    if (lockHeldBy(pid)) {
      logger.fatal({ pid }, 'Another daemon is running')
      process.exit(1)
    }
    logger.warn({ stalePid: pid }, 'Removing stale lock file')
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid))
}

function releaseLock() {
  try { fs.unlinkSync(LOCK_FILE) } catch {}
}

// ── Contact search (for IPC send) ───────────────────────────────────────────
//
// Recognizes both individuals (phone <17 digits → @s.whatsapp.net) and groups
// (jid: field or phone field ≥17 digits → @g.us). See mcp-server.mjs for the
// same convention; kept duplicated here so the daemon doesn't depend on the
// MCP layer.

const GROUP_ID_MIN_DIGITS = 17

function _kindFromDigits(digits) {
  return digits.length >= GROUP_ID_MIN_DIGITS ? 'group' : 'individual'
}

function _toJid(idOrPhone, kind) {
  if (kind === 'group' || idOrPhone.length >= GROUP_ID_MIN_DIGITS) {
    return idOrPhone + '@g.us'
  }
  return idOrPhone + '@s.whatsapp.net'
}

function searchContacts(query) {
  const results = []
  const q = query.toLowerCase()

  if (fs.existsSync(WA_INBOX)) {
    for (const file of fs.readdirSync(WA_INBOX)) {
      if (!file.endsWith('.md')) continue
      const name = stripInboxSuffix(file)
      if (!name.toLowerCase().includes(q)) continue
      const content = fs.readFileSync(path.join(WA_INBOX, file), 'utf8')

      const jidMatch = content.match(/jid:\s*"?([^\s"]+)"?/)
      if (jidMatch) {
        const raw = jidMatch[1]
        const fullJid = raw.includes('@') ? raw : raw + '@g.us'
        const kind = fullJid.endsWith('@g.us') ? 'group' : 'individual'
        results.push({ name, jid: fullJid, kind })
        continue
      }

      const phoneMatch = content.match(/phone:\s*"?\+?(\d+)"?/)
      if (phoneMatch) {
        const digits = phoneMatch[1]
        const kind = _kindFromDigits(digits)
        const entry = { name, jid: _toJid(digits, kind), kind }
        if (kind === 'individual') entry.phone = digits
        results.push(entry)
      }
    }
  }

  // Also fold in raw Baileys contact-store entries (live names from WhatsApp)
  for (const [jid, c] of Object.entries(contacts)) {
    const name = c.name || c.notify || ''
    if (name.toLowerCase().includes(q)) {
      if (!results.find(r => r.jid === jid)) {
        const kind = jid.endsWith('@g.us') ? 'group' : 'individual'
        const entry = { name, jid, kind }
        if (kind === 'individual') entry.phone = jid.split('@')[0]
        results.push(entry)
      }
    }
  }

  return results
}

function resolveContact(nameOrPhone) {
  const raw = String(nameOrPhone || '').trim()
  if (!raw) return null

  // Explicit JID
  if (/@(s\.whatsapp\.net|g\.us|lid|broadcast)$/.test(raw)) {
    return {
      jid: raw,
      displayName: raw.split('@')[0],
      kind: raw.endsWith('@g.us') ? 'group' : 'individual',
    }
  }

  // All-digits: distinguish phone vs group ID by length
  const clean = raw.replace(/[+\-\s]/g, '')
  if (/^\d{7,}$/.test(clean)) {
    const kind = _kindFromDigits(clean)
    return {
      jid: _toJid(clean, kind),
      displayName: kind === 'group' ? 'Group ' + clean : '+' + clean,
      kind,
    }
  }

  const results = searchContacts(raw)
  if (results.length === 0) return null
  return { jid: results[0].jid, displayName: results[0].name, kind: results[0].kind }
}

// 3.1.4: a first send to a bare phone JID (no LID mapping, no session yet)
// fails server-side: WhatsApp answers the device/key lookup with <error>, and
// Baileys 6.7.24 surfaces that as a Boom with no status (reported as 500).
// The phone app sends to the contact's LID instead. Before sending to an
// individual @s.whatsapp.net JID, ask onWhatsApp: no account → refuse with
// not_on_whatsapp; a LID → send to the LID. The vault and the audit keep the
// phone JID so the chat file does not split. Lookup failures fall back to the
// phone JID (the pre-3.1.4 behaviour) and are audited.
const PN_LOOKUP_TTL_MS = 6 * 60 * 60 * 1000
const pnLookupCache = new Map()
async function resolveSendTarget(resolved) {
  if (!resolved || resolved.kind !== 'individual' || !String(resolved.jid).endsWith('@s.whatsapp.net')) {
    return { sendJid: resolved?.jid, via: 'direct' }
  }
  const cached = pnLookupCache.get(resolved.jid)
  if (cached && Date.now() - cached.at < PN_LOOKUP_TTL_MS) return cached.value
  if (typeof sock?.onWhatsApp !== 'function') return { sendJid: resolved.jid, via: 'pn-unchecked' }
  let rows
  try {
    rows = await sock.onWhatsApp(resolved.jid)
  } catch (err) {
    audit('send.lookup_failed', { errorClass: safeErrorClass(err), ...sendErrorDetail(err) })
    return { sendJid: resolved.jid, via: 'pn-lookup-failed' }
  }
  const row = Array.isArray(rows) ? rows.find((r) => r && r.exists) : null
  if (!row) return { notOnWhatsApp: true, via: 'absent' }
  const lid = typeof row.lid === 'string' ? row.lid.match(/^(\d+)(?::\d+)?@lid$/) : null
  const value = lid ? { sendJid: `${lid[1]}@lid`, via: 'lid' } : { sendJid: resolved.jid, via: 'pn' }
  pnLookupCache.set(resolved.jid, { at: Date.now(), value })
  return value
}

function safeErrorClass(err) {
  const rawName = typeof err?.name === 'string' ? err.name : 'Error'
  return /^[A-Za-z0-9_.-]{1,64}$/.test(rawName) ? rawName : 'Error'
}

// The server's own error code and reason, which Baileys keeps in err.data /
// err.message while reporting a generic 500. Only a server <error> node
// (integer err.data) is trusted, and only its short condition token such as
// "item-not-found" is kept: any other message may carry message text or
// contact names and is never recorded.
function sendErrorDetail(err) {
  const out = {}
  if (!Number.isInteger(err?.data)) return out
  out.serverCode = err.data
  const msg = typeof err?.message === 'string' ? err.message.trim() : ''
  if (/^[a-z][a-z-]{1,39}$/.test(msg)) out.errMsg = msg
  return out
}

// Resolve the recipient and apply the same connection / drift guard for both
// text and document sends. Keep the state recomputation immediately before the
// outbound guard: stale decrypt evidence must not block a send indefinitely.
function guardOutbound(cmd) {
  if (!sock || !connected) return { reason: cmd.cmd === 'send_document' ? 'not_connected' : 'not-connected' }
  // Re-evaluate first (S3-1054): stale evidence must not keep blocking. Inbound
  // decrypt failures no longer create DRIFT_DETECTED (S3-1064); the 'drift'
  // cause stays in the contract for any state that survives re-evaluation.
  _recomputeDaemonState(cmd.cmd === 'send' ? 'send.guard' : 'send_document.guard')
  if (daemonState === DAEMON_STATE.DRIFT_DETECTED) return { reason: 'drift' }
  const explicit = cmd.jid
    ? {
        jid: cmd.jid,
        displayName: cmd.jid,
        kind: cmd.jid.endsWith('@g.us') ? 'group' : 'individual',
      }
    : null
  const resolved = cmd.cmd !== 'send_document'
    ? (explicit || resolveContact(cmd.to))
    : (explicit || (() => {
        const raw = String(cmd.to || '').trim()
        if (/@(s\.whatsapp\.net|g\.us|lid|broadcast)$/.test(raw) || /^\+?[\d\-\s]{7,}$/.test(raw)) return resolveContact(raw)
        const matches = searchContacts(raw)
        if (matches.length > 1) {
          const exact = matches.filter((entry) => entry.name.toLowerCase() === raw.toLowerCase())
          if (exact.length === 1) return exact[0]
          return { ambiguous: matches.slice(0, 8) }
        }
        return matches[0] || resolveContact(raw)
      })())
  if (resolved?.ambiguous) return resolved
  if (!resolved) return { reason: cmd.cmd === 'send_document' ? 'not_found' : 'contact-not-found' }
  return { resolved }
}

function documentPathExcluded(filePath) {
  if (!PROTECT_OWN_CREDENTIALS) return false
  const target = path.resolve(filePath)
  const protectedDirs = [AUTH_DIR, RUN_DIR]
  const protectedFiles = [STORE_FILE, MSGSTORE_FILE, HEARTBEAT_FILE]
  if (protectedDirs.some((root) => target === root || pathIsInside(root, target)) || protectedFiles.includes(target)) return true
  const components = target.split(path.sep).filter(Boolean)
  return components.some((part) => part === 'baileys_auth' || /^baileys_auth_backup_/i.test(part))
}

function pathIsInside(root, target) {
  const relative = path.relative(root, target)
  return relative !== '' && relative !== '..'
    && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function allowedDocumentRoots() {
  const configured = (process.env.WA_DOCUMENT_ALLOWED_DIRS || '')
    .split(':').map((entry) => entry.trim()).filter(Boolean)
  const roots = configured
  const canonical = new Set()
  for (const root of roots) {
    try {
      const real = fs.realpathSync(root)
      if (fs.statSync(real).isDirectory()) canonical.add(real)
    } catch {}
  }
  return [...canonical]
}

function documentExtension(filePath) {
  const extension = path.extname(String(filePath || '')).toLowerCase()
  return /^\.[a-z0-9]{1,16}$/.test(extension) ? extension : ''
}

function documentMimeType(fileName) {
  const known = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.zip': 'application/zip',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
  }
  return known[documentExtension(fileName)] || 'application/octet-stream'
}

function detectedDocumentMime(bytes, fileName, requestedMime) {
  if (bytes.subarray(0, 4).toString() === '%PDF') return 'application/pdf'
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return 'application/zip'
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (typeof requestedMime === 'string' && requestedMime.trim()) return requestedMime.trim()
  const byExtension = documentMimeType(fileName)
  return byExtension
}

function documentNameBlocked(fileName) {
  return (process.env.WA_DOCUMENT_BLOCKLIST || '').split(':').map(s => s.trim()).filter(Boolean).some(pattern => {
    try { return new RegExp(pattern, 'i').test(fileName) } catch { return false }
  })
}

function safeDocumentDisplayName(name, kind) {
  const value = String(name || '')
  return /\d{7,}|@|[\\/]/.test(value) ? (kind === 'group' ? 'Grupo' : 'Contacto') : value
}

async function readAllowedDocument(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) return { reason: 'not-found' }
  const requested = inputPath.trim()
  if (documentPathExcluded(requested)) {
    return { reason: 'blocked_name' }
  }

  let realPath
  try { realPath = fs.realpathSync(path.resolve(requested)) }
  catch { return { reason: 'read_error' } }
  const configuredRoots = (process.env.WA_DOCUMENT_ALLOWED_DIRS || '').trim()
  if (documentPathExcluded(realPath)
      || documentNameBlocked(path.basename(realPath))
      || (configuredRoots && !allowedDocumentRoots().some((root) => pathIsInside(root, realPath)))) {
    return { reason: documentPathExcluded(realPath) || documentNameBlocked(path.basename(realPath)) ? 'blocked_name' : 'outside_allowed' }
  }

  let handle
  let tempPath
  let tempHandle
  try {
    const beforeOpen = fs.statSync(realPath)
    if (!beforeOpen.isFile()) return { reason: 'read_error' }
    const noFollow = fs.constants.O_NOFOLLOW || 0
    const nonBlock = fs.constants.O_NONBLOCK || 0
    handle = await fs.promises.open(realPath, fs.constants.O_RDONLY | noFollow | nonBlock)
    // Test hook also models a parent directory being replaced immediately
    // after open. Production has no hook unless a test explicitly installs it.
    if (typeof globalThis.__waDocumentAfterOpen === 'function') await globalThis.__waDocumentAfterOpen(realPath)
    const stat = await handle.stat()
    if (!stat.isFile()) return { reason: 'read_error' }
    let openedRealPath
    try { openedRealPath = fs.realpathSync(path.resolve(requested)) } catch { return { reason: 'read_error' } }
    const pathStat = fs.statSync(openedRealPath)
    const configuredRootsNow = (process.env.WA_DOCUMENT_ALLOWED_DIRS || '').trim()
    if (stat.dev !== pathStat.dev || stat.ino !== pathStat.ino
        || documentPathExcluded(openedRealPath)
        || (configuredRootsNow && !allowedDocumentRoots().some((root) => pathIsInside(root, openedRealPath)))) {
      return { reason: documentPathExcluded(openedRealPath) ? 'blocked_name' : configuredRootsNow ? 'outside_allowed' : 'read_error' }
    }
    if (DOCUMENT_MAX_BYTES && stat.size > DOCUMENT_MAX_BYTES) return { reason: 'too_large', bytes: stat.size }
    await fs.promises.mkdir(RUN_DIR, { recursive: true, mode: 0o700 })
    await fs.promises.chmod(RUN_DIR, 0o700)
    tempPath = path.join(RUN_DIR, `document-${process.pid}-${crypto.randomBytes(12).toString('hex')}.tmp`)
    tempHandle = await fs.promises.open(tempPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
    const output = fs.createWriteStream(null, { fd: tempHandle.fd, autoClose: false })
    const hash = crypto.createHash('sha256')
    const prefix = Buffer.alloc(8)
    let total = 0
    const measure = new Transform({ transform(chunk, _encoding, callback) {
      total += chunk.length
      if (DOCUMENT_MAX_BYTES && total > DOCUMENT_MAX_BYTES) return callback(Object.assign(new Error('document too large'), { code: 'WA_DOCUMENT_TOO_LARGE' }))
      hash.update(chunk)
      if (total <= prefix.length) chunk.copy(prefix, total - chunk.length)
      else if (total - chunk.length < prefix.length) chunk.copy(prefix, Math.max(0, total - chunk.length), 0, prefix.length - (total - chunk.length))
      callback(null, chunk)
    } })
    await pipeline(handle.createReadStream({ autoClose: false }), measure, output)
    await fs.promises.chmod(tempPath, 0o600)
    return { tempPath, tempHandle, bytes: total, sha256: hash.digest('hex'), prefix: prefix.subarray(0, Math.min(total, prefix.length)) }
  } catch (err) {
    if (tempPath) try { fs.rmSync(tempPath, { force: true }) } catch (err) { logger.warn({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Failed to remove document temp') }
    if (tempHandle) try { await tempHandle.close() } catch {}
    return { reason: err?.code === 'WA_DOCUMENT_TOO_LARGE' ? 'too_large' : 'read_error' }
  } finally {
    if (handle) try { await handle.close() } catch {}
  }
}

// ── Unix socket IPC server ───────────────────────────────────────────────────

function startIPC() {
  fs.mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(RUN_DIR, 0o700) } catch {}
  cleanupOrphanDocumentTemps()
  cleanupOrphanMediaTemps()
  try { fs.unlinkSync(SOCKET_PATH) } catch {}
  // Remove any socket left behind at the old world-reachable location so no
  // client keeps talking to a stale endpoint.
  try { if (fs.lstatSync(LEGACY_SOCKET_PATH).isSocket()) fs.unlinkSync(LEGACY_SOCKET_PATH) } catch {}

  const server = net.createServer((conn) => {
    let buffer = ''
    // A client that gives up before the reply (wa-fix under memory pressure)
    // closes the socket; writing to it raises EPIPE, which unhandled used to
    // kill the whole daemon.
    conn.on('error', (err) => { logger.debug({ code: err?.code }, 'IPC client went away') })
    conn.on('data', async (data) => {
      buffer += data.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        try { await handleIPCCommand(line.trim(), conn) }
        catch (err) {
          logger.warn({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'IPC command failed')
          try { conn.write(JSON.stringify({ ok: false, error: 'No pude procesar la solicitud.', cause: 'read_error' }) + '\n') } catch {}
        }
      }
    })
  })

  server.listen(SOCKET_PATH, () => {
    // chmod after bind leaves a window in which the socket exists with looser
    // permissions. umask closes it: the socket is never briefly world-usable.
    try { fs.chmodSync(SOCKET_PATH, 0o600) } catch {}
    logger.info({ socket: SOCKET_PATH }, 'IPC server listening')
  })

  server.on('error', (err) => {
    logger.error({ err }, 'IPC server error')
  })

  return server
}

async function handleIPCCommand(raw, conn) {
  let cmd
  try { cmd = JSON.parse(raw) } catch {
    conn.write(JSON.stringify({ ok: false, error: 'Invalid JSON' }) + '\n')
    return
  }

  const validObject = cmd !== null && typeof cmd === 'object' && !Array.isArray(cmd) && typeof cmd.cmd === 'string'
  const optionalStrings = ['jid', 'to', 'path', 'caption', 'expected_sha256', 'client', 'text', 'query', 'fileName', 'mimetype']
  if (!validObject || optionalStrings.some((key) => cmd[key] !== undefined && typeof cmd[key] !== 'string')) {
    conn.write(JSON.stringify({ ok: false, error: 'Comando IPC no válido.', cause: 'read_error' }) + '\n')
    return
  }
  if (cmd.cmd === 'send' && (typeof cmd.to !== 'string' || typeof cmd.text !== 'string')) {
    conn.write(JSON.stringify({ ok: false, error: 'Comando IPC no válido.', cause: 'read_error' }) + '\n'); return
  }
  if (cmd.cmd === 'send_document' && (typeof (cmd.jid ?? cmd.to) !== 'string' || typeof cmd.path !== 'string')) {
    conn.write(JSON.stringify({ ok: false, error: 'Comando IPC no válido.', cause: 'read_error' }) + '\n'); return
  }
  if (!['status', 'send', 'send_document', 'search', 'list_groups_live'].includes(cmd.cmd)) {
    conn.write(JSON.stringify({ ok: false, error: 'Comando IPC desconocido.', cause: 'read_error' }) + '\n'); return
  }

  if (cmd.cmd === 'status') {
    conn.write(JSON.stringify({
      ok: true,
      connected,
      state: daemonState,
      reconnectsInWindow: recentReconnects.length,
      successfulSendsInWindow: recentSuccessfulSends.length,
      uptime: Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000),
      ...inboundHealth(),
      indexSize: jidToFile.size,
      contactCount: Object.keys(contacts).length,
    }) + '\n')
    return
  }

  if (cmd.cmd === 'send') {
    // `client` is self-reported and therefore not a credential — it is a label
    // so the trail can tell the MCP server apart from a script or from
    // something unexpected. Unlabelled sends record as 'unknown', which is
    // itself worth noticing.
    const auditBase = {
      client: typeof cmd.client === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(cmd.client) ? cmd.client : 'unknown',
      to: String(cmd.to ?? '').slice(0, 96),
      bytes: Buffer.byteLength(String(cmd.text ?? '')),
      sha8: bodyDigest(cmd.text),
    }
    const guarded = guardOutbound(cmd)
    if (guarded.reason === 'not-connected') {
      audit('send.rejected', { ...auditBase, reason: 'not-connected' })
      conn.write(JSON.stringify({ ok: false, error: 'WhatsApp not connected' }) + '\n')
      return
    }
    if (guarded.reason === 'drift') {
      conn.write(JSON.stringify({
        ok: false,
        error: 'No pude enviar porque detecté fallos en la conexión de WhatsApp. '
             + 'System 3 está revisándola y te avisará cuando puedas volver a intentar',
        cause: 'decrypt',
        state: daemonState,
      }) + '\n')
      audit('send.blocked', { ...auditBase, reason: 'drift-detected' })
      return
    }
    if (guarded.reason === 'contact-not-found') {
      audit('send.rejected', { ...auditBase, reason: 'contact-not-found' })
      conn.write(JSON.stringify({ ok: false, error: `Contact or group "${cmd.to}" not found` }) + '\n')
      return
    }
    const { resolved } = guarded
    const target = await resolveSendTarget(resolved)
    if (target.notOnWhatsApp) {
      audit('send.rejected', { ...auditBase, reason: 'not_on_whatsapp' })
      conn.write(JSON.stringify({ ok: false, cause: 'not_on_whatsapp', error: 'Ese número no tiene WhatsApp. Revisa el número antes de volver a intentarlo.' }) + '\n')
      return
    }
    const limitCause = takeSendSlot(resolved.jid)
    if (limitCause) {
      audit('send.limited', { cause: limitCause, chatType: resolved.kind === 'group' ? 'group' : 'individual', chatHash: crypto.createHash('sha256').update(resolved.jid).digest('hex').slice(0, 12) })
      conn.write(JSON.stringify({ ok: false, cause: limitCause, error: limitCause === 'recipient_limit' ? 'Se alcanzó el límite de destinatarios nuevos por hora.' : 'Se alcanzó el límite de envíos por hora.' }) + '\n')
      return
    }
    try {
      const sendOpts = outboundOptions()
      const sentMsg = await humanSender.send(sock, target.sendJid, { text: cmd.text }, { human: sendOpts.humanSend, readBeforeReply: sendOpts.readBeforeReply })
      // Re-evaluate state after a send. A successful outbound send does NOT
      // prove reception works; only a real inbound speaks to reception.
      recentSuccessfulSends.push(Date.now())
      _recomputeDaemonState('send.success')
      // Persist immediately AND save to disk so the next daemon restart can
      // still answer getMessage callbacks for this msgId. Without this, the
      // recipient (or our own phone) gets stuck on "processing" if the
      // daemon disconnects between send and the phone's retry request.
      if (sentMsg?.key?.id && sentMsg.message) {
        rememberMessage(sentMsg.key, sentMsg.message)
        saveMessageStore()
      }
      // Persist outbound message to local inbox so reads reflect what we sent
      try {
        const ts = Math.floor(Date.now() / 1000)
        appendMessage(resolved.jid, SENDER_NAME, cmd.text, ts)
        lastOutboundAt = new Date().toISOString()
        audit('send.ok', { ...auditBase, jid: jidBare(resolved.jid),
                           kind: resolved.kind, msgId: sentMsg?.key?.id, via: target.via })
        logger.info({
          jid: resolved.jid.split('@')[0],
          msgId: sentMsg?.key?.id,
          preview: cmd.text.slice(0, 50),
        }, 'Outbound message sent + persisted')
        saveState()
      } catch (appendErr) {
        logger.error({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(appendErr?.name || '') ? appendErr.name : 'Error' }, 'Failed to append outbound message')
      }
      conn.write(JSON.stringify({ ok: true, jid: resolved.jid, displayName: resolved.displayName, kind: resolved.kind, msgId: sentMsg?.key?.id }) + '\n')
    } catch (err) {
      if (err?.cause === 'send_timeout' || (err?.cause === 'send_unconfirmed' && err.detailCause === 'send_timeout')) audit('send.timeout', { cause: 'send_timeout' })
      const errorClass = safeErrorClass(err)
      const boomCode = err?.output?.statusCode
      const detail = sendErrorDetail(err)
      audit('send.failed', {
        errorClass,
        ...(Number.isInteger(boomCode) ? { boomCode } : {}),
        ...detail,
        via: target.via,
      })
      logger.warn({ errorClass, ...detail, via: target.via }, 'Outbound send failed')
      conn.write(JSON.stringify({
        ok: false,
        error: err?.cause === 'send_unconfirmed'
          ? `Causa: send_unconfirmed (detalle: ${err.detailCause || 'unknown'}). El mensaje pudo haber salido; revisa el chat antes de volver a intentarlo.`
          : err?.cause === 'socket_changed'
            ? 'La conexión cambió antes de iniciar el envío; es seguro volver a intentarlo.'
            : 'No pude enviar el mensaje por WhatsApp. Vuelve a intentarlo en un momento; si sigue fallando, System 3 revisará la conexión.',
        cause: err?.cause === 'send_unconfirmed' ? 'send_unconfirmed' : err?.cause === 'send_timeout' ? 'send_timeout' : err?.cause === 'socket_changed' ? 'socket_changed' : 'send',
        ...(err?.cause === 'send_unconfirmed' ? { detailCause: err.detailCause } : {}),
        errorClass,
      }) + '\n')
    }
    return
  }

  if (cmd.cmd === 'send_document') {
    const client = typeof cmd.client === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(cmd.client) ? cmd.client : 'unknown'
    const base = { client, bytes: null, sha256: null, mimetype: null, result: 'rejected', kind: null, jidHash: null }
    const replyError = (cause, error) => {
      audit('document.attempt', { ...base, result: cause, errorClass: String(cause).slice(0, 64) })
      conn.write(JSON.stringify({ ok: false, cause, error }) + '\n')
    }
    const guarded = guardOutbound(cmd)
    if (guarded.ambiguous) {
      audit('document.attempt', { ...base, result: 'ambiguous', errorClass: 'ambiguous' })
      conn.write(JSON.stringify({ ok: false, cause: 'ambiguous', candidates: guarded.ambiguous.map(({ name, kind }, index) => ({ name: /\d{7,}|@|[\\/]/.test(name) ? `Candidato ${index + 1}` : name, kind, index: index + 1 })) }) + '\n')
      return
    }
    if (guarded.reason) {
      const texts = {
        drift: 'No pude enviar el documento por WhatsApp. Puedes intentarlo de nuevo',
        not_connected: 'No pude enviar el documento por WhatsApp. Puedes intentarlo de nuevo',
        not_found: 'No encontré el chat indicado.',
      }
      replyError(guarded.reason, texts[guarded.reason] || 'No pude enviar el documento por WhatsApp. Puedes intentarlo de nuevo')
      return
    }

    const target = await resolveSendTarget(guarded.resolved)
    if (target.notOnWhatsApp) {
      replyError('not_on_whatsapp', 'Ese número no tiene WhatsApp. Revisa el número antes de volver a intentarlo.')
      return
    }
    base.via = target.via
    const fileName = typeof cmd.fileName === 'string' && cmd.fileName ? path.basename(cmd.fileName) : path.basename(String(cmd.path || ''))
    if (documentNameBlocked(fileName)) {
      replyError('blocked_name', 'No está permitido enviar ese archivo.')
      return
    }
    const fileResult = await readAllowedDocument(cmd.path)
    if (fileResult.reason) {
      const errors = {
        outside_allowed: 'El archivo está fuera de las carpetas permitidas.',
        blocked_name: 'No está permitido enviar ese archivo.',
        too_large: 'El documento supera el tamaño máximo configurado.',
        read_error: 'No encontré el archivo o no se puede leer.',
      }
      replyError(fileResult.reason, errors[fileResult.reason] || errors['not-found'])
      return
    }
    let documentStream
    try {
    const sha256 = fileResult.sha256
    base.bytes = fileResult.bytes
    base.sha256 = sha256
    base.mimetype = detectedDocumentMime(fileResult.prefix, fileName, cmd.mimetype)
    base.kind = guarded.resolved.kind
    base.jidHash = crypto.createHash('sha256').update(guarded.resolved.jid).digest('hex').slice(0, 12)
    if (cmd.expected_sha256 !== undefined) {
      if (typeof cmd.expected_sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(cmd.expected_sha256) || cmd.expected_sha256.toLowerCase() !== sha256) {
        replyError('sha_mismatch', 'La huella del archivo no coincide.')
        return
      }
    }
    try {
      // Recompute connection state immediately before the irreversible send.
      _recomputeDaemonState('send_document.guard')
      if (!sock || !connected) {
        replyError('not_connected', 'No pude enviar el documento por WhatsApp. Puedes intentarlo de nuevo')
        return
      }
      // Unlink while the already-open descriptor remains valid. Baileys reads
      // this stream directly; no pathname can be swapped after verification.
      if (typeof globalThis.__waDocumentBeforeSend === 'function') await globalThis.__waDocumentBeforeSend(fileResult.tempPath)
      fs.unlinkSync(fileResult.tempPath)
      documentStream = fs.createReadStream(null, { fd: fileResult.tempHandle.fd, start: 0, autoClose: false })
      const payload = { document: { stream: documentStream }, fileName, mimetype: base.mimetype, ...(typeof cmd.caption === 'string' && cmd.caption ? { caption: cmd.caption } : {}) }
      const limitCause = takeSendSlot(guarded.resolved.jid)
      if (limitCause) {
        audit('document.limited', { cause: limitCause, chatType: guarded.resolved.kind === 'group' ? 'group' : 'individual', chatHash: base.jidHash })
        replyError(limitCause, limitCause === 'recipient_limit' ? 'Se alcanzó el límite de destinatarios nuevos por hora.' : 'Se alcanzó el límite de envíos por hora.')
        return
      }
      const sendOpts = outboundOptions()
      const sentMsg = await humanSender.send(sock, target.sendJid, payload, { human: sendOpts.humanSend, readBeforeReply: sendOpts.readBeforeReply, document: true })
      recentSuccessfulSends.push(Date.now())
      _recomputeDaemonState('send.success')
      if (sentMsg?.key?.id && sentMsg.message) { rememberMessage(sentMsg.key, sentMsg.message); saveMessageStore() }
      const vaultText = `[documento: ${fileName}]${cmd.caption ? ` ${cmd.caption}` : ''}`
      try {
        appendMessage(guarded.resolved.jid, SENDER_NAME, vaultText, Math.floor(Date.now() / 1000))
        lastOutboundAt = new Date().toISOString(); saveState()
      } catch (appendErr) { logger.error({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(appendErr?.name || '') ? appendErr.name : 'Error' }, 'Failed to append outbound document') }
      base.result = 'sent'
      audit('document.attempt', base)
      conn.write(JSON.stringify({ ok: true, msgId: sentMsg?.key?.id, bytes: fileResult.bytes, sha256, displayName: safeDocumentDisplayName(guarded.resolved.displayName, guarded.resolved.kind), kind: guarded.resolved.kind }) + '\n')
    } catch (err) {
      base.result = 'failed'
      base.errorClass = safeErrorClass(err)
      Object.assign(base, sendErrorDetail(err))
      if (Number.isInteger(err?.output?.statusCode)) base.boomCode = err.output.statusCode
      logger.warn({ errorClass: base.errorClass, ...sendErrorDetail(err), via: target.via }, 'Outbound document failed')
      if (err?.cause === 'send_timeout' || err?.cause === 'socket_changed' || err?.cause === 'send_unconfirmed') {
        const cause = err.cause
        const detailCause = cause === 'send_unconfirmed' ? err.detailCause : undefined
        if (detailCause === 'send_timeout' || cause === 'send_timeout') audit('document.send_timeout', { cause: detailCause || cause, chatType: base.kind === 'group' ? 'group' : 'individual', chatHash: base.jidHash })
        base.result = cause
        audit('document.attempt', base)
        conn.write(JSON.stringify({ ok: false, error: cause === 'send_unconfirmed'
          ? `Causa: send_unconfirmed (detalle: ${detailCause || 'unknown'}). El documento pudo haber salido; revisa el chat antes de volver a intentarlo.`
          : 'La conexión cambió antes de iniciar el envío; es seguro volver a intentarlo.', cause,
        ...(detailCause ? { detailCause } : {}) }) + '\n')
        return
      }
      audit('document.attempt', base)
      conn.write(JSON.stringify({ ok: false, error: 'No pude enviar el documento por WhatsApp. Puedes intentarlo de nuevo', cause: 'send_failed' }) + '\n')
    }
    } finally {
      try { documentStream?.destroy() } catch {}
      try { fs.rmSync(fileResult.tempPath, { force: true }) } catch (err) { logger.warn({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Failed to remove document temp') }
      try { await fileResult.tempHandle.close() } catch {}
    }
    return
  }

  if (cmd.cmd === 'search') {
    const results = searchContacts(cmd.query || '')
    conn.write(JSON.stringify({ ok: true, results }) + '\n')
    return
  }

  if (cmd.cmd === 'list_groups_live') {
    // Ask Baileys for the canonical list of all groups the user is in.
    // Useful when a group hasn't yet shown up in the vault (no incoming
    // message has triggered file creation) but we still need to address it.
    if (!sock || !connected) {
      conn.write(JSON.stringify({ ok: false, error: 'WhatsApp not connected' }) + '\n')
      return
    }
    try {
      const meta = await sock.groupFetchAllParticipating()
      const q = (cmd.query || '').toLowerCase()
      const groups = []
      for (const [jid, g] of Object.entries(meta || {})) {
        const subject = g.subject || ''
        if (q && !subject.toLowerCase().includes(q)) continue
        groups.push({
          name: subject,
          jid,
          kind: 'group',
          size: (g.participants || []).length,
        })
      }
      groups.sort((a, b) => a.name.localeCompare(b.name))
      conn.write(JSON.stringify({ ok: true, groups, total: groups.length }) + '\n')
    } catch (err) {
      const rawName = typeof err?.name === 'string' ? err.name : 'Error'
      const errorClass = /^[A-Za-z0-9_.-]{1,64}$/.test(rawName) ? rawName : 'Error'
      conn.write(JSON.stringify({
        ok: false,
        error: 'No pude consultar los grupos de WhatsApp. Vuelve a intentarlo en un momento.',
        cause: 'groups',
        errorClass,
      }) + '\n')
    }
    return
  }

  conn.write(JSON.stringify({ ok: false, error: `Unknown command: ${cmd.cmd}` }) + '\n')
}

// ── Baileys connection ───────────────────────────────────────────────────────

// Schedule exactly one reconnect. Every path that wants to retry goes through
// here, so a burst of `close` events cannot start overlapping chains — two
// concurrent connect() calls would have two sockets writing the same
// baileys_auth/ directory, which is one way session state drifts.
function scheduleReconnect(delayMs, reason) {
  if (servicePaused || pauseExpiry() > 0 || loggedOutDormant || reconnectScheduled || connecting) return
  reconnectScheduled = true
  const jittered = Math.max(0, Math.round(delayMs * (1 + (Math.random() - 0.5) * 0.5)))
  logger.warn({ reason, reconnectIn: jittered }, 'Reconnect scheduled')
  setTimeout(() => {
    reconnectScheduled = false
    connect().catch((err) => {
      // This catch is the difference between a connector that recovers and one
      // that dies silently. The previous code retried once and then swallowed
      // the error, so after two consecutive failures the chain ended forever
      // while the process stayed alive and the heartbeat stayed fresh — the
      // watchdog, the doctor and `ps` would all still call it healthy.
      reconnectDelay = Math.min(reconnectDelay * 2, 60000)
      logger.error({ err, nextDelay: reconnectDelay }, 'Reconnect failed; rescheduling')
      scheduleReconnect(reconnectDelay, 'retry-after-failure')
    })
  }, jittered)
}

async function connect() {
  if (servicePaused || pauseExpiry() > 0 || loggedOutDormant) return
  if (connecting) { logger.warn('connect() re-entered; ignoring'); return }
  if (!connected) disconnectedSince ||= new Date().toISOString()
  connecting = true
  try {
    return await _connect()
  } finally {
    connecting = false
  }
}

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

// >>> undecryptable-ack
// Baileys 6.7.24 emits receipts for decrypted messages without an original
// stanza ACK, and sends retry receipts for CIPHERTEXT without a final ACK.
// Its retry info log is emitted only after sendNode(receipt) resolves.
let generalAckPendingEvicted = 0
// Extend the snapshot already used by the heartbeat and IPC status, keeping
// this instrumentation inside the ACK region. The total survives reconnects.
if (typeof inboundHealth === 'function') {
  const originalInboundHealth = inboundHealth
  inboundHealth = (...args) => ({ ...originalInboundHealth(...args), generalAckPendingEvicted })
}
function protectUndecryptableAck(baseLogger, { env = process.env, current = () => true, report = () => {}, reportLid = () => {}, reportGeneral = () => {}, maxPendingOriginals } = {}) {
  let socket = null
  let active = true
  const previous = new Map()
  const enabled = env.WA_UNDECRYPTABLE_ACK !== '0'
  const lidEnabled = env.WA_LID_SENDER_ACK !== '0'
  const generalEnabled = env.WA_GENERAL_ACK !== '0'
  const originals = new Map()
  const acknowledged = new Map()
  const maxRemembered = 10000
  // Injectable only for small offline overflow tests; production stays at 10000.
  const pendingLimit = Number.isSafeInteger(maxPendingOriginals) && maxPendingOriginals > 0
    ? Math.min(maxPendingOriginals, maxRemembered) : maxRemembered
  const observing = () => lidEnabled || generalEnabled
  const remember = (map, id, value) => {
    map.delete(id)
    map.set(id, value)
    if (map.size > (map === originals ? pendingLimit : maxRemembered)) {
      const oldest = map.keys().next().value
      if (map === originals) {
        const pending = map.get(oldest).entries.filter(entry =>
          acknowledged.get(JSON.stringify([oldest, entry.chat]))?.pending !== false).length
        if (pending) {
          generalAckPendingEvicted += pending
          try {
            if (typeof logger !== 'undefined') logger.warn({ generalAckPendingEvicted }, 'General message ACK pending originals evicted')
          } catch { /* telemetry must not interrupt message processing */ }
        }
      }
      map.delete(oldest)
    }
  }
  const jidMatches = (name, jid, suffix) => {
    try {
      const helper = name === 'isJidGroup' && typeof isJidGroup === 'function'
        ? isJidGroup
        : typeof baileys !== 'undefined' && typeof baileys?.[name] === 'function'
          ? baileys[name]
          : null
      if (helper) return !!helper(jid)
    } catch { /* fall back when this Baileys export is unavailable */ }
    return typeof jid === 'string' && jid.endsWith(suffix)
  }
  const chatOf = attrs => {
    const from = attrs?.from
    const recipient = attrs?.recipient
    if (jidMatches('isJidUser', from, '@s.whatsapp.net') || jidMatches('isLidUser', from, '@lid')) {
      return recipient && !jidMatches('isJidMetaIa', recipient, '@bot') ? recipient : from
    }
    if (jidMatches('isJidGroup', from, '@g.us') || jidMatches('isJidBroadcast', from, '@broadcast') ||
      jidMatches('isJidNewsletter', from, '@newsletter')) return from
    return undefined
  }
  const routingDiffers = (left, right) => left.from !== right.from ||
    left.participant !== right.participant || left.recipient !== right.recipient || left.type !== right.type
  const onMessage = (node) => {
    const attrs = node?.attrs
    if (!active || !observing() || node?.tag !== 'message' || !attrs?.id || !attrs.from || attrs.from === 'status@broadcast') return
    const children = Array.isArray(node.content) ? node.content : []
    const hasEnc = children.some(child => child?.tag === 'enc')
    if ((!hasEnc && children.some(child => child?.tag === 'unavailable')) ||
      children.some(child => child?.tag === 'enc' && child.attrs?.type === 'msmsg')) return
    const chat = chatOf(attrs)
    if (typeof chat !== 'string') return

    let record = originals.get(attrs.id)
    if (!record) {
      record = { entries: [], ambiguousChats: new Set() }
      remember(originals, attrs.id, record)
    }
    const sameChat = record.entries.filter(entry => entry.chat === chat)
    if (sameChat.length) {
      // A receipt identifies a stanza by id and chat. If its routing attributes
      // disagree, there is no safe original to acknowledge for that chat.
      if (sameChat.some(entry => routingDiffers(entry.attrs, attrs))) {
        record.ambiguousChats.add(chat)
        for (const entry of sameChat) record.ambiguousChats.add(entry.chat)
      } else {
        // Matching redeliveries use the latest unavailable marker for ACK attrs.
        for (const entry of sameChat) {
          entry.content = children.some(child => child?.tag === 'unavailable') ? [{ tag: 'unavailable', attrs: {} }] : undefined
        }
      }
      return
    }
    if (record.entries.length < 4) record.entries.push({
      chat, attrs: { ...attrs },
      // sendMessageAck needs this marker for the original unavailable ACK attrs;
      // do not retain encrypted payloads or any other message content.
      ...(children.some(child => child?.tag === 'unavailable') ? { content: [{ tag: 'unavailable', attrs: {} }] } : {}),
    })
  }
  const ack = (attrs, errorCode, reportResult, originalChat, content) => {
    if (!active || !current() || !socket || !attrs?.id || !attrs?.from || attrs.from === 'status@broadcast') return
    const target = socket
    let dedupKey
    if (errorCode == null) {
      const chat = originalChat || chatOf(attrs)
      if (typeof chat !== 'string') return
      dedupKey = JSON.stringify([attrs.id, chat])
      if (acknowledged.has(dedupKey)) return
      remember(acknowledged, dedupKey, { target, pending: true })
    }
    const releasePending = () => {
      if (dedupKey && acknowledged.get(dedupKey)?.target === target) acknowledged.delete(dedupKey)
    }
    // sendReceipt logs immediately before sendNode. This microtask queues our
    // ACK only after Baileys has submitted the receipt frame to its transport.
    // It cannot observe a receipt timeout while the connection remains open:
    // in that case an ACK can still precede a failed receipt and no upsert.
    Promise.resolve().then(() => {
      if (!active || !current() || socket !== target) {
        releasePending()
        return false
      }
      let isOpen
      try { isOpen = target.ws?.isOpen } catch { /* unreadable state: retain compatibility */ }
      if (isOpen !== undefined && isOpen !== true) {
        releasePending()
        return false
      }
      return Promise.resolve(target.sendMessageAck({ tag: 'message', attrs, ...(content ? { content } : {}) }, errorCode)).then(() => true)
    }).then(sent => {
      if (sent) {
        if (dedupKey && acknowledged.get(dedupKey)?.target === target) {
          acknowledged.set(dedupKey, { target, pending: false })
        }
        reportResult(false)
      }
    }, () => {
      releasePending()
      reportResult(true)
    })
      .catch(() => { /* logging must not reject the ACK task */ })
  }
  const takeOriginalForReceipt = receipt => {
    const record = originals.get(receipt?.id)
    const chat = receipt?.recipient || receipt?.to
    if (!record || typeof chat !== 'string' || record.ambiguousChats.has(chat)) return null
    const matches = record.entries.filter(entry => entry.chat === chat)
    if (matches.length !== 1) return null
    const [entry] = matches
    record.entries.splice(record.entries.indexOf(entry), 1)
    if (record.entries.length === 0) originals.delete(receipt.id)
    return entry
  }
  const wrap = (target) => new Proxy(target, {
    get(object, property) {
      if (property === 'child') return (...args) => wrap(object.child(...args))
      if (property === 'info' || property === 'debug') return (...args) => {
        // Preserve the real logger's level and methods; inspect arguments even
        // when pino suppresses this call at level warn.
        try {
          const [fields, message] = args
          if (active && enabled && property === 'info' && message === 'sent retry receipt') {
            const attrs = fields?.msgAttrs
            if (attrs?.id && attrs?.from) {
              remember(previous, attrs.id, { ...attrs })
              ack(previous.get(attrs.id), 500, report)
            }
          } else if (active && enabled && property === 'debug' && message === 'reached retry limit, clearing') {
            const attrs = previous.get(fields?.msgId)
            if (attrs) { previous.delete(fields.msgId); ack(attrs, 500, report) }
          } else if (active && (generalEnabled || lidEnabled) && property === 'debug' && message === 'sending receipt for messages') {
            const receipt = fields?.attrs
            const type = receipt?.type
            const eligibleType = type == null || type === 'inactive' || type === 'sender' || type === 'peer_msg'
            if (eligibleType && Array.isArray(fields?.messageIds) && fields.messageIds.length === 1 && fields.messageIds[0] === receipt?.id) {
              const isLidSender = type === 'sender' && receipt.recipient == null && typeof receipt.to === 'string' && receipt.to.endsWith('@lid')
              if ((isLidSender && lidEnabled) || (!isLidSender && generalEnabled)) {
                const original = takeOriginalForReceipt(receipt)
                if (original) ack(original.attrs, undefined, isLidSender ? reportLid : reportGeneral, original.chat, original.content)
              }
            }
          }
        } catch { /* A changed log payload must never interrupt Baileys. */ }
        return object[property](...args)
      }
      const value = Reflect.get(object, property, object)
      return typeof value === 'function' ? value.bind(object) : value
    },
    set(object, property, value) { return Reflect.set(object, property, value, object) },
  })
  return {
    logger: enabled || lidEnabled || generalEnabled ? wrap(baseLogger) : baseLogger,
    setSocket(value) {
      if (socket === value) return
      try { if (socket && observing()) socket.ws?.off?.('CB:message', onMessage) } catch { /* optional hook */ }
      originals.clear()
      acknowledged.clear()
      previous.clear()
      socket = value
      if (observing() && socket?.ws?.on) {
        try { socket.ws.on('CB:message', onMessage) } catch { /* optional hook */ }
      }
    },
    close() {
      active = false
      if (observing()) {
        try { socket?.ws?.off?.('CB:message', onMessage) } catch { /* optional hook */ }
      }
      originals.clear()
      acknowledged.clear()
      previous.clear()
      socket = null
    },
  }
}
// <<< undecryptable-ack

// Forced flushes can split Baileys history and app state batches; that remains
// an accepted limit until Baileys exposes a safe sync completion barrier.
// Status ACK ownership is specific to Baileys 6.7.24; a future version with
// attribute-specific handlers needs an explicit capability check.
// Keep only the old message consumers while Baileys finishes work already
// admitted before close. A single unref'ed grace timer performs the final drain.
function retireSocket(oldSock, guard) {
  if (!oldSock || retiringSockets.has(oldSock)) return
  if (oldSock === sock && openDeadline) { clearTimeout(openDeadline); openDeadline = null }
  undecryptableAckGuard?.close()
  guard?.close()
  guard?.flush()
  // Named one by one: Baileys' `ev` is a facade without eventNames(), and its
  // internal 'event' listener is what dispatches a flush to the consumers.
  for (const name of ['connection.update', 'creds.update', 'contacts.set', 'contacts.upsert']) {
    try { oldSock.ev.removeAllListeners(name) } catch {}
  }
  try { oldSock.end(undefined) } catch {}
  const finish = () => {
    const entry = retiringSockets.get(oldSock)
    if (!entry) return
    clearTimeout(entry.timer)
    guard?.flush()
    guard?.dispose()
    forcedFlushesTotal += guard?.health().forcedFlushes || 0
    oldSock.ev.removeAllListeners()
    retiringSockets.delete(oldSock)
  }
  const timer = setTimeout(finish, 10_000)
  timer.unref?.()
  retiringSockets.set(oldSock, { timer, finish, guard })
}

async function _connect() {
  connectionGeneration++
  // Tear down any previous socket before building a new one. Without this the
  // old socket keeps its listeners and keeps emitting, inflating the reconnect
  // counter that DRIFT_DETECTED is computed from.
  if (sock) {
    retireSocket(sock, offlineGuard)
    offlineGuard = null
  }
  if (!fs.existsSync(AUTH_DIR)) {
    logger.fatal('No baileys_auth/ found. Run sync.mjs first.')
    finishProcessRun(false, 'missing_auth')
    process.exit(1)
  }

  // Create the directory ourselves with an explicit mode; Baileys would create
  // it with whatever the ambient umask allows.
  fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 })
  // The clone updater shipped with 2.11/2.12 can replace Baileys before this
  // daemon runs. Preserve the prior auth bytes before recording the loaded
  // version, and do this before any socket can inspect or rewrite credentials.
  ensureAuthVersionBackup()

  // Atomic auth store. Baileys writes the Signal key files with a plain
  // writeFile; a kill landing mid-write leaves a corrupt credential whose only
  // recovery is a full QR re-pair — and killing a wedged daemon is precisely
  // the watchdog's job. Our replacement owns only the I/O and borrows Baileys'
  // own credential shape, so it cannot silently diverge from upstream. If it
  // fails to load for any reason, fall back rather than refuse to start: a
  // connector that runs with the stock writer beats one that does not run.
  let state, saveCreds
  try {
    const atomic = await import('./atomic-auth-state.mjs')
    const cleaned = await atomic.cleanupAuthTemps(AUTH_DIR)
    if (cleaned) logger.warn({ cleaned }, 'Removed auth temp files left by a previous hard kill')
    ;({ state, saveCreds } = await atomic.useAtomicMultiFileAuthState(AUTH_DIR))
    logger.info('Auth store: atomic writer')
  } catch (err) {
    logger.error({ err }, 'Atomic auth writer unavailable; falling back to the stock one')
    ;({ state, saveCreds } = await useMultiFileAuthState(AUTH_DIR))
  }
  const waWeb = await resolveWaWebVersion({ fetchLatest: fetchLatestBaileysVersion })
  const { version } = waWeb
  logger.info({ waWebVersion: version.join('.'), source: waWeb.source, note: waWeb.note || undefined }, 'WhatsApp web version announced')

  // Load contacts ONCE, not on every reconnect. This file is ~316 MB; parsing
  // it on each reconnect blocked the event loop long enough for the watchdog to
  // see a stale heartbeat and kill the daemon — a reconnect storm could feed
  // itself. A failure to parse is logged, not swallowed: an unreadable contact
  // store means every send resolves by number instead of name.
  if (!contactsLoaded && fs.existsSync(STORE_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
      contacts = raw.contacts || {}
      contactsLoaded = true
      logger.info({ contactCount: Object.keys(contacts).length }, 'Loaded contacts from store')
    } catch (err) {
      logger.error({ err, store: STORE_FILE }, 'Could not parse contact store; name resolution degraded')
    }
  }

  const baileysLogger = pino({
    level: 'info',
    // Baileys 6.7.24 reports server inventory and upload quantity at info.
    // Keep those three numeric events; forward warnings/errors as usual and
    // suppress every other info message to avoid expanding daemon log data.
    hooks: { logMethod(args, method, level) {
      if (level === 30) {
        const msg = String(args.at(-1) ?? '')
        const found = msg.match(/^(\d+) pre-keys found on server$/)
        const upload = msg.match(/^(uploading|uploaded) pre-keys$/)
        if (found) logger.info({ serverPreKeys: Number(found[1]) }, 'Baileys pre-key server inventory')
        else if (upload) logger.info({ operation: upload[1], count: Number(args[0]?.count) || 0 }, 'Baileys pre-key upload')
        return
      }
      return method.apply(this, args)
    } },
  })
  // Keep the hook optional: a logger or socket API change must not prevent a
  // connection. The logger passed to this socket is the one we wrap.
  try {
    undecryptableAckGuard = protectUndecryptableAck(baileysLogger, {
      current: () => sock === observedAckSocket && Boolean(sock?.ws?.isOpen),
      report: (failed) => {
        undecryptableAcksTotal++
        if (failed) undecryptableAcksFailed++
        logger[failed ? 'warn' : 'info']({ undecryptableAcksTotal, undecryptableAcksFailed }, 'Undecryptable message ACK result')
      },
      reportLid: (failed) => {
        lidSenderAcksTotal++
        if (failed) lidSenderAcksFailed++
        logger[failed ? 'warn' : 'info']({ lidSenderAcksTotal, lidSenderAcksFailed }, 'LID sender message ACK result')
      },
      reportGeneral: (failed) => {
        generalMessageAcksTotal++
        if (failed) generalMessageAcksFailed++
        logger[failed ? 'warn' : 'info']({ generalMessageAcksTotal, generalMessageAcksFailed }, 'General message ACK result')
      },
    })
  } catch { undecryptableAckGuard = null }
  let observedAckSocket = null

  sock = makeWASocket({
    version,
    auth: state,
    logger: undecryptableAckGuard?.logger || baileysLogger,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    // Identify as a Chrome web session, NOT "Desktop". This puts the daemon
    // in a different companion-device slot than the user's WhatsApp Desktop
    // app (Mac/Windows), so both can coexist without WhatsApp evicting the
    // older one. Eviction was the root cause of the 27-may 8:59-9:34 outage
    // (6 disconnects in 4 minutes when Danny opened WhatsApp on Mac).
    browser: ['Vault Daemon', 'Chrome', '120.0.0'],
    // Lower keepAlive than the 30s default. WhatsApp's server-side timeout
    // is ~30s; pinging at 10s gives 3 chances before a 408 disconnect.
    keepAliveIntervalMs: KEEPALIVE_INTERVAL_MS,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    defaultQueryTimeoutMs: DEFAULT_QUERY_TIMEOUT_MS,
    placeholderResendCache: createPlaceholderResendCache({
      canAskPhone: () => {
        const user = String(state.creds?.me?.id || '').split('@')[0].split(':')[0]
        return !user || fs.existsSync(path.join(AUTH_DIR, `session-${user}.0.json`))
      },
    }),
    // Critical for sender-side sync: when the user's phone (or another
    // companion device) cannot decrypt a message we sent, WhatsApp calls
    // back here for the original. messageStore is now persisted to disk
    // so this survives daemon restarts. Returning undefined here leaves
    // the phone stuck on "processing" forever — defensive logging below.
    getMessage: async (key) => {
      const msg = messageStore.get(key?.id)
      if (msg) {
        logger.debug({ msgId: key.id }, 'getMessage hit (served from persistent store)')
        return msg
      }
      logger.warn({ msgId: key?.id, remoteJid: key?.remoteJid }, 'getMessage MISS — recipient device may stay on "processing"')
      return undefined
    },
  })
  humanSender.socketChanged?.(sock)
  offlineGuard = protectOfflineBuffer(sock, { log: (fields, message) => logger.info(fields, message) })
  if (openDeadline) clearTimeout(openDeadline)
  const openingSock = sock
  let opened = false
  openDeadline = setTimeout(() => {
    if (sock !== openingSock || opened || connected) return
    logger.warn('Socket did not open within 120s; ending it so reconnect can run')
    try { openingSock.end(undefined) } catch { try { openingSock.ws?.close?.() } catch {} }
  }, 120_000)
  openDeadline.unref?.()
  observedAckSocket = sock
  undecryptableAckGuard?.setSocket(sock)
  const thisAckGuard = undecryptableAckGuard
  const thisGuard = offlineGuard
  // Baileys' private offline processor cannot be repaired here. Count received
  // offline nodes separately from consumer progress to expose a stuck queue.
  const observedSock = sock
  for (const tag of ['message', 'receipt', 'notification', 'call']) {
    sock.ws?.on?.(`CB:${tag}`, (node) => {
      if (observedSock !== sock) return
      if (node?.attrs?.offline) offlineNodesSeen++
      const content = node?.content
      if (tag !== 'message' || !Array.isArray(content) ||
          !content.some(child => child?.tag === 'unavailable') || content.some(child => child?.tag === 'enc')) return
      const user = String(state.creds?.me?.id || '').split('@')[0].split(':')[0]
      if (!user || fs.existsSync(path.join(AUTH_DIR, `session-${user}.0.json`))) return
      unavailableSkippedRing.push({ ts: Date.now() })
      logger.warn({ unavailableSkipped24h: countSince(unavailableSkippedRing, RING_WINDOW_MS) },
        'WhatsApp marked an unavailable message; the phone copy was unavailable and no retry receipt was observed')
    })
  }

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('contacts.set', ({ contacts: newContacts }) => {
    for (const c of newContacts || []) {
      if (c.id) contacts[c.id] = { ...contacts[c.id], ...c }
    }
  })
  sock.ev.on('contacts.upsert', (newContacts) => {
    for (const c of newContacts || []) {
      if (c.id) contacts[c.id] = { ...contacts[c.id], ...c }
    }
  })

  // Shared message-processing pipeline. Called from BOTH messages.upsert
  // (live, in-band messages) AND messaging-history.set (post-reconnect bulk
  // dump that fills any gap caused by daemon downtime, network drop, or
  // companion-device eviction).
  //
  // The 2000-ID window suppresses replay within a recovery batch; older replays
  // beyond that window remain an accepted retention limit.
  // Dedup via processedIds prevents retained msgIds being appended twice,
  // so calling this from multiple event sources is safe.
  //
  // Returns the number of messages actually appended (used for logging the
  // "recovered N messages after reconnect" metric).
  function processMessages(messages, source) {
    let appended = 0
    const pendingMedia = []
    const coordinator = processMessages.coordinator || (processMessages.coordinator = (() => { const ids=new Set(),queues=new Map(); return {reserve(jid,id){const key=`${jid}\0${id}`;if(ids.has(key))return false;ids.add(key);return true},release(jid,id){ids.delete(`${jid}\0${id}`)},hasPending(jid){return queues.has(jid)},enqueue(jid,work){const before=queues.get(jid)||Promise.resolve(),next=before.then(work),tail=next.catch(()=>{});queues.set(jid,tail);const clear=()=>{if(queues.get(jid)===tail)queues.delete(jid)};tail.then(clear,clear);return next}} })())
    for (const msg of messages || []) {
      rememberMessage(msg.key, msg.message)

      const jid = msg.key?.remoteJid
      if (!jid) continue
      if (isJidStatusBroadcast(jid)) continue
      if (typeof isJidNewsletter === 'function' && isJidNewsletter(jid)) continue

      const msgId = msg.key?.id
      if (!msgId || isProcessed(jid, msgId)) continue

      // Signal decryption failure. Baileys surfaces these as a CIPHERTEXT stub
      // (messageStubType === 2) on the normal upsert path, carrying the jid and
      // the literal reason. This is the positive evidence used for DRIFT; the
      // old code discarded it one line below, at `if (!text) continue`.
      if (msg.messageStubType === 2) {
        pushDecryptFail(jid, msgId, msg.messageStubParameters?.[0] ?? 'unknown')
      }
      humanSender.add(msg)

      let text
      try { text = extractText(msg) } catch {
        const media = msg?.message || {}
        if (media.documentMessage) text = `[Document: ${safePart(media.documentMessage.fileName || 'file')}]`
        else if (media.imageMessage) text = '[Image]'
        else if (media.audioMessage?.ptt) text = '[Voice note]'
        else continue
      }
      if (!text) {
        // Decrypted, with nothing to write (a reaction, a protocol message):
        // it is no longer an undecryptable message.
        if (msg.message && msg.messageStubType !== 2 && typeof recoverDecryptFail === 'function') recoverDecryptFail(jid, msgId)
        continue
      }

      const isGroup = isJidGroup(jid) || jid.includes('@broadcast')
      const senderName = getSenderName(msg, isGroup)
      const ts = Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000)
      let mediaKind = null
      const mediaCandidate = Boolean(msg?.message?.documentMessage || msg?.message?.imageMessage || msg?.message?.audioMessage || msg?.message?.videoMessage || msg?.message?.stickerMessage)

      const append = (messageText) => {
        if (messageText) text = messageText
        appendMessage(jid, senderName, text, ts)
        markProcessed(jid, msgId)
        if (typeof recoverDecryptFail === 'function') recoverDecryptFail(jid, msgId)
        coordinator.release(jid, msgId)
        // Which lane does this belong to? A message counts as real inbound only
        // if it fails all three ownership tests. Getting this wrong is exactly
        // how the old signal stayed green through a 28-day outage: this vault
        // sends itself scheduled reminders, and they land in the inbox under
        // the user's own push name — not as "Me".
        const isOwn = Boolean(msg.key?.fromMe)
          || (ownJidBare && jidBare(jid) === ownJidBare)
          || senderName === SENDER_NAME
        if (isOwn) {
          lastOwnEchoAt = new Date().toISOString()
        } else {
          lastInboundRealAt = new Date().toISOString()
          inboundRing.push({ ts: Date.now(), jid: jidBare(jid) })
          // A real inbound can clear a decrypt-driven DRIFT once its rolling
          // failure count has fallen below threshold; do not wait for reconnect.
          _recomputeDaemonState('message.inbound')
        }
        appended++

        if (!mediaCandidate) logger.info({ jid: jid.split('@')[0], from: senderName, source, preview: text.slice(0, 50) }, 'Message appended')
        else logger.info(mediaLogMetadata(source, mediaKind || 'unknown'), 'Media message appended')
      }
      try {
        const info = attachmentInfo(msg)
        mediaKind = info?.kind || null
        if (info && !mediaEnabled()) {
          try { audit('media.skipped', mediaAuditMetadata({ type: info.kind, size: info.size, chatType: jid.includes('@g.us') ? 'group' : 'individual', chatHash: crypto.createHash('sha256').update(String(jid)).digest('hex').slice(0,12), reason: 'disabled' })) }
          catch (err) { logger.warn({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Media audit failed') }
          append()
          continue
        }
        if (!info) {
          if (mediaCandidate && mediaEnabled() && !mediaAvailable) {
            if (!coordinator.reserve(jid,msgId)) continue
          pendingMedia.push(coordinator.enqueue(jid, async () => { try { if (isProcessed(jid,msgId)) { coordinator.release(jid,msgId); return }; const saved = await saveIncomingMedia(msg,jid,ts); if (saved === false) { coordinator.release(jid,msgId); return }; append(saved || undefined) } catch (err) { coordinator.release(jid,msgId); logger.error({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Failed to process queued media message') } }))
            continue
          }
          if (mediaCandidate && mediaEnabled()) {
            const candidate=msg?.message?.documentMessage||msg?.message?.imageMessage||msg?.message?.audioMessage||msg?.message?.videoMessage||msg?.message?.stickerMessage
            try { audit('media.skipped', mediaAuditMetadata({ type: mediaCandidateType(msg?.message), size:Number(candidate?.fileLength)||0, chatType: jid.includes('@g.us') ? 'group' : 'individual', chatHash: crypto.createHash('sha256').update(String(jid)).digest('hex').slice(0,12), reason: 'unsupported' })) }
            catch (err) { logger.warn({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Media audit failed') }
          }
          if (mediaEnabled() && coordinator.hasPending(jid)) {
            if (!coordinator.reserve(jid,msgId)) continue
            pendingMedia.push(coordinator.enqueue(jid, () => {
              if (isProcessed(jid, msgId)) { coordinator.release(jid,msgId); return }
              append()
            }).catch(err => { coordinator.release(jid,msgId); logger.error({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Failed to append queued message') }))
          } else append()
          continue
        }
        if (!coordinator.reserve(jid,msgId)) continue
        const task = coordinator.enqueue(jid, () => isProcessed(jid, msgId) ? false : saveIncomingMedia(msg, jid, ts)).then(result => {
          if (result === false) { coordinator.release(jid, msgId); return }
          append(result || undefined)
        }).catch((err) => {
          coordinator.release(jid, msgId)
          logger.error({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Failed to append media message')
        })
        pendingMedia.push(task)
      } catch (err) {
        append()
        logger.error({ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(err?.name || '') ? err.name : 'Error' }, 'Failed to prepare media message')
      }
    }
    return pendingMedia.length ? Promise.all(pendingMedia).then(() => appended) : appended
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    try { await processMessages(messages, `upsert:${type}`) } catch (err) { logger.error({ errorClass: err?.name || 'Error' }, 'Could not process upsert batch') }
    lastOfflineProgressAt = new Date().toISOString()
    try { saveState() } catch (err) { logger.error({ err }, 'Could not save daemon state after upsert') }
    // Persist messageStore at the end of every inbound batch (instead of
    // waiting up to 30s for the periodic flush). If the daemon dies between
    // a message arriving and the next periodic flush, the recipient of any
    // subsequent retry-request hits getMessage MISS and stays in "waiting".
    // _saveMessageStoreInFlight guards against concurrent writes, so this
    // is cheap to call from a hot handler.
    try { saveMessageStore() } catch (err) { logger.error({ err }, 'Could not save message store after upsert') }
  })

  // Receipts and message updates from our companion phone mean those inbound
  // messages have already been read; never send a redundant read receipt.
  sock.ev.on('message-receipt.update', updates => {
    for (const update of updates || []) if (!update?.key?.fromMe && update?.receipt?.readTimestamp) humanSender.clearOwnRead(update.key?.remoteJid, update?.receipt?.messageIDs || update?.receipt?.messageIds || update?.key?.id)
  })
  sock.ev.on('messages.update', updates => {
    for (const update of updates || []) if (!update?.key?.fromMe && update?.update?.status >= 4) humanSender.clearOwnRead(update.key?.remoteJid, update?.key?.id)
  })

  // CRITICAL: After every reconnect, WhatsApp re-delivers any messages we
  // missed during the gap via messaging-history.set. Before this handler
  // existed, those messages were dropped on the floor — that's how Alejandra
  // Martinez's 27-may messages were lost (daemon was down 8:59-9:34, came
  // back, never processed the missed inbound).
  //
  // syncType values: 0=FULL, 1=ON_DEMAND, 2=RECENT, 3=PUSH_NAME, 4=NON_BLOCKING_DATA.
  // We process all of them — the dedup map filters duplicates.
  sock.ev.on('messaging-history.set', async ({ messages, syncType, isLatest, progress }) => {
    if (!messages || messages.length === 0) return
    let recovered = 0
    try { recovered = await processMessages(messages, `history:${syncType}`) } catch (err) { logger.error({ errorClass: err?.name || 'Error' }, 'Could not process history batch') }
    lastOfflineProgressAt = new Date().toISOString()
    logger.info({
      received: messages.length,
      recovered,
      syncType,
      isLatest,
      progress,
    }, 'History sync processed (gap recovery)')
    try { saveState() } catch (err) { logger.error({ err }, 'Could not save daemon state after history') }
    try { saveMessageStore() } catch (err) { logger.error({ err }, 'Could not save message store after history') }
  })

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      thisGuard.open()
      opened = true
      if (openDeadline) { clearTimeout(openDeadline); openDeadline = null }
      connected = true
      loggedOutDormant = false
      try { fs.unlinkSync(LOGGED_OUT_FILE) } catch {}
      reconnectDelay = 3000
      disconnectedSince = null
      // Resolve our own number so self-sent messages can be excluded from the
      // inbound signal. Without this the vault's own scheduled reminders would
      // register as incoming traffic and mask a total reception outage.
      ownJidBare = jidBare(sock?.user?.id)
      logger.info({ ownJid: ownJidBare }, 'Connected to WhatsApp')
      _recomputeDaemonState('connection.open')
    }

    if (connection === 'close') {
      // Drain only; _connect() retires the socket, so its creds.update stays live.
      thisGuard.close()
      if (openDeadline) { clearTimeout(openDeadline); openDeadline = null }
      thisAckGuard?.close()
      connected = false
      humanSender.socketClosed?.(observedSock)
      recentReconnects.push(Date.now())
      _recomputeDaemonState('connection.close')
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        daemonState = 'LOGGED_OUT'
        loggedOutDormant = true
        recordLoggedOut()
        finishProcessRun(false, 'logged_out')
        logger.fatal('Logged out by WhatsApp. Re-pairing needs the phone; credentials were kept.')
        releaseLock()
        process.exit(2)
      }

      // ±25% jitter on the backoff delay. Without jitter, all companion
      // devices on the same WhatsApp account synchronise their reconnect
      // attempts (thundering herd), which makes each individual retry MORE
      // likely to fail when the server is throttling. Adding jitter spreads
      // retries across a window so each one sees a less-loaded server.
      const action = DISCONNECT_ACTIONS[code]
      disconnectedSince = disconnectedSince || new Date().toISOString()
      if (action) {
        logger.warn({ code, klass: action.klass, note: action.note }, 'Classified disconnect')
        if (action.delayMs === 0) reconnectDelay = 3000
        scheduleReconnect(Math.max(action.delayMs, action.delayMs === 0 ? 0 : reconnectDelay), `code-${code}`)
        if (action.delayMs === 0) return
      } else {
        scheduleReconnect(reconnectDelay, `code-${code ?? 'unknown'}`)
      }
      reconnectDelay = Math.min(reconnectDelay * 2, 60000)
    }
  })
}

// ── Periodic tasks ───────────────────────────────────────────────────────────

// >>> runtime-recovery-state
function pauseExpiry() {
  try {
    const expiry = Number(fs.readFileSync(PAUSE_FILE, 'utf8').trim())
    return Number.isFinite(expiry) && expiry > Date.now() / 1000 ? expiry : 0
  } catch { return 0 }
}

function cleanupOrphanHeartbeatTemps() {
  let names = []
  try { names = fs.readdirSync(__dir) } catch { return }
  for (const name of names) {
    const match = /^\.daemon_heartbeat\.tmp-(\d+)$/.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    let alive = true
    try { process.kill(pid, 0) } catch (err) { if (err?.code === 'ESRCH') alive = false }
    if (!alive) { try { fs.unlinkSync(path.join(__dir, name)) } catch {} }
  }
}

function authCredentialFingerprint() {
  try {
    const creds = fs.readFileSync(path.join(AUTH_DIR, 'creds.json'))
    const parsed = JSON.parse(creds.toString('utf8'))
    if (typeof parsed?.me?.id !== 'string' || !parsed.me.id.trim()) return null
    return crypto.createHmac('sha256', decryptFingerprintKey).update(creds).digest('hex')
  } catch { return null }
}

function matchingLoggedOutMarker() {
  let raw
  try {
    raw = fs.readFileSync(LOGGED_OUT_FILE, 'utf8')
  } catch (err) { return err?.code !== 'ENOENT' }
  const fingerprint = authCredentialFingerprint()
  if (!fingerprint) return true
  let marked = null
  try { marked = JSON.parse(raw)?.fingerprint } catch {}
  if (marked === fingerprint) return true
  // Other credentials, or a marker cut short by a full disk: try once. If the
  // session is still closed, WhatsApp says so and a complete marker is written.
  try { fs.unlinkSync(LOGGED_OUT_FILE) } catch {}
  return false
}

// sync.mjs leaves its PID here while it pairs. The credentials change halfway
// through a pairing, and connecting then would use the same identity twice.
function pairingActive() {
  try {
    const pid = Number(fs.readFileSync(path.join(__dir, '.pairing'), 'utf8').trim())
    if (!Number.isInteger(pid) || pid <= 0) return false
    process.kill(pid, 0)
    const ps = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', timeout: 5000 })
    return ps.status !== 0 || /sync\.mjs/.test(ps.stdout)
  } catch { return false }
}

function publishStateFile(file, suffix, data) {
  const temp = `${file}.${suffix}-${process.pid}`
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 })
    fs.renameSync(temp, file)
  } catch (err) {
    try { fs.unlinkSync(temp) } catch {}
    throw err
  }
}

function recordLoggedOut() {
  try {
    publishStateFile(LOGGED_OUT_FILE, 'tmp', { fingerprint: authCredentialFingerprint(), at: new Date().toISOString() })
  } catch (err) { logger.warn({ errorClass: err?.name || 'Error' }, 'Could not persist logged-out state') }
  try {
    publishStateFile(HEARTBEAT_FILE, 'logout', { ts: new Date().toISOString(), pid: process.pid,
      connected: false, state: 'LOGGED_OUT', ...inboundHealth() })
  } catch (err) { logger.warn({ errorClass: err?.name || 'Error' }, 'Could not publish logged-out heartbeat') }
}
// <<< runtime-recovery-state

function heartbeatPayload() {
  return {
    ts: new Date().toISOString(),
    pid: process.pid,
    connected,
    state: daemonState,
    ...inboundHealth(),
    secondsBuffered: offlineGuard?.health().secondsBuffered || 0,
    forcedFlushes: forcedFlushesTotal + (offlineGuard?.health().forcedFlushes || 0),
    undecryptableAcksTotal,
    undecryptableAcksFailed,
    lidSenderAcksTotal,
    lidSenderAcksFailed,
    generalMessageAcksTotal,
    generalMessageAcksFailed,
    offlineNodesSeen,
    lastOfflineProgressAt,
    messageStoreSize: messageStore.size,
    indexSize: jidToFile.size,
    reconnectsInWindow: recentReconnects.length,
    successfulSendsInWindow: recentSuccessfulSends.length,
  }
}

function writeInitialHeartbeat() {
  const temp = `${HEARTBEAT_FILE}.tmp-${process.pid}`
  try {
    fs.writeFileSync(temp, JSON.stringify(heartbeatPayload()), { mode: 0o600 })
    fs.renameSync(temp, HEARTBEAT_FILE)
    fs.chmodSync(HEARTBEAT_FILE, 0o600)
  } catch (err) {
    try { fs.unlinkSync(temp) } catch {}
    logger.warn({ errorClass: err?.name || 'Error' }, 'Could not publish initial heartbeat')
  }
}

// >>> bounded-log-rotation
function rotateLaunchdLogs() {
  const maxBytes = 10 * 1024 * 1024
  for (const logPath of [path.join(__dir, 'logs', 'daemon-stdout.log'), path.join(__dir, 'logs', 'daemon-stderr.log')]) {
    let fd
    try {
      const size = fs.statSync(logPath).size
      if (size <= maxBytes) continue
      const previous = `${logPath}.1`
      const older = `${logPath}.2`
      try { if (fs.existsSync(previous)) fs.copyFileSync(previous, older) } catch {}
      try {
        fd = fs.openSync(logPath, 'r')
        const length = Math.min(size, maxBytes)
        const tail = Buffer.alloc(length)
        const read = fs.readSync(fd, tail, 0, length, Math.max(0, size - length))
        fs.writeFileSync(previous, tail.subarray(0, read))
      } catch {} finally {
        if (fd !== undefined) { try { fs.closeSync(fd) } catch {}; fd = undefined }
      }
      try { fs.truncateSync(logPath, 0) } catch {}
    } catch {
      if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
      // Logging must never make the daemon exit, especially when the disk is full.
    }
  }
}
// <<< bounded-log-rotation

// The watchdog restarts the daemon; the daemon brings the watchdog back if its
// job was unloaded. wa-fix.py decides ownership and honors a live update.
function ensureWatchdogLoaded() {
  if (process.platform !== 'darwin') return
  execFile('python3', [path.join(__dir, 'wa-fix.py'), 'ensure-watchdog'], { timeout: 30000 }, (err) => {
    if (err) logger.warn({ code: err.code ?? null }, 'Could not make sure the watchdog job is loaded')
  })
}

function startPeriodicTasks() {
  setTimeout(ensureWatchdogLoaded, 2 * 60 * 1000).unref()
  setInterval(ensureWatchdogLoaded, 10 * 60 * 1000).unref()
  rotateLaunchdLogs()
  setInterval(rotateLaunchdLogs, Number(process.env.WA_LAUNCHD_LOG_ROTATE_MS || 60 * 60 * 1000))
  servicePaused = pauseExpiry() > 0
  if (servicePaused) daemonState = 'PAUSED'
  // Rebuild file index every 5 minutes
  setInterval(() => {
    buildFileIndex()
  }, 5 * 60 * 1000)

  // Save state every minute
  setInterval(() => {
    try { saveState() } catch (err) { logger.warn({ errorClass: err?.name || 'Error' }, 'Could not save daemon state') }
  }, 60 * 1000)

  // Persist messageStore to disk every 30s. This is what makes getMessage
  // retries work across daemon restarts (the actual root-cause fix for
  // "messages stuck on processing on sender side").
  setInterval(() => {
    saveMessageStore()
  }, MSGSTORE_SAVE_INTERVAL_MS)

  // Heartbeat: touch a file periodically. An external watchdog can detect
  // a hung (vs dead) daemon by mtime staleness, since launchd's KeepAlive
  // doesn't catch processes that are alive-but-frozen. Async write so the
  // heartbeat itself doesn't stall the event loop during heavy processing.
  let heartbeatWriting = false
  setInterval(() => {
    if (heartbeatWriting) return
    heartbeatWriting = true
    const pauseActive = pauseExpiry() > 0
    if (pauseActive !== servicePaused) {
      servicePaused = pauseActive
      if (servicePaused) {
        if (sock) {
          connected = false
          disconnectedSince ||= new Date().toISOString()
          retireSocket(sock, offlineGuard)
          offlineGuard = null
        }
        daemonState = 'PAUSED'
      } else if (loggedOutDormant) {
        daemonState = 'LOGGED_OUT'
      } else {
        daemonState = DAEMON_STATE.STARTING
        connect().catch(err => {
          logger.error({ errorClass: err?.name || 'Error' }, 'Connect after pause failed')
          scheduleReconnect(reconnectDelay, 'retry-after-pause')
        })
      }
    }
    if (loggedOutDormant && !servicePaused && !pairingActive() && !matchingLoggedOutMarker()) {
      loggedOutDormant = false
      daemonState = DAEMON_STATE.STARTING
      disconnectedSince = null
      logger.info('Credentials changed after logout; attempting connection')
      connect().catch(err => {
        logger.error({ errorClass: err?.name || 'Error' }, 'Connect after re-pair failed')
        scheduleReconnect(reconnectDelay, 'retry-after-repair')
      })
    }
    if (!signalSince) {
      signalSince = new Date().toISOString()
      try { saveState() } catch (err) { logger.warn({ errorClass: err?.name || 'Error' }, 'Could not save health observation start') }
    }
    pruneRings()
    _recomputeDaemonState('health.pulse')
    if (typeof maybeRepairPreKeys === 'function') {
      maybeRepairPreKeys().catch(err => logger.warn({ errorClass: err?.name || 'Error' }, 'Pre-key repair failed'))
    }
    const heartbeatTemp = `${HEARTBEAT_FILE}.tmp-${process.pid}`
    fs.writeFile(heartbeatTemp, JSON.stringify(heartbeatPayload()), { mode: 0o600 }, (err) => {
      if (err) { heartbeatWriting = false; fs.unlink(heartbeatTemp, () => {}); return }
      fs.rename(heartbeatTemp, HEARTBEAT_FILE, (renameError) => {
        heartbeatWriting = false
        if (renameError) fs.unlink(heartbeatTemp, () => {})
      })
    })
  }, HEARTBEAT_INTERVAL_MS)

  // Audit rotation + retention, hourly.
  setInterval(() => {
    try {
      if (!fs.existsSync(AUDIT_FILE)) return
      // Safe to rename: audit lines are written with appendFileSync, which opens
      // and closes per call, so no descriptor is left pointing at the old inode.
      // (The daemon log needs copy-truncate for exactly the opposite reason.)
      if (fs.statSync(AUDIT_FILE).size > AUDIT_MAX_BYTES) {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')
        fs.renameSync(AUDIT_FILE, path.join(__dir, `audit-${stamp}.jsonl`))
        audit('audit.rotated', { archived: `audit-${stamp}.jsonl` })
      }

      // Prune archives past the retention window. The deletion is itself
      // recorded in the live trail: an audit log that silently loses entries is
      // indistinguishable from one that was tampered with.
      const cutoff = Date.now() - AUDIT_RETENTION_DAYS * 86400000
      const expired = fs.readdirSync(__dir)
        .filter(f => /^audit-\d{8}\d{6}\.jsonl$/.test(f))
        .filter(f => {
          try { return fs.statSync(path.join(__dir, f)).mtimeMs < cutoff } catch { return false }
        })
      for (const f of expired) {
        try { fs.unlinkSync(path.join(__dir, f)) } catch { continue }
      }
      if (expired.length) {
        audit('audit.pruned', { removed: expired, retentionDays: AUDIT_RETENTION_DAYS })
      }
    } catch (err) {
      logger.error({ err }, 'Audit rotation failed')
    }
    // Interval is configurable so the policy can actually be exercised in a
    // test instead of being taken on faith for an hour at a time.
  }, Number(process.env.WA_AUDIT_ROTATE_MS || 60 * 60 * 1000))

  // Rotate log if > 10MB
  setInterval(() => {
    const logPath = path.join(__dir, 'logs', 'daemon.log')
    try {
      const stat = fs.statSync(logPath)
      if (stat.size > 10 * 1024 * 1024) {
        // Copy-truncate, never rename. Renaming a file that an open descriptor
        // still points at makes the writer keep filling the renamed inode while
        // the canonical path stays absent — which is exactly how the
        // session-keys check came to report "clean slate" forever, by absence
        // of its own input. Truncating in place keeps the fd valid.
        const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
        try { fs.copyFileSync(logPath, `${logPath}.${stamp}`) } catch {}
        fs.truncateSync(logPath, 0)
        // Keep 5 dated generations. A single .1 destroyed on every cycle gave a
        // forensic window shorter than the 28-day incident it had to explain.
        const dir = path.dirname(logPath)
        const base = path.basename(logPath)
        const olds = fs.readdirSync(dir)
          .filter(f => f.startsWith(base + '.') && /\.\d{12}$/.test(f))
          .sort()
        for (const f of olds.slice(0, Math.max(0, olds.length - 5))) {
          try { fs.unlinkSync(path.join(dir, f)) } catch {}
        }
        logger.info({ generations: Math.min(olds.length + 1, 5) }, 'Log rotated (copy-truncate)')
      }
    } catch {}
  }, 60 * 60 * 1000)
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

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  cleanupOrphanHeartbeatTemps()
  acquireLock()
  loadState()
  beginProcessRun()
  writeInitialHeartbeat()
  loadMessageStore()
  buildFileIndex()

  servicePaused = pauseExpiry() > 0
  loggedOutDormant = matchingLoggedOutMarker()
  if (servicePaused) daemonState = 'PAUSED'
  else if (loggedOutDormant) daemonState = 'LOGGED_OUT'

  const ipcServer = startIPC()
  startPeriodicTasks()

  let shuttingDown = false
  const shutdown = async (signal) => {
    if (shuttingDown) process.exit(0)
    shuttingDown = true
    finishProcessRun(true, pauseExpiry() > 0 ? 'pause' : signal)
    logger.info(`${signal} received, shutting down...`)
    offlineGuard?.close()
    for (const entry of retiringSockets.values()) entry.guard?.flush()
    await new Promise((resolve) => setTimeout(resolve, 1500))
    offlineGuard?.flush()
    for (const entry of [...retiringSockets.values()]) entry.finish()
    // A full disk must not turn a clean stop into an unhandled rejection that
    // leaves the lock behind.
    try { saveState() } catch (err) { logger.error({ err }, 'Could not save daemon state on shutdown') }
    try { saveMessageStore() } catch (err) { logger.error({ err }, 'Could not save message store on shutdown') }
    try { releaseLock() } catch {}
    try { ipcServer.close() } catch {}
    try { fs.unlinkSync(SOCKET_PATH) } catch {}
    process.exit(0)
  }
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })
  process.on('SIGINT', () => { void shutdown('SIGINT') })
  process.on('unhandledRejection', (err) => {
    if (isBaileysRequestRejection(err)) {
      logger.warn({ code: Number.isInteger(err) ? err : (err.data ?? err.output?.statusCode), reason: String(err.message || '').slice(0, 80) }, 'Baileys request failed in background; daemon stays up')
      if (!connected && sock) {
        try { sock.end(undefined) } catch { try { sock.ws?.close?.() } catch {} }
      }
      return
    }
    logger.fatal({ err }, 'Unhandled rejection')
    finishProcessRun(false, 'unhandled_rejection')
    releaseLock()
    process.exit(1)
  })

  if (!servicePaused && !loggedOutDormant) await connect()
  else if (loggedOutDormant) logger.warn('Logged-out state remains visible; waiting for credentials to change after phone re-pairing')
  logger.info({ pid: process.pid }, 'Daemon started')
}

if (process.env.WA_DAEMON_IMPORT_ONLY !== '1') {
  main().catch((err) => {
    logger.fatal({ err }, 'Fatal error')
    finishProcessRun(false, 'fatal_error')
    releaseLock()
    process.exit(1)
  })
}
