import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SCRIPTS = path.join(ROOT, 'scripts')


function mutateDaemon(source) {
  const mutant = process.env.WA_DOCUMENT_MUTANT
  if (mutant === 'folder-option') source = source.replace("(configuredRoots && !allowedDocumentRoots().some((root) => pathIsInside(root, realPath)))", 'false')
  if (mutant === 'size-option') source = source.replaceAll('DOCUMENT_MAX_BYTES && stat.size > DOCUMENT_MAX_BYTES', 'false').replaceAll('DOCUMENT_MAX_BYTES && total > DOCUMENT_MAX_BYTES', 'false')
  if (mutant === 'first-ambiguous') source = source.replace('if (matches.length > 1) {', 'if (false && matches.length > 1) {')
  if (mutant === 'silence-blocks') source = source.replace("if (daemonState === DAEMON_STATE.DRIFT_DETECTED) return { reason: 'drift' }", "if (daemonState === DAEMON_STATE.CONNECTED || daemonState === DAEMON_STATE.DRIFT_DETECTED) return { reason: 'drift' }")
  if (mutant === 'audit-jid') source = source.replace('base.jidHash = crypto.createHash', 'base.jid = guarded.resolved.jid\n    base.jidHash = crypto.createHash')
  if (mutant === 'error-message') source = source.replace("error: 'No pude enviar el documento por WhatsApp. Puedes intentarlo de nuevo', cause: 'send_failed'", "error: err.message, cause: 'send_failed'")
  if (mutant === 'raw-client') source = source.replaceAll("typeof cmd.client === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(cmd.client) ? cmd.client : 'unknown'", "typeof cmd.client === 'string' ? cmd.client.slice(0, 64) : 'unknown'")
  if (mutant === 'raw-candidate') source = source.replace("/\\d{7,}|@|[\\\\/]/.test(name) ? `Candidato ${index + 1}` : name", "false ? `Candidato ${index + 1}` : name")
  if (mutant === 'success-jid') source = source.replace("{ ok: true, displayName: guarded.resolved.displayName", "{ ok: true, jid: guarded.resolved.jid, displayName: guarded.resolved.displayName")
  if (mutant === 'append-error') source = source.replace("{ errorClass: /^[A-Za-z0-9_.-]{1,64}$/.test(appendErr?.name || '') ? appendErr.name : 'Error' }", "{ err: appendErr }")
  if (mutant === 'sync-document-read') source = source.replace('const sha256 = fileResult.sha256', "const document = fs.readFileSync(fileResult.tempPath); const sha256 = crypto.createHash('sha256').update(document).digest('hex')")
  if (mutant === 'parent-race') source = source.replace('stat.dev !== pathStat.dev || stat.ino !== pathStat.ino', 'false')
  return source
}

async function loadDaemonHarness({ allowedDirs = '', maxBytes = undefined, protectCredentials = true } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-document-313-'))
  const scriptsDir = path.join(temp, 'scripts')
  const vault = path.join(temp, 'vault')
  const inbox = path.join(temp, 'inbox')
  fs.mkdirSync(path.join(scriptsDir, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(scriptsDir, 'logs'), { recursive: true })
  fs.mkdirSync(path.join(scriptsDir, 'baileys_auth'), { recursive: true })
  fs.mkdirSync(path.join(vault, 'docs'), { recursive: true })
  fs.mkdirSync(inbox, { recursive: true })
  fs.writeFileSync(path.join(scriptsDir, '.media_config.json'), JSON.stringify({ humanSend: false, readBeforeReply: false }), { mode: 0o600 })
  for (const name of ['atomic-auth-state.mjs', 'lib/baileys-compat.mjs', 'lib/auth-version-backup.mjs', 'lib/human-send.mjs']) {
    fs.copyFileSync(path.join(SCRIPTS, name), path.join(scriptsDir, name))
  }

  let source = mutateDaemon(fs.readFileSync(path.join(SCRIPTS, 'daemon.mjs'), 'utf8'))
  // The daemon's Baileys imports are not exercised by this IPC harness. Stub
  // them so the suite remains isolated from native crypto/keychain providers.
  source = source.replace("const baileys = await import('@whiskeysockets/baileys')", `const baileys = {
    makeWASocket() {}, useMultiFileAuthState() {}, fetchLatestBaileysVersion() {},
    DisconnectReason: {}, isJidGroup() {}, isJidStatusBroadcast() {}, isJidNewsletter() {},
  }`)
  if (!protectCredentials) source = source.replace('const PROTECT_OWN_CREDENTIALS = true', 'const PROTECT_OWN_CREDENTIALS = false')
  source = source.replace(/const logger = pino\(\{[\s\S]*?\n\}\)/, `const logger = {
    debug() {}, info() {}, warn() {}, error(fields, message) { __testLogRows.push({ fields, message }) }, fatal() {},
  }`)
  assert.doesNotMatch(source, /const logger = pino\(/, 'test logger replacement target changed')
  source += `
async function __readStream(stream) { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return Buffer.concat(chunks) }
let __testCalls = []
let __testAppends = []
let __testSendError = null
let __testLogRows = []
export function __testState({ connected: isConnected = true, drift = false, decryptFailures = false, sendError = null, appendError = null, socketChangedBeforeSend = false, onWhatsApp = null } = {}) {
  pnLookupCache.clear()
  connected = isConnected
  daemonState = isConnected ? 'CONNECTED' : 'RECONNECTING'
  decryptFailRing.splice(0, decryptFailRing.length,
    ...Array.from({ length: drift || decryptFailures ? 30 : 0 }, (_, i) => ({ ts: Date.now() - i, jid: 'fixture', reason: 'fixture', grace: false })))
  recentReconnects.splice(0)
  recentSuccessfulSends.splice(0)
  __testCalls = []
  __testAppends = []
  __testSendError = sendError
  sock = { async sendMessage(jid, message) {
    if (message.document?.stream) message.__sentBytes = await __readStream(message.document.stream)
    __testCalls.push({ jid, message })
    if (__testSendError) throw __testSendError
    return { key: { id: 'fixture-msg-id' }, message: { documentMessage: {} } }
  } }
  if (onWhatsApp) sock.onWhatsApp = onWhatsApp
  humanSender.socketChanged?.(sock)
  if (socketChangedBeforeSend) humanSender.socketChanged?.({})
  appendMessage = (...args) => { if (appendError) throw appendError; __testAppends.push(args) }
  saveState = () => {}
  saveMessageStore = () => {}
  rememberMessage = () => {}
  // Cover the legacy IPC cause by forcing the contract state directly. Input
  // decrypt failures themselves must never transition the daemon into drift.
  // The guard re-evaluates first (S3-1054); freeze re-evaluation so the forced
  // state survives and the 'drift' cause can still be exercised.
  if (drift) { daemonState = 'DRIFT_DETECTED'; _recomputeDaemonState = () => {} }
}
export async function __testCommand(cmd) {
  let response = ''
  await handleIPCCommand(JSON.stringify(cmd), { write(value) { response += value } })
  return JSON.parse(response)
}
export const __testCallsRead = () => __testCalls
export const __testAppendsRead = () => __testAppends
export const __testLogsRead = () => __testLogRows
export function __testCleanupOrphanDocumentTemps() { cleanupOrphanDocumentTemps() }
export function __testAuditRows() {
  if (!fs.existsSync(AUDIT_FILE)) return []
  return fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\\n').filter(Boolean).map(line => JSON.parse(line))
}
export function __testClearAudit() { try { fs.unlinkSync(AUDIT_FILE) } catch {} }
`
  const daemonPath = path.join(scriptsDir, 'daemon.mjs')
  fs.writeFileSync(daemonPath, source)
  fs.writeFileSync(path.join(scriptsDir, 'package.json'), '{"type":"module"}')
  fs.symlinkSync(path.join(SCRIPTS, 'node_modules'), path.join(scriptsDir, 'node_modules'), 'dir')

  const envKeys = [
    'WA_DAEMON_IMPORT_ONLY', 'WA_SOCKET_PATH', 'WA_LEGACY_SOCKET_PATH', 'VAULT_ROOT',
    'WA_INBOX_PATH', 'WA_WEB_VERSION', 'WA_DECRYPT_GRACE_MS', 'WA_DOCUMENT_MAX_BYTES',
    'WA_DOCUMENT_ALLOWED_DIRS',
  ]
  const oldEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  const oldUmask = process.umask()
  process.env.WA_DAEMON_IMPORT_ONLY = '1'
  process.env.WA_SOCKET_PATH = path.join(temp, 'daemon.sock')
  process.env.WA_LEGACY_SOCKET_PATH = path.join(temp, 'legacy.sock')
  process.env.VAULT_ROOT = vault
  process.env.WA_INBOX_PATH = inbox
  process.env.WA_WEB_VERSION = '2.3000.1'
  process.env.WA_DECRYPT_GRACE_MS = '0'
  if (maxBytes === undefined) delete process.env.WA_DOCUMENT_MAX_BYTES
  else process.env.WA_DOCUMENT_MAX_BYTES = String(maxBytes)
  if (allowedDirs) process.env.WA_DOCUMENT_ALLOWED_DIRS = allowedDirs
  else delete process.env.WA_DOCUMENT_ALLOWED_DIRS
  try {
    const daemon = await import(`${pathToFileURL(daemonPath).href}?document-test=${Date.now()}-${Math.random()}`)
    return { daemon, temp, scriptsDir, vault, inbox, source }
  } catch (err) {
    fs.rmSync(temp, { recursive: true, force: true })
    throw err
  } finally {
    process.umask(oldUmask)
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function command(file, extra = {}) {
  return {
    cmd: 'send_document',
    jid: '5550100@s.whatsapp.net',
    path: file,
    client: 'document-test',
    ...extra,
  }
}


function put(f, name, data = '%PDF-1.7') { const file = path.join(f.vault, 'docs', name); fs.writeFileSync(file, data); return file }

test('IPC y MCP de documentos advierten el envío ambiguo y autorizan el reintento seguro', async () => {
  const f = await loadDaemonHarness()
  try {
    const file = put(f, 'ambiguous.pdf')
    const uncertain = new Error('socket changed after call')
    uncertain.cause = 'send_unconfirmed'
    uncertain.detailCause = 'send_timeout'
    f.daemon.__testState({ sendError: uncertain })
    const response = await f.daemon.__testCommand(command(file))
    assert.equal(response.cause, 'send_unconfirmed')
    assert.equal(response.detailCause, 'send_timeout')
    assert.match(response.error, /pudo haber salido; revisa el chat antes de volver a intentarlo/)
    assert.doesNotMatch(response.error, /inténtalo de nuevo/i)

    const mcp = fs.readFileSync(path.join(SCRIPTS, 'mcp', 'mcp-server.mjs'), 'utf8')
    const marker = "  if (name === 'whatsapp_send_document') {"
    const endMarker = "\n  if (name === 'whatsapp_daemon_status') {"
    const start = mcp.indexOf(marker), end = mcp.indexOf(endMarker, start)
    assert.ok(start >= 0 && end > start, 'MCP document handler target changed')
    const call = new Function('name', 'args', 'resolveContact', 'sendToDaemon', 'path', `return (async () => { ${mcp.slice(start, end)}\n})()`)
    const contact = () => ({ jid: '5550100@s.whatsapp.net', kind: 'individual', displayName: 'Fixture' })
    const uncertainMcp = await call('whatsapp_send_document', { to: 'Fixture', path: file }, contact, async () => response, path)
    assert.match(uncertainMcp.content[0].text, /send_unconfirmed.*detalle: send_timeout.*revisa el chat antes de volver a intentarlo/)
    assert.doesNotMatch(uncertainMcp.content[0].text, /inténtalo de nuevo/i)

    const safeResponse = { ok: false, cause: 'socket_changed', error: 'La conexión cambió antes de iniciar el envío; es seguro volver a intentarlo.' }
    const safeMcp = await call('whatsapp_send_document', { to: 'Fixture', path: file }, contact, async () => safeResponse, path)
    assert.match(safeMcp.content[0].text, /antes de iniciar el envío; es seguro volver a intentarlo/)
  } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('el IPC usa todos los causes fijados y la forma de éxito contractual', async () => {
  const f = await loadDaemonHarness()
  try {
    const file = put(f, 'contract.pdf', '%PDF-contract')
    f.daemon.__testState()
    const success = await f.daemon.__testCommand(command(file))
    assert.deepEqual(Object.keys(success).sort(), ['bytes', 'displayName', 'kind', 'msgId', 'ok', 'sha256'])
    assert.deepEqual({ ok: success.ok, bytes: success.bytes, kind: success.kind, msgId: success.msgId }, { ok: true, bytes: 13, kind: 'individual', msgId: 'fixture-msg-id' })
    assert.match(success.sha256, /^[a-f\d]{64}$/)
    for (const malformed of [null, 7, { cmd: 'send_document', jid: {}, path: file }, { cmd: 'send_document', jid: '5550100@s.whatsapp.net', path: 7 }, { cmd: 'send', to: '5550100@s.whatsapp.net', text: {} }, { cmd: 'not-a-command' }]) {
      assert.equal((await f.daemon.__testCommand(malformed)).ok, false)
    }
    assert.equal((await f.daemon.__testCommand(command(file))).ok, true, 'el daemon sigue atendiendo tras comandos mal formados')
    fs.mkdirSync(path.join(f.scriptsDir, '.run'), { recursive: true })
    const orphan = path.join(f.scriptsDir, '.run', 'document-old-process.tmp')
    fs.writeFileSync(orphan, 'orphan')
    f.daemon.__testCleanupOrphanDocumentTemps()
    assert.equal(fs.existsSync(orphan), false)
    f.daemon.__testState({ connected: false }); assert.equal((await f.daemon.__testCommand(command(file))).cause, 'not_connected')
    f.daemon.__testState(); assert.equal((await f.daemon.__testCommand(command(file, { jid: undefined, to: 'Missing contact' }))).cause, 'not_found')
    assert.equal((await f.daemon.__testCommand(command(path.join(f.vault, 'missing.pdf')))).cause, 'read_error')
    process.env.WA_DOCUMENT_ALLOWED_DIRS = path.join(f.vault, 'docs')
    const outside = path.join(f.temp, 'outside.pdf'); fs.writeFileSync(outside, '%PDF')
    assert.equal((await f.daemon.__testCommand(command(outside))).cause, 'outside_allowed')
    delete process.env.WA_DOCUMENT_ALLOWED_DIRS
    const limited = await loadDaemonHarness({ maxBytes: 2 })
    try { limited.daemon.__testState(); assert.equal((await limited.daemon.__testCommand(command(put(limited, 'large.pdf', '%PDF')))).cause, 'too_large') }
    finally { fs.rmSync(limited.temp, { recursive: true, force: true }) }
    process.env.WA_DOCUMENT_BLOCKLIST = 'contract'
    assert.equal((await f.daemon.__testCommand(command(file))).cause, 'blocked_name')
    delete process.env.WA_DOCUMENT_BLOCKLIST
    f.daemon.__testState({ sendError: new Error('private error') })
    assert.equal((await f.daemon.__testCommand(command(file))).cause, 'send_failed')
    f.daemon.__testState({ drift: true }); assert.equal((await f.daemon.__testCommand(command(file))).cause, 'drift')
  } finally { delete process.env.WA_DOCUMENT_ALLOWED_DIRS; delete process.env.WA_DOCUMENT_MAX_BYTES; delete process.env.WA_DOCUMENT_BLOCKLIST; fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('ac001: cualquier archivo regular se envía; las credenciales propias quedan protegidas', async () => {
  const f = await loadDaemonHarness()
  try {
    const file = put(f, 'anything.custom', 'opaque content')
    f.daemon.__testState()
    const ok = await f.daemon.__testCommand(command(file, { mimetype: 'application/x-client' }))
    assert.equal(ok.ok, true)
    assert.equal(ok.bytes, 14)
    assert.match(ok.sha256, /^[a-f\d]{64}$/)
    assert.equal(ok.kind, 'individual')
    assert.equal(ok.msgId, 'fixture-msg-id')
    assert.equal(f.daemon.__testCallsRead()[0].message.mimetype, 'application/x-client')
    const outsideDefault = path.join(f.temp, 'outside-default.bin'); fs.writeFileSync(outsideDefault, 'outside vault')
    assert.equal((await f.daemon.__testCommand(command(outsideDefault))).ok, true)
    process.env.WA_DOCUMENT_BLOCKLIST = 'blocked'
    const blocked = put(f, 'blocked-file.bin', 'plain')
    assert.equal((await f.daemon.__testCommand(command(blocked))).cause, 'blocked_name')
    delete process.env.WA_DOCUMENT_BLOCKLIST
    const constrained = await loadDaemonHarness({ allowedDirs: path.join(f.vault, 'docs'), maxBytes: 32 })
    try {
      process.env.WA_DOCUMENT_ALLOWED_DIRS = path.join(constrained.vault, 'docs')
      constrained.daemon.__testState()
      const outside = path.join(constrained.temp, 'outside.pdf'); fs.writeFileSync(outside, '%PDF')
      assert.equal((await constrained.daemon.__testCommand(command(outside))).cause, 'outside_allowed')
      const tooBig = put(constrained, 'large.bin', Buffer.alloc(33))
      assert.equal((await constrained.daemon.__testCommand(command(tooBig))).cause, 'too_large')
    } finally { delete process.env.WA_DOCUMENT_ALLOWED_DIRS; fs.rmSync(constrained.temp, { recursive: true, force: true }) }
    const auth = path.join(f.scriptsDir, 'baileys_auth', 'creds.pdf'); fs.writeFileSync(auth, '%PDF')
    const rejected = await f.daemon.__testCommand(command(auth))
    assert.equal(rejected.cause, 'blocked_name'); assert.equal(f.daemon.__testCallsRead().length, 2)
    const src = fs.readFileSync(path.join(SCRIPTS, 'daemon.mjs'), 'utf8')
    assert.match(src, /const PROTECT_OWN_CREDENTIALS = true/)
    const disabled = await loadDaemonHarness({ protectCredentials: false })
    try {
      const disabledAuth = path.join(disabled.scriptsDir, 'baileys_auth', 'creds.pdf'); fs.writeFileSync(disabledAuth, '%PDF')
      disabled.daemon.__testState()
      assert.equal((await disabled.daemon.__testCommand(command(disabledAuth))).ok, true)
    } finally { fs.rmSync(disabled.temp, { recursive: true, force: true }) }
  } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('ac002: expected_sha256 envía bytes coincidentes y rechaza cambio de un byte', async () => {
  const f = await loadDaemonHarness()
  try {
    const file = put(f, 'same.pdf', Buffer.from('%PDF-A'))
    const approved = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    f.daemon.__testState()
    const ok = await f.daemon.__testCommand(command(file, { expected_sha256: approved }))
  assert.equal(ok.ok, true); assert.equal(ok.bytes, 6); assert.match(ok.sha256, /^[a-f\d]{64}$/); assert.equal(ok.kind, 'individual'); assert.equal(ok.msgId, 'fixture-msg-id'); assert.equal(f.daemon.__testCallsRead()[0].message.__sentBytes.toString(), '%PDF-A')
  assert.equal(typeof f.daemon.__testCallsRead()[0].message.document.stream.read, 'function')
    fs.writeFileSync(file, '%PDF-B')
    const changed = await f.daemon.__testCommand(command(file, { expected_sha256: approved }))
    assert.equal(changed.cause, 'sha_mismatch'); assert.equal(f.daemon.__testCallsRead().length, 1)
    assert.match(changed.error, /La huella del archivo no coincide/)
    const raceFile = put(f, 'race.pdf', '%PDF-original')
    const raceHash = crypto.createHash('sha256').update(fs.readFileSync(raceFile)).digest('hex')
    globalThis.__waDocumentBeforeSend = (tempPath) => {
      fs.renameSync(tempPath, `${tempPath}.held`)
      fs.writeFileSync(tempPath, '%PDF-replaced')
    }
    f.daemon.__testState()
    const raced = await f.daemon.__testCommand(command(raceFile, { expected_sha256: raceHash }))
    assert.equal(raced.ok, true)
    assert.equal(f.daemon.__testCallsRead()[0].message.__sentBytes.toString(), '%PDF-original')
  } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
  delete globalThis.__waDocumentBeforeSend
})

test('ac003: el daemon no elige el primer chat ambiguo y CLI solo da aviso', async () => {
  const f = await loadDaemonHarness()
  try {
    const file = put(f, 'a.pdf'); f.daemon.__testState()
    fs.writeFileSync(path.join(f.inbox, 'Support East.md'), 'jid: 123456@g.us\n')
    fs.writeFileSync(path.join(f.inbox, 'Support West.md'), 'jid: 654321@g.us\n')
    const result = await f.daemon.__testCommand(command(file, { jid: undefined, to: 'Support' }))
    assert.equal(result.cause, 'ambiguous')
    assert.equal(result.candidates.length, 2)
    assert.doesNotMatch(JSON.stringify(result), /@g\.us|123456|654321/)
    assert.equal(f.daemon.__testCallsRead().length, 0)
    let script = fs.readFileSync(path.join(SCRIPTS, 'send-document.mjs'), 'utf8')
    if (process.env.WA_DOCUMENT_MUTANT === 'standalone-socket') script = script.replace('console.log(', 'makeWASocket();\nconsole.log(')
    assert.doesNotMatch(script, /makeWASocket|useMultiFileAuthState|@whiskeysockets\/baileys|WA_FORCE_STANDALONE/)
    assert.match(script, /Usa la conversación de System 3/)
  } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('ac004: silencio permite, entrada degradada permite, DRIFT contractual bloquea y audit es privado', async () => {
  const f = await loadDaemonHarness()
  try {
    const file = put(f, 'secret-name.pdf'); f.daemon.__testState()
    const ok = await f.daemon.__testCommand(command(file, { caption: 'private caption' }))
    assert.equal(ok.ok, true)
    const errorText = 'Baileys raw failure and 5550100@s.whatsapp.net'
    f.daemon.__testState({ sendError: new Error(errorText) })
    const failed = await f.daemon.__testCommand(command(file, { caption: 'private caption' }))
    assert.equal(failed.cause, 'send_failed'); assert.equal(failed.error, 'No pude enviar el documento por WhatsApp. Puedes intentarlo de nuevo')
    assert.doesNotMatch(JSON.stringify(failed), /Baileys raw failure|5550100/)
    const audit = f.daemon.__testAuditRows().at(-1)
    assert.equal(audit.event, 'document.attempt'); assert.equal(audit.sha256.length, 64); assert.equal(audit.bytes, 8)
    const encoded = JSON.stringify(audit)
    for (const hidden of [file, 'secret-name.pdf', 'private caption', '5550100@s.whatsapp.net']) assert.ok(!encoded.includes(hidden))
    f.daemon.__testState({ drift: true })
    const blocked = await f.daemon.__testCommand(command(file)); assert.equal(blocked.ok, false); assert.equal(f.daemon.__testCallsRead().length, 0)
    f.daemon.__testState({ decryptFailures: true })
    const afterDecryptFailures = await f.daemon.__testCommand(command(file))
    assert.equal(afterDecryptFailures.ok, true)
  } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('ac007: revalida el descriptor contra el realpath posterior a open ante cambio del padre', async () => {
  const f = await loadDaemonHarness()
  try {
    const parent = path.join(f.temp, 'parent')
    const safe = path.join(f.temp, 'safe'); const outside = path.join(f.temp, 'outside')
    fs.mkdirSync(safe); fs.mkdirSync(outside)
    fs.writeFileSync(path.join(safe, 'race.pdf'), '%PDF safe')
    fs.writeFileSync(path.join(outside, 'race.pdf'), '%PDF outside')
    fs.symlinkSync(safe, parent)
    // Point the configured root at the initially authorized directory.
    process.env.WA_DOCUMENT_ALLOWED_DIRS = safe
    globalThis.__waDocumentAfterOpen = () => { fs.unlinkSync(parent); fs.symlinkSync(outside, parent) }
    f.daemon.__testState()
    const denied = await f.daemon.__testCommand(command(path.join(parent, 'race.pdf')))
    assert.equal(denied.cause, 'outside_allowed')
    assert.equal(f.daemon.__testCallsRead().length, 0)
  } finally { delete globalThis.__waDocumentAfterOpen; delete process.env.WA_DOCUMENT_ALLOWED_DIRS; fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('ac008: client, candidatos, persistencia y respuesta IPC no filtran datos sensibles', async () => {
  const f = await loadDaemonHarness()
  try {
    const file = put(f, '5551234567@lid-private.pdf')
    f.daemon.__testState({ appendError: new Error(`${file} caption 5551234567@s.whatsapp.net`) })
    const sent = await f.daemon.__testCommand(command(file, { client: `${file} 5551234567@s.whatsapp.net`, caption: `caption ${file}` }))
    assert.equal(sent.ok, true); assert.equal('jid' in sent, false)
    assert.doesNotMatch(JSON.stringify(sent), /5551234567|@lid|private|caption/)
    const audit = JSON.stringify(f.daemon.__testAuditRows())
    const logs = JSON.stringify(f.daemon.__testLogsRead())
    for (const secret of [file, '5551234567@s.whatsapp.net', 'caption']) {
      assert.ok(!audit.includes(secret)); assert.ok(!logs.includes(secret))
    }
    assert.match(audit, /"client":"unknown"/)
    const badNameA = 'Support 5551234567@s.whatsapp.net.md'
    const badNameB = 'Support \\\\private\\\\customer-name.md'
    fs.writeFileSync(path.join(f.inbox, badNameA), 'jid: 111111@g.us\n')
    fs.writeFileSync(path.join(f.inbox, badNameB), 'jid: 222222@g.us\n')
    const ambiguous = await f.daemon.__testCommand(command(file, { jid: undefined, to: 'Support' }))
    assert.equal(ambiguous.cause, 'ambiguous')
    assert.doesNotMatch(JSON.stringify(ambiguous), /5551234567|111111|222222|@|private/)
  } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('ac009: archivo grande se copia y envía desde temporal con hash incremental', async () => {
  const f = await loadDaemonHarness()
  try {
    const file = put(f, 'large.bin', Buffer.alloc(20 * 1024 * 1024, 0x61))
    const expected = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    f.daemon.__testState()
    const result = await f.daemon.__testCommand(command(file, { expected_sha256: expected }))
    assert.equal(result.ok, true)
    const msg = f.daemon.__testCallsRead()[0].message
    assert.equal(typeof msg.document.stream.read, 'function')
    assert.equal(msg.__sentBytes.length, 20 * 1024 * 1024)
    assert.equal(crypto.createHash('sha256').update(msg.__sentBytes).digest('hex'), expected)
    assert.doesNotMatch(f.source, /readFileSync\(fileResult\.tempPath\)|Buffer\.concat\(chunks, total\)/)
  } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('ac005: MCP expone una sola llamada y el CLI no abre otra sesión', () => {
  const mcp = fs.readFileSync(path.join(SCRIPTS, 'mcp/mcp-server.mjs'), 'utf8')
  assert.match(mcp, /expected_sha256/); assert.match(mcp, /cmd: 'send_document'/)
  assert.match(mcp, /Envié \$\{fileName\} a \$\{displayName\}\./)
  assert.doesNotMatch(mcp, /preview_id/)
  const skill = fs.readFileSync(path.join(ROOT, 'skills/whatsapp-connector/SKILL.md'), 'utf8')
  assert.match(skill, /show filename, size, destination chat, and caption/i)
})

test('ac006: acta de la celda real Mac/teléfono (falla hasta aportar evidencia)', () => {
  const actaPath = new URL('./fixtures/wa-enviar-documentos-xxxq/mac.json', import.meta.url)
  const acta = JSON.parse(fs.readFileSync(actaPath, 'utf8'))
  assert.notEqual(acta.status, 'pending', 'acta de celda Mac pendiente')
  assert.ok(Array.isArray(acta.cases) && acta.cases.length >= 2, 'faltan los casos de la celda')
  const ok = acta.cases.find(c => c.kind === 'match')
  const changed = acta.cases.find(c => c.kind === 'changed')
  assert.ok(ok && ok.ipc?.ok === true && ok.phone?.received === true && ok.sha256Before === ok.sha256Sent, 'caso exitoso incompleto')
  assert.ok(changed && changed.ipc?.ok === false && changed.ipc?.cause === 'sha_mismatch' && changed.phone?.received === false, 'caso alterado incompleto')
  assert.ok(!/\d{7,}|@s\.whatsapp|@lid|@g\.us/.test(JSON.stringify(acta).replace(/\b[0-9a-f]{64}\b/g, '<sha256>')), 'el acta contiene identificadores')
})

// 3.1.4: a first send to a bare phone number goes through onWhatsApp and the
// contact's LID; the server's error detail reaches the audit. Fixture numbers
// only (555…); never a real contact.
const LID_PN = '5550100@s.whatsapp.net'
const LID_JID = '279000000000001@lid'
const lidLookup = (rows, calls) => async (jid) => { calls.push(jid); if (rows instanceof Error) throw rows; return rows }
const lidText = (extra = {}) => { const jid = extra.jid || LID_PN; return { cmd: 'send', to: jid, jid, text: 'hola', client: 'lid-test', ...extra } }
const lidDoc = (f, extra = {}) => ({ cmd: 'send_document', jid: LID_PN, path: put(f, 'lid.pdf', '%PDF-lid'), client: 'lid-test', ...extra })

for (const kind of ['send', 'send_document']) {
  const make = (f, extra) => kind === 'send' ? lidText(extra) : lidDoc(f, extra)

  test(`3.1.4 ${kind}: número con LID se envía al LID y el vault conserva el número`, async () => {
    const f = await loadDaemonHarness()
    try {
      const calls = []
      f.daemon.__testState({ onWhatsApp: lidLookup([{ jid: LID_PN, exists: true, lid: '279000000000001:0@lid' }], calls) })
      assert.equal((await f.daemon.__testCommand(make(f))).ok, true)
      assert.deepEqual(calls, [LID_PN])
      assert.equal(f.daemon.__testCallsRead()[0].jid, LID_JID)
      assert.equal(f.daemon.__testAppendsRead()[0][0], LID_PN)
      assert.equal(f.daemon.__testAuditRows().at(-1).via, 'lid')
      assert.equal((await f.daemon.__testCommand(make(f))).ok, true)
      assert.equal(calls.length, 1, 'el resultado queda en caché')
      assert.equal(f.daemon.__testCallsRead()[1].jid, LID_JID)
    } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
  })

  test(`3.1.4 ${kind}: número sin WhatsApp no se envía y responde not_on_whatsapp`, async () => {
    const f = await loadDaemonHarness()
    try {
      f.daemon.__testState({ onWhatsApp: lidLookup([], []) })
      const r = await f.daemon.__testCommand(make(f))
      assert.equal(r.ok, false)
      assert.equal(r.cause, 'not_on_whatsapp')
      assert.match(r.error, /no tiene WhatsApp/)
      assert.equal(f.daemon.__testCallsRead().length, 0)
      assert.ok(f.daemon.__testAuditRows().some((row) => row.reason === 'not_on_whatsapp' || row.result === 'not_on_whatsapp'))
    } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
  })

  test(`3.1.4 ${kind}: si la consulta falla, envía al número como antes y lo audita`, async () => {
    const f = await loadDaemonHarness()
    try {
      const boom = Object.assign(new Error('bad-request 5551234567'), { data: 400 })
      f.daemon.__testState({ onWhatsApp: lidLookup(boom, []) })
      assert.equal((await f.daemon.__testCommand(make(f))).ok, true)
      assert.equal(f.daemon.__testCallsRead()[0].jid, LID_PN)
      const failed = f.daemon.__testAuditRows().find((row) => row.event === 'send.lookup_failed')
      assert.equal(failed.serverCode, 400)
      assert.doesNotMatch(JSON.stringify(failed), /5551234567/)
    } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
  })

  test(`3.1.4 ${kind}: existe sin LID se envía al número`, async () => {
    const f = await loadDaemonHarness()
    try {
      f.daemon.__testState({ onWhatsApp: lidLookup([{ jid: LID_PN, exists: true }], []) })
      assert.equal((await f.daemon.__testCommand(make(f))).ok, true)
      assert.equal(f.daemon.__testCallsRead()[0].jid, LID_PN)
    } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
  })

  test(`3.1.4 ${kind}: el error del servidor queda en el audit con código y motivo saneado`, async () => {
    const f = await loadDaemonHarness()
    try {
      const err = Object.assign(new Error('item-not-found'), { data: 404, output: { statusCode: 500 } })
      f.daemon.__testState({ onWhatsApp: lidLookup([{ jid: LID_PN, exists: true, lid: LID_JID }], []), sendError: err })
      const r = await f.daemon.__testCommand(make(f))
      assert.equal(r.ok, false)
      const row = f.daemon.__testAuditRows().find((x) => x.event === 'send.failed' || (x.event === 'document.attempt' && x.result === 'failed'))
      assert.equal(row.serverCode, 404)
      assert.equal(row.boomCode, 500)
      assert.equal(row.errMsg, 'item-not-found')
      assert.equal(row.via, 'lid')
      assert.doesNotMatch(JSON.stringify(f.daemon.__testAuditRows()), /5559876543210|hola/)
      assert.doesNotMatch(JSON.stringify(r), /item-not-found|5559876543210/)
    } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
  })

  test(`3.1.4 ${kind}: un mensaje de error libre nunca llega al audit`, async () => {
    const f = await loadDaemonHarness()
    try {
      for (const err of [
        Object.assign(new Error('timeout for Juan Perez 5559876543210'), { data: 500 }),
        Object.assign(new Error('PRIVATE_BODY_FRAGMENT'), { output: { statusCode: 503 } }),
      ]) {
        f.daemon.__testClearAudit()
        f.daemon.__testState({ onWhatsApp: lidLookup([{ jid: LID_PN, exists: true, lid: LID_JID }], []), sendError: err })
        await f.daemon.__testCommand(make(f))
        const audit = JSON.stringify(f.daemon.__testAuditRows())
        assert.doesNotMatch(audit, /Juan|Perez|5559876543210|PRIVATE_BODY_FRAGMENT|errMsg/)
      }
    } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
  })
}

test('3.1.4: grupos y destinos @lid no consultan onWhatsApp', async () => {
  const f = await loadDaemonHarness()
  try {
    const calls = []
    f.daemon.__testState({ onWhatsApp: lidLookup([], calls) })
    assert.equal((await f.daemon.__testCommand(lidText({ jid: LID_JID }))).ok, true)
    assert.equal((await f.daemon.__testCommand(lidText({ jid: '120363000000000001@g.us' }))).ok, true)
    assert.deepEqual(calls, [])
  } finally { fs.rmSync(f.temp, { recursive: true, force: true }) }
})

test('3.1.4: el MCP de texto explica not_on_whatsapp sin pedir reintentar', () => {
  const mcp = fs.readFileSync(path.join(SCRIPTS, 'mcp', 'mcp-server.mjs'), 'utf8')
  assert.match(mcp, /resp\.cause === 'not_on_whatsapp'\s*\n\s*\? 'No envié el mensaje: ese número no tiene WhatsApp/)
})
