import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const daemonSourcePath = path.join(scripts, 'daemon.mjs')
const mcpSourcePath = path.join(scripts, 'mcp', 'mcp-server.mjs')
const waFixPath = path.join(scripts, 'wa-fix.py')
const PUBLIC_SEND_ERROR = 'No pude enviar el mensaje por WhatsApp. Vuelve a intentarlo en un momento; si sigue fallando, System 3 revisará la conexión.'
const PUBLIC_GROUP_ERROR = 'No pude consultar los grupos de WhatsApp. Vuelve a intentarlo en un momento.'
const PUBLIC_DRIFT_TEXT = 'No pude enviar porque detecté fallos en la conexión de WhatsApp. '
  + 'System 3 está revisándola y te avisará cuando puedas volver a intentar'

function replaceOnce(source, from, to, label) {
  assert.ok(source.includes(from), `${label} mutant target changed`)
  return source.replace(from, to)
}

function mutateDaemon(source) {
  const mutant = process.env.WA_SILENCIO_MUTANTE
  if (mutant === 'ac001-silence-as-evidence') {
    source = replaceOnce(source,
      '  const driftEvidence = decrypt1h >= DRIFT_DECRYPT_1H ? `decryptFail1h=${decrypt1h}` : null',
      [
        '  const inboundAge = lastInboundRealAt ? now - new Date(lastInboundRealAt).getTime() : null',
        '  const windowObserved = Boolean(signalSince && (now - new Date(signalSince).getTime()) >= RING_WINDOW_MS)',
        '  const driftEvidence = decrypt1h >= DRIFT_DECRYPT_1H ? `decryptFail1h=${decrypt1h}`',
        '    : (windowObserved && inboundAge !== null && inboundAge >= 18 * 60 * 60 * 1000)',
        '      ? `no real inbound for ${Math.round(inboundAge / 3600000)}h` : null',
      ].join('\n'), 'ac001 silence')
  }
  if (mutant === 'ac002-no-send-failed-audit') {
    source = replaceOnce(source, "      audit('send.failed', {", "      if (false) audit('send.failed', {", 'ac002 missing audit')
  }
  if (mutant === 'ac002-audit-recipient') {
    source = replaceOnce(source,
      "      audit('send.failed', {\n        errorClass,",
      "      audit('send.failed', {\n        to: auditBase.to,\n        errorClass,",
      'ac002 recipient audit')
  }
  if (mutant === 'ac002-send-failures-block') {
    source = replaceOnce(source,
      "      })\n      conn.write(JSON.stringify({\n        ok: false,\n        error: 'No pude enviar el mensaje por WhatsApp. Vuelve a intentarlo en un momento; si sigue fallando, System 3 revisará la conexión.',\n        cause: 'send',\n        errorClass,\n      }) + '\\n')",
      "      })\n      daemonState = DAEMON_STATE.DRIFT_DETECTED\n      conn.write(JSON.stringify({\n        ok: false,\n        error: 'No pude enviar el mensaje por WhatsApp. Vuelve a intentarlo en un momento; si sigue fallando, System 3 revisará la conexión.',\n        cause: 'send',\n        errorClass,\n      }) + '\\n')",
      'ac002 send failures block')
  }
  if (mutant === 'ac002-raw-send-error') {
    source = replaceOnce(source,
      "      conn.write(JSON.stringify({\n        ok: false,\n        error: 'No pude enviar el mensaje por WhatsApp. Vuelve a intentarlo en un momento; si sigue fallando, System 3 revisará la conexión.',\n        cause: 'send',\n        errorClass,\n      }) + '\\n')",
      "      conn.write(JSON.stringify({ ok: false, error: err.message }) + '\\n')",
      'ac002 raw send error')
  }
  if (mutant === 'ac003-recompute-only-on-reconnect') {
    source = replaceOnce(source, "          _recomputeDaemonState('message.inbound')\n", '', 'ac003 inbound recompute')
    source = replaceOnce(source, "    _recomputeDaemonState('send.guard')\n", '', 'ac003 send guard recompute')
    source = replaceOnce(source, "    _recomputeDaemonState('health.pulse')\n", '', 'ac003 health pulse recompute')
  }
  if (mutant === 'ac005-restart-grace-blocks') {
    source = replaceOnce(source, '    if (!decryptFailRing[i].grace) n++', '    n++', 'ac005 restart grace')
  }
  return source
}

function mutateMcp(source) {
  if (process.env.WA_SILENCIO_MUTANTE !== 'ac004-internal-send-error') return source
  return replaceOnce(source,
    "text: 'No pude enviar porque detecté fallos en la conexión de WhatsApp. '\n              + 'System 3 está revisándola y te avisará cuando puedas volver a intentar',",
    'text: `Send failed: ${resp.error}`,',
    'ac004 internal MCP error')
}

async function loadDaemonHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-silencio-r2-'))
  const install = path.join(dir, 'scripts')
  fs.mkdirSync(path.join(install, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(install, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(install, '.media_config.json'), JSON.stringify({ humanSend: false, readBeforeReply: false }), { mode: 0o600 })
  fs.mkdirSync(path.join(install, 'baileys_auth'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true })
  for (const name of ['atomic-auth-state.mjs', 'lib/baileys-compat.mjs', 'lib/auth-version-backup.mjs', 'lib/human-send.mjs']) {
    fs.copyFileSync(path.join(scripts, name), path.join(install, name))
  }

  let source = mutateDaemon(fs.readFileSync(daemonSourcePath, 'utf8'))
  source = source.replace(/const logger = pino\(\{[\s\S]*?\n\}\)/, `const logger = {
    debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  }`)
  assert.doesNotMatch(source, /const logger = pino\(/, 'test logger replacement target changed')
  source += `
let __testSendCount = 0
let __testGroupReadCount = 0
export function __testState({
  connected: isConnected = true, state = 'STARTING', lastInbound = null,
  observedSince = null, startedAgeMs = 0, failures = 0, failureAgeMs = 0,
  graceFailures = 0, reconnects = 0, recompute = true, failedSends = 0,
  failedGroupReads = 0, sendError = null, socketChangedBeforeSend = false,
} = {}) {
  const now = Date.now()
  connected = isConnected
  daemonState = state
  startedAt = new Date(now - startedAgeMs).toISOString()
  lastInboundRealAt = lastInbound
  signalSince = observedSince
  decryptFailRing.splice(0, decryptFailRing.length,
    ...Array.from({ length: failures }, (_, i) => ({
      ts: now - failureAgeMs + i, jid: 'fixture', reason: 'test', grace: i < graceFailures,
    })))
  recentReconnects.splice(0, recentReconnects.length,
    ...Array.from({ length: reconnects }, (_, i) => now - i))
  recentSuccessfulSends.splice(0)
  __testSendCount = 0
  __testGroupReadCount = 0
  sock = { async sendMessage() {
    __testSendCount++
    if (sendError) throw sendError
    if (__testSendCount <= failedSends) {
      const err = new Error('Baileys rejected 12025550123@s.whatsapp.net phone=12025550123 body=PRIVATE_BODY_FRAGMENT')
      err.name = 'BoomFixtureError'
      err.output = { statusCode: 503 }
      throw err
    }
    return {}
  }, async groupFetchAllParticipating() {
    __testGroupReadCount++
    if (__testGroupReadCount <= failedGroupReads) {
      const err = new Error('Baileys rejected 12025550123@s.whatsapp.net phone=12025550123 body=PRIVATE_BODY_FRAGMENT')
      err.name = 'BoomFixtureError'
      throw err
    }
    return {}
  } }
  humanSender.socketChanged?.(sock)
  if (socketChangedBeforeSend) humanSender.socketChanged?.({})
  appendMessage = () => {}
  saveState = () => {}
  saveMessageStore = () => {}
  rememberMessage = () => {}
  if (recompute) _recomputeDaemonState('test.setup')
  return { state: daemonState, health: inboundHealth() }
}
export async function __testCommand(cmd = { cmd: 'send', jid: '10001@s.whatsapp.net', to: 'PRIVATE_CONTACT', text: 'PRIVATE_BODY', client: 'test' }) {
  let response = ''
  await handleIPCCommand(JSON.stringify(cmd), { write(value) { response += value } })
  return JSON.parse(response)
}
export const __testSendCalls = () => __testSendCount
export function __testAuditRows() {
  if (!fs.existsSync(AUDIT_FILE)) return []
  return fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\\n').filter(Boolean).map(line => JSON.parse(line))
}
`
  const daemonPath = path.join(install, 'daemon.mjs')
  fs.writeFileSync(daemonPath, source)
  fs.writeFileSync(path.join(install, 'package.json'), '{"type":"module"}')
  fs.symlinkSync(path.join(scripts, 'node_modules'), path.join(install, 'node_modules'), 'dir')

  const env = {
    WA_DAEMON_IMPORT_ONLY: process.env.WA_DAEMON_IMPORT_ONLY,
    WA_SOCKET_PATH: process.env.WA_SOCKET_PATH,
    WA_LEGACY_SOCKET_PATH: process.env.WA_LEGACY_SOCKET_PATH,
    VAULT_ROOT: process.env.VAULT_ROOT,
    WA_INBOX_PATH: process.env.WA_INBOX_PATH,
    WA_WEB_VERSION: process.env.WA_WEB_VERSION,
    WA_DECRYPT_GRACE_MS: process.env.WA_DECRYPT_GRACE_MS,
  }
  const oldUmask = process.umask()
  process.env.WA_DAEMON_IMPORT_ONLY = '1'
  process.env.WA_SOCKET_PATH = path.join(dir, 'daemon.sock')
  process.env.WA_LEGACY_SOCKET_PATH = path.join(dir, 'legacy.sock')
  process.env.VAULT_ROOT = dir
  process.env.WA_INBOX_PATH = path.join(dir, 'inbox')
  process.env.WA_WEB_VERSION = '2.3000.1'
  process.env.WA_DECRYPT_GRACE_MS = '0'
  try {
    const daemon = await import(`${pathToFileURL(daemonPath).href}?silence-test=${Date.now()}-${Math.random()}`)
    return { daemon, dir, daemonPath }
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw err
  } finally {
    process.umask(oldUmask)
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function buildProcessMessages(source, ctx) {
  const extract = source.slice(source.indexOf('function extractText(msg) {'), source.indexOf('// ── Contact resolution'))
  const start = source.indexOf('  function processMessages(messages, source) {')
  const end = source.indexOf("\n  sock.ev.on('messages.upsert'", start)
  assert.ok(start >= 0 && end > start, 'shared message-processing pipeline target changed')
  const pipeline = source.slice(start, end)
  return new Function('ctx', `with (ctx) { ${extract}\n${pipeline}\nreturn processMessages }`)(ctx)
}

function buildMcpBlock(source, marker, endMarker) {
  const start = source.indexOf(marker)
  const end = source.indexOf(endMarker, start)
  assert.ok(start >= 0 && end > start, `MCP test block missing: ${marker}`)
  const block = source.slice(start, end)
  return new Function('name', 'args', 'resolveContact', 'sendToDaemon',
    `return (async () => { ${block}\n})()`)
}

function pythonWaFixAssertions() {
  const code = String.raw`
import json, runpy, sys
from datetime import datetime, timedelta, timezone
m = runpy.run_path(sys.argv[1])
now = datetime.now(timezone.utc)
def result(hours, *, last=True, window=False, jids=20, signal=True):
    stamp = (now - timedelta(hours=hours)).isoformat()
    hb = {'lastInboundRealAt': stamp if last else None,
          'signalSince': stamp if signal else None, 'daemonStartedAt': stamp,
          'inboundReal24h': 1 if last else 0, 'inboundRealJids24h': jids,
          'signalWindowComplete': window}
    r = m['_check_inbound_freshness'](hb)
    v = m['_verdict']([r])
    return {'status': r.status, 'verdict': v[0], 'escalate': v[1], 'code': v[2]}
quiet = result(20, last=False)
started_quiet = result(20, last=False, signal=False)
young = result(17, last=False)
old_inbound = result(19)
diversity = result(8, window=True, jids=2)
CheckResult = m['CheckResult']
session = m['_verdict']([CheckResult('FAIL', 'session-keys', 'positive decrypt failure')])
print(json.dumps({'quiet': quiet, 'young': young, 'oldInbound': old_inbound,
                  'startedQuiet': started_quiet, 'diversity': diversity, 'session': session}))
`
  const run = spawnSync('python3', ['-c', code, waFixPath], { encoding: 'utf8' })
  assert.equal(run.status, 0, `wa-fix focused assertions failed: ${run.stderr || run.stdout}`)
  return JSON.parse(run.stdout)
}

test('IPC y MCP separan envío sin confirmar de cambio previo al envío', async () => {
  const { daemon, dir } = await loadDaemonHarness()
  try {
    const uncertain = new Error('socket changed after call')
    uncertain.cause = 'send_unconfirmed'
    uncertain.detailCause = 'socket_changed'
    daemon.__testState({ sendError: uncertain })
    const ipcUncertain = await daemon.__testCommand()
    assert.equal(ipcUncertain.cause, 'send_unconfirmed')
    assert.equal(ipcUncertain.detailCause, 'socket_changed')
    assert.match(ipcUncertain.error, /pudo haber salido; revisa el chat antes de volver a intentarlo/)
    assert.doesNotMatch(ipcUncertain.error, /inténtalo de nuevo/i)

    const mcpSend = buildMcpBlock(fs.readFileSync(mcpSourcePath, 'utf8'),
      "  if (name === 'whatsapp_send') {", "\n  if (name === 'whatsapp_daemon_status') {")
    const contact = () => ({ jid: '10001@s.whatsapp.net', kind: 'individual', displayName: 'Fixture' })
    const mcpUncertain = await mcpSend('whatsapp_send', { to: 'Fixture', message: 'hello' }, contact, async () => ipcUncertain)
    assert.match(mcpUncertain.content[0].text, /send_unconfirmed.*detalle: socket_changed.*revisa el chat antes de volver a intentarlo/)
    assert.doesNotMatch(mcpUncertain.content[0].text, /inténtalo de nuevo/i)

    daemon.__testState({ socketChangedBeforeSend: true })
    const ipcSafe = await daemon.__testCommand()
    assert.equal(ipcSafe.cause, 'socket_changed')
    assert.match(ipcSafe.error, /antes de iniciar el envío; es seguro volver a intentarlo/)
    const mcpSafe = await mcpSend('whatsapp_send', { to: 'Fixture', message: 'hello' }, contact, async () => ipcSafe)
    assert.match(mcpSafe.content[0].text, /antes de iniciar el envío; es seguro volver a intentarlo/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('ac001 silencio desde 18h avisa sin bloquear, incluso antes del primer entrante', async () => {
  const { daemon, dir } = await loadDaemonHarness()
  try {
    const now = Date.now()
    for (const hours of [18, 19, 24, 25]) {
      const result = daemon.__testState({
        state: 'STARTING',
        lastInbound: new Date(now - hours * 3600000).toISOString(),
        observedSince: new Date(now - 48 * 3600000).toISOString(),
      })
      assert.equal(result.state, 'CONNECTED', `18h silence state at ${hours}h`)
      assert.equal(result.health.inboundQuiet, true)
      assert.ok(result.health.quietForHours >= hours)
      const status = await daemon.__testCommand({ cmd: 'status' })
      assert.equal(status.inboundQuiet, true)
      assert.equal(status.quietForHours >= hours, true)
      const sent = await daemon.__testCommand()
      assert.equal(sent.ok, true, JSON.stringify(sent))
    }

    for (const hours of [2, 17.9]) {
      const result = daemon.__testState({
        state: 'STARTING', lastInbound: null,
        observedSince: new Date(Date.now() - hours * 3600000).toISOString(),
      })
      assert.equal(result.health.inboundQuiet, false)
      assert.equal(result.health.quietForHours < 18, true)
    }
    const startedAtOnly = daemon.__testState({
      state: 'STARTING', lastInbound: null, observedSince: null, startedAgeMs: 20 * 3600000,
    })
    assert.equal(startedAtOnly.health.inboundQuiet, true)
    assert.ok(startedAtOnly.health.quietForHours >= 20)

    const python = pythonWaFixAssertions()
    assert.deepEqual(python.quiet, { status: 'WARN', verdict: 'DEGRADED', escalate: 'none', code: 0 })
    assert.deepEqual(python.young, { status: 'PASS', verdict: 'HEALTHY', escalate: 'none', code: 0 })
    assert.deepEqual(python.oldInbound, { status: 'WARN', verdict: 'DEGRADED', escalate: 'none', code: 0 })
    assert.deepEqual(python.startedQuiet, python.quiet)
    assert.equal(python.diversity.status, 'WARN')
    assert.equal(python.diversity.escalate, 'none')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('ac002 send.failed audita clase sin datos sensibles y ningún fallo bloquea el cuarto intento', async () => {
  const { daemon, dir } = await loadDaemonHarness()
  try {
    daemon.__testState({ state: 'CONNECTED', failedSends: 3 })
    for (let i = 0; i < 3; i++) {
      const failed = await daemon.__testCommand()
      assert.equal(failed.ok, false)
      assert.equal(failed.error, PUBLIC_SEND_ERROR)
      assert.equal(failed.cause, 'send')
      assert.equal(failed.errorClass, 'BoomFixtureError')
      assert.equal(failed.state, undefined)
      const serialized = JSON.stringify(failed)
      for (const secret of ['12025550123@s.whatsapp.net', '12025550123', 'PRIVATE_BODY_FRAGMENT']) {
        assert.ok(!serialized.includes(secret), `IPC exposed ${secret}: ${serialized}`)
      }
    }
    const status = await daemon.__testCommand({ cmd: 'status' })
    assert.equal(status.state, 'CONNECTED', 'failed sends must not change daemon state')
    const fourth = await daemon.__testCommand()
    assert.equal(fourth.ok, true)
    assert.equal(daemon.__testSendCalls(), 4)

    const failedAudits = daemon.__testAuditRows().filter(row => row.event === 'send.failed')
    assert.equal(failedAudits.length, 3)
    for (const row of failedAudits) {
      assert.equal(row.errorClass, 'BoomFixtureError')
      assert.equal(row.boomCode, 503)
      const serialized = JSON.stringify(row)
      for (const secret of ['12025550123@s.whatsapp.net', '12025550123', 'PRIVATE_BODY_FRAGMENT', 'PRIVATE_CONTACT', '10001']) {
        assert.ok(!serialized.includes(secret), `audit exposed ${secret}: ${serialized}`)
      }
    }
    assert.equal(failedAudits.every(row => row.to === undefined && row.jid === undefined), true)

    daemon.__testState({ state: 'CONNECTED', failedGroupReads: 1 })
    const groupRead = await daemon.__testCommand({ cmd: 'list_groups_live' })
    assert.equal(groupRead.error, PUBLIC_GROUP_ERROR)
    assert.equal(groupRead.cause, 'groups')
    for (const secret of ['12025550123@s.whatsapp.net', '12025550123', 'PRIVATE_BODY_FRAGMENT']) {
      assert.ok(!JSON.stringify(groupRead).includes(secret), `group IPC exposed ${secret}`)
    }

    const mcpSource = fs.readFileSync(mcpSourcePath, 'utf8')
    const sendTool = buildMcpBlock(mutateMcp(mcpSource),
      "  if (name === 'whatsapp_send') {", "\n  if (name === 'whatsapp_daemon_status') {")
    const send = await sendTool('whatsapp_send', { to: 'Exact Contact', message: 'hello' },
      () => ({ jid: '10001@s.whatsapp.net', kind: 'individual', displayName: 'Exact Contact' }),
      async () => ({ ok: false, cause: 'send', error: 'Baileys rejected 12025550123@s.whatsapp.net phone=12025550123 body=PRIVATE_BODY_FRAGMENT' }))
    assert.deepEqual(send, { content: [{ type: 'text', text: PUBLIC_SEND_ERROR }], isError: true })
    for (const secret of ['12025550123@s.whatsapp.net', '12025550123', 'PRIVATE_BODY_FRAGMENT']) {
      assert.ok(!JSON.stringify(send).includes(secret), `MCP exposed ${secret}`)
    }
    const legacySend = await sendTool('whatsapp_send', { to: 'Exact Contact', message: 'hello' },
      () => ({ jid: '10001@s.whatsapp.net', kind: 'individual', displayName: 'Exact Contact' }),
      async () => ({ ok: false, error: 'legacy error' }))
    assert.equal(legacySend.content[0].text, 'Send failed: legacy error')

    const groupsTool = buildMcpBlock(mcpSource,
      "  if (name === 'whatsapp_list_groups') {", "\n  if (name === 'whatsapp_read_recent') {")
    const groups = await groupsTool('whatsapp_list_groups', { source: 'live' }, null,
      async () => ({ ok: false, cause: 'groups', error: 'Baileys rejected 12025550123@s.whatsapp.net phone=12025550123 body=PRIVATE_BODY_FRAGMENT' }))
    assert.deepEqual(groups, { content: [{ type: 'text', text: PUBLIC_GROUP_ERROR }], isError: true })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('ac003 entrante real recalcula en upsert e historial; pulso y guard liberan evidencia vencida', async () => {
  const { daemon, dir, daemonPath } = await loadDaemonHarness()
  try {
    const source = fs.readFileSync(daemonPath, 'utf8')
    const calls = []
    const failures = Array.from({ length: 30 }, () => ({ ts: Date.now() - 61 * 60 * 1000, grace: false }))
    const ctx = {
      seen: new Set(), inboundRing: [], decryptFailRing: failures,
      ownJidBare: 'me', SENDER_NAME: 'Me', connected: true, daemonState: 'DRIFT_DETECTED',
      rememberMessage() {},
      humanSender: { add() {} },
      isJidStatusBroadcast: () => false, isJidNewsletter: () => false,
      isJidGroup: () => false, getSenderName: () => 'Peer', jidBare: jid => jid.split('@')[0],
      isProcessed(jid, id) { return this.seen.has(`${jid}:${id}`) },
      markProcessed(jid, id) { this.seen.add(`${jid}:${id}`) },
      pushDecryptFail() { this.decryptFailRing.push({ ts: Date.now(), grace: false }) },
      appendMessage() {}, logger: { info() {}, error() {} },
      _recomputeDaemonState(reason) {
        calls.push(reason)
        this.daemonState = 'CONNECTED'
      },
    }
    const processMessages = buildProcessMessages(source, ctx)
    const realMessage = id => ({ key: { remoteJid: 'peer@s.whatsapp.net', id }, message: { conversation: 'hello' } })
    assert.equal(processMessages([realMessage('upsert-1')], 'upsert:notify'), 1)
    assert.equal(ctx.daemonState, 'CONNECTED')
    assert.deepEqual(calls, ['message.inbound'])
    calls.length = 0

    ctx.daemonState = 'DRIFT_DETECTED'
    assert.equal(processMessages([realMessage('history-1')], 'history:2'), 1)
    assert.deepEqual(calls, ['message.inbound'])

    calls.length = 0
    ctx.daemonState = 'DRIFT_DETECTED'
    assert.equal(processMessages([{ key: { remoteJid: 'peer@s.whatsapp.net', id: 'echo', fromMe: true },
      message: { conversation: 'own echo' } }], 'echo'), 1)
    assert.deepEqual(calls, [], 'own echo must not recalculate as real inbound')
    assert.equal(processMessages([realMessage('history-1')], 'duplicate'), 0)
    assert.deepEqual(calls, [], 'duplicate must not recalculate')
    assert.equal(processMessages([{ key: { remoteJid: 'peer@s.whatsapp.net', id: 'stub' }, messageStubType: 2 }], 'stub'), 0)
    assert.deepEqual(calls, [], 'ciphertext stub must not recalculate as real inbound')

    ctx.daemonState = 'DRIFT_DETECTED'
    ctx.decryptFailRing = Array.from({ length: 30 }, () => ({ ts: Date.now(), grace: false }))
    assert.equal(processMessages([realMessage('positive-still-active')], 'upsert:notify'), 1)
    assert.equal(ctx.daemonState, 'CONNECTED', '30 inbound decrypt failures retain the sendable state')

    const handlers = source.slice(source.indexOf("  sock.ev.on('messages.upsert'"), source.indexOf("  sock.ev.on('connection.update'"))
    assert.match(handlers, /sock\.ev\.on\('messages\.upsert',[\s\S]*?processMessages\(messages, `upsert:/)
    assert.match(handlers, /sock\.ev\.on\('messaging-history\.set',[\s\S]*?processMessages\(messages, `history:/)
    assert.match(source, /pruneRings\(\)\n    _recomputeDaemonState\('health\.pulse'\)/)
    assert.match(source, /if \(cmd\.cmd === 'status'\) \{[\s\S]*?\.\.\.inboundHealth\(\)/)

    daemon.__testState({ state: 'DRIFT_DETECTED', failures: 30, failureAgeMs: 61 * 60 * 1000, recompute: false })
    const recovered = await daemon.__testCommand()
    assert.equal(recovered.ok, true, 'send guard must recalculate after evidence expires')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('ac004 los fallos entrantes dejan enviar y MCP muestra recepción degradada; silencio no ordena reparar', async () => {
  const { daemon, dir } = await loadDaemonHarness()
  try {
    daemon.__testState({ state: 'DRIFT_DETECTED', failures: 30 })
    const allowed = await daemon.__testCommand()
    assert.equal(allowed.ok, true, 'inbound decrypt failures must not reject sends')

    const mcpSource = mutateMcp(fs.readFileSync(mcpSourcePath, 'utf8'))
    const sendTool = buildMcpBlock(mcpSource,
      "  if (name === 'whatsapp_send') {", "\n  if (name === 'whatsapp_daemon_status') {")
    const send = await sendTool('whatsapp_send', { to: 'Exact Contact', message: 'hello' },
      () => ({ jid: '10001@s.whatsapp.net', kind: 'individual', displayName: 'Exact Contact' }),
      async () => ({ ok: true }))
    assert.equal(send.isError, undefined, 'MCP keeps sending available during reception degradation')
    const success = await sendTool('whatsapp_send', { to: 'Exact Contact', message: 'hello' },
      () => ({ jid: '10001@s.whatsapp.net', kind: 'individual', displayName: 'Exact Contact' }),
      async () => ({ ok: true }))
    assert.match(success.content[0].text, /^Message sent to contact Exact Contact/)

    const statusEnd = "\n\n  return { content: [{ type: 'text', text: `Unknown tool:"
    const statusTool = buildMcpBlock(mcpSource, "  if (name === 'whatsapp_daemon_status') {", statusEnd)
    const status = async quietForHours => statusTool('whatsapp_daemon_status', {}, null, async () => ({
      ok: true, connected: true, state: 'CONNECTED', uptime: 100, lastInboundRealAt: null,
      quietForHours, inboundQuiet: quietForHours >= 18, inboundReal24h: 0, inboundRealJids24h: 0,
      decryptFail1h: 0, decryptFail24h: 0, reconnectsInWindow: 0, successfulSendsInWindow: 0,
      indexSize: 0, contactCount: 0,
    }))
    const quiet = await status(20)
    assert.equal(quiet.isError, false)
    assert.match(quiet.content[0].text, /VERDICT: QUIET — no real inbound yet/)
    assert.doesNotMatch(quiet.content[0].text, /Run: python3 wa-fix\.py/)
    const young = await status(17)
    assert.equal(young.isError, false)
    assert.match(young.content[0].text, /VERDICT: CONNECTED — no real inbound yet/)
    assert.doesNotMatch(young.content[0].text, /VERDICT: QUIET|DEAF|UNKNOWN/)

    const degradedTool = buildMcpBlock(mcpSource, "  if (name === 'whatsapp_daemon_status') {", statusEnd)
    const degraded = await degradedTool('whatsapp_daemon_status', {}, null, async () => ({
      ok: true, connected: true, state: 'CONNECTED', decryptReceptionDegraded: true,
      uptime: 100, quietForHours: 1, inboundQuiet: false, inboundReal24h: 2,
      inboundRealJids24h: 2, decryptFail1h: 12, decryptFail24h: 12,
      reconnectsInWindow: 0, successfulSendsInWindow: 0, indexSize: 0, contactCount: 0,
    }))
    assert.match(degraded.content[0].text, /RECEPCIÓN DEGRADADA/)
    assert.match(degraded.content[0].text, /Puedes seguir enviando/)

    const template = fs.readFileSync(path.join(scripts, '..', 'templates', 'SKILL.md.template'), 'utf8')
    const skill = fs.readFileSync(path.join(scripts, '..', 'skills', 'whatsapp-connector', 'SKILL.md'), 'utf8')
    for (const recovery of [template, skill]) {
      assert.match(recovery, /`QUIET` \/ `WARN` is a notice only|`QUIET` \/ `WARN` es un aviso|notice only/)
      assert.match(recovery, /do not run `fix` or `repair` for silence alone|no ejecutar `fix` ni `repair` solo por silencio|do not run `fix` or `repair` for silence alone/)
      assert.match(recovery, /positive failure cause|causa positiva/)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('ac005 decrypt threshold remains visible without blocking; reconnection and IPC contract remain intact', async () => {
  const { daemon, dir } = await loadDaemonHarness()
  try {
    assert.equal(daemon.__testState({ state: 'STARTING', failures: 29 }).state, 'CONNECTED')
    assert.equal(daemon.__testState({ state: 'STARTING', failures: 30, graceFailures: 30 }).state, 'CONNECTED')
    assert.equal(daemon.__testState({ state: 'STARTING', failures: 30 }).state, 'CONNECTED')
    assert.equal(daemon.__testState({ state: 'STARTING', reconnects: 4 }).state, 'UNSTABLE')

    daemon.__testState({ connected: false, state: 'CONNECTED' })
    const disconnected = await daemon.__testCommand({ cmd: 'status' })
    assert.equal(disconnected.ok, true)
    assert.equal(disconnected.connected, false)
    assert.equal(disconnected.state, 'RECONNECTING')
    const send = await daemon.__testCommand()
    assert.equal(send.ok, false)
    assert.equal(send.error, 'WhatsApp not connected')

    const python = pythonWaFixAssertions()
    assert.equal(python.session[0], 'BROKEN')
    assert.equal(python.session[1], 'repair')
    assert.equal(python.session[2], 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// AC-006 record from the Mac cell (4-dic-2026, test account, numbers redacted).
// The verdict is recomputed from these raw events; nothing here is mocked.
const AC006_ACTA = {
  "cell": "S3-1054 AC-006, Mac, connector 3.1.3 ce6a508, test account (numbers redacted)",
  "silenceMethod": "daemon stopped; persisted lastInboundRealAt set 19 h back; daemon restarted on the real socket",
  "events": [
    {
      "t": "2026-12-04T11:13:53-05:00",
      "label": "base-tras-vincular",
      "state": "CONNECTED",
      "connected": true,
      "quietForHours": 0.01,
      "inboundQuiet": false,
      "inboundReal1h": 0
    },
    {
      "t": "2026-12-04T11:16:14-05:00",
      "label": "tras-2-entrantes",
      "state": "CONNECTED",
      "connected": true,
      "quietForHours": 0.004,
      "inboundQuiet": false,
      "inboundReal1h": 2
    },
    {
      "t": "2026-12-04T11:16:20-05:00",
      "label": "envio-normal",
      "state": "CONNECTED",
      "connected": true,
      "quietForHours": 0.006,
      "inboundQuiet": false,
      "inboundReal1h": 2,
      "send": {
        "ok": true
      }
    },
    {
      "t": "2026-12-04T11:17:27-05:00",
      "label": "silencio-19h-tras-reinicio",
      "state": "CONNECTED",
      "connected": true,
      "quietForHours": 19.015,
      "inboundQuiet": true,
      "inboundReal1h": 2
    },
    {
      "t": "2026-12-04T11:17:33-05:00",
      "label": "envio-con-silencio-19h",
      "state": "CONNECTED",
      "connected": true,
      "quietForHours": 19.017,
      "inboundQuiet": true,
      "inboundReal1h": 2,
      "send": {
        "ok": true
      }
    },
    {
      "t": "2026-12-04T11:31:33-05:00",
      "label": "tras-entrante-post-silencio",
      "state": "CONNECTED",
      "connected": true,
      "quietForHours": 0.004,
      "inboundQuiet": false,
      "inboundReal1h": 4
    },
    {
      "t": "2026-12-04T11:31:55-05:00",
      "label": "tras-reconexion",
      "state": "CONNECTED",
      "connected": true,
      "quietForHours": 0.01,
      "inboundQuiet": false,
      "inboundReal1h": 4
    },
    {
      "t": "2026-12-04T11:31:55-05:00",
      "label": "envio-tras-reconexion",
      "state": "CONNECTED",
      "connected": true,
      "quietForHours": 0.01,
      "inboundQuiet": false,
      "inboundReal1h": 4,
      "send": {
        "ok": true
      }
    }
  ],
  "mcp": {
    "status": {
      "isError": false,
      "verdictLine": "VERDICT: RECEIVING"
    },
    "send": {
      "isError": false
    }
  }
}

export function ac006Verdict(acta) {
  const ev = acta.events
  const problems = []
  let prev = 0
  for (const e of ev) {
    const ts = Date.parse(e.t)
    if (!Number.isFinite(ts)) problems.push(`missing time: ${e.label}`)
    if (ts < prev) problems.push(`time goes back: ${e.label}`)
    prev = ts
    for (const v of Object.values(e).concat(Object.values(e.send || {}))) {
      if (typeof v === 'string' && /\d{7,}/.test(v)) problems.push(`phone-like data in ${e.label}`)
    }
  }
  const quiet = ev.find(e => e.quietForHours >= 18)
  if (!quiet) problems.push('no event after 18 h of silence')
  else {
    if (!quiet.inboundQuiet) problems.push('silence not reported')
    if (quiet.state === 'DRIFT_DETECTED') problems.push('silence blocked sends')
    const sendQuiet = ev.find(e => e.send && Date.parse(e.t) >= Date.parse(quiet.t) && e.quietForHours >= 18)
    if (!sendQuiet || sendQuiet.send.ok !== true) problems.push('no accepted send during silence')
    const after = ev.find(e => Date.parse(e.t) > Date.parse(quiet.t) && e.inboundReal1h > 0 && e.quietForHours < 1)
    if (!after || after.inboundQuiet) problems.push('inbound did not clear the silence notice')
  }
  const rec = ev.findIndex(e => /reconexion/.test(e.label))
  const sendAfterRec = rec >= 0 && ev.slice(rec).find(e => e.send)
  if (!sendAfterRec || sendAfterRec.send.ok !== true) problems.push('no accepted send after reconnect')
  if (!ev.some(e => e.send?.ok === true && e.quietForHours < 18)) problems.push('no normal accepted send')
  if (acta.mcp.status.isError || acta.mcp.send.isError) problems.push('MCP reported an error')
  return problems
}

test('ac006 Mac cell record: silence visible, sends accepted before/after 18 h, inbound and reconnect', () => {
  assert.deepEqual(ac006Verdict(AC006_ACTA), [])
  // Mutant: the record claims success but the send during silence was rejected.
  const rejected = structuredClone(AC006_ACTA)
  rejected.events.find(e => e.send && e.quietForHours >= 18).send = { ok: false, cause: 'decrypt' }
  assert.ok(ac006Verdict(rejected).includes('no accepted send during silence'))
  // Mutant: phone-like data leaks into the record.
  const leaky = structuredClone(AC006_ACTA)
  leaky.events[0].label = 'contact 3001234567'
  assert.ok(ac006Verdict(leaky).some(p => p.startsWith('phone-like data')))
})

function watchdogAc007Fixture({ decryptFail1h = 0, kickstarts24h = 0, testAlert = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-watchdog-ac007-'))
  const scriptsDir = path.join(root, 'scripts')
  const home = path.join(root, 'home')
  const launchAgents = path.join(home, 'Library', 'LaunchAgents')
  const fakeBin = path.join(root, 'bin')
  const watchdogPath = path.join(scriptsDir, 'wa-watchdog.sh')
  const alertCapture = path.join(root, 'alert.txt')
  fs.mkdirSync(path.join(scriptsDir, 'logs'), { recursive: true })
  fs.mkdirSync(launchAgents, { recursive: true })
  fs.mkdirSync(fakeBin, { recursive: true })

  let source = fs.readFileSync(path.join(scripts, 'wa-watchdog.sh'), 'utf8')
  if (process.env.WA_WATCHDOG_MUTANTE === 'ac007-silence-alerts') {
    const before = source
    source = source.replace('&& add_notice "sin-entrantes"', '&& add_fail "sin-entrantes"')
    assert.notEqual(source, before, 'ac007 silence mutant target changed')
  }
  if (process.env.WA_WATCHDOG_MUTANTE === 'ac001-no-restart-alert') {
    source = replaceOnce(source,
      'FAIL_KEYS="${FAIL_KEYS}reinicios-altos,"',
      ':',
      'ac001 restart alert')
  }
  fs.writeFileSync(watchdogPath, source, { mode: 0o700 })

  const stub = (name, body) => fs.writeFileSync(path.join(fakeBin, name), body, { mode: 0o700 })
  stub('launchctl', `#!/bin/sh
if [ "$1" = list ]; then
  printf '{\\n\\t"Label" = "%s";\\n\\t"PID" = %s;\\n};\\n' "$2" "$STUB_PID"
fi
exit 0
`)
  stub('ps', '#!/bin/sh\nprintf "node daemon.mjs\\n"\n')
  stub('pgrep', '#!/bin/sh\nexit 1\n')
  stub('stat', `#!/bin/bash
if [ "$1" = -f ] && [ "$2" = %m ]; then
  exec python3 -c 'import os,sys; print(int(os.stat(sys.argv[1]).st_mtime))' "$3"
fi
exit 1
`)
  stub('lsof', '#!/bin/sh\nprintf "n%s\\n" "$STUB_SCRIPT_DIR"\n')
  stub('osascript', '#!/bin/sh\nexit 0\n')
  stub('capture-alert', '#!/bin/sh\nprintf "%s\\n" "$1" >> "$ALERT_CAPTURE"\ncat >> "$ALERT_CAPTURE"\nprintf "\\n" >> "$ALERT_CAPTURE"\n')

  const plist = (label, args, workingDirectory = '') => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(a => `<string>${a}</string>`).join('')}</array>
${workingDirectory ? `<key>WorkingDirectory</key><string>${workingDirectory}</string>` : ''}
</dict></plist>
`
  fs.writeFileSync(path.join(launchAgents, 'com.whatsapp-connector.daemon.plist'), plist(
    'com.whatsapp-connector.daemon', ['/bin/bash', path.join(scriptsDir, 'daemon.mjs')], scriptsDir))
  const watchdogPlist = path.join(launchAgents, 'com.whatsapp-connector.watchdog.plist')
  fs.writeFileSync(watchdogPlist, plist(
    'com.whatsapp-connector.watchdog', ['/bin/bash', watchdogPath]))

  const lastInboundRealAt = new Date(Date.now() - 19 * 60 * 60 * 1000).toISOString()
  fs.writeFileSync(path.join(scriptsDir, '.daemon_heartbeat'), JSON.stringify({
    connected: true,
    lastInboundRealAt,
    inboundRealJids24h: 2,
    decryptFail1h,
    signalWindowComplete: true,
  }))
  if (kickstarts24h > 0) {
    const now = Math.floor(Date.now() / 1000)
    fs.writeFileSync(path.join(scriptsDir, '.wa-health.jsonl'), Array.from({ length: kickstarts24h }, (_, i) => JSON.stringify({
      epoch: now - i * 60,
      kickstarted: true,
      verdict: 'HEALTHY',
    })).join('\n') + '\n')
  }
  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    HOME: home,
    ALERT_CAPTURE: alertCapture,
    STUB_PID: '424242',
    STUB_SCRIPT_DIR: scriptsDir,
    WA_LSOF_BIN: path.join(fakeBin, 'lsof'),
    WA_WATCHDOG_PLIST: watchdogPlist,
    WA_ALERT_COMMAND: path.join(fakeBin, 'capture-alert'),
    ALERT_EMAIL: '',
    WA_MAIL_SENDER: '',
    WA_DECRYPT_FAIL_1H: '30',
    WA_KICKSTART_BUDGET: '6',
    WA_ALERT_COOLDOWN: '21600',
    WA_FORCE_VERDICT: '',
  }
  return {
    root, scriptsDir, watchdogPath, alertCapture, env,
    run() {
      return spawnSync('/bin/bash', [watchdogPath, ...(testAlert ? ['--test-alert'] : [])], {
        cwd: scriptsDir, env, encoding: 'utf8', timeout: 30000,
      })
    },
    health() {
      return JSON.parse(fs.readFileSync(path.join(scriptsDir, '.wa-health.jsonl'), 'utf8').trim().split('\n').at(-1))
    },
    output() {
      const log = path.join(scriptsDir, 'logs', 'watchdog.log')
      return `${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''}\n${fs.existsSync(alertCapture) ? fs.readFileSync(alertCapture, 'utf8') : ''}`
    },
  }
}

test('ac001 watchdog: el silencio y pocos contactos solo avisan; descifrado y --test-alert sí alertan', () => {
  const quiet = watchdogAc007Fixture()
  try {
    const run = quiet.run()
    assert.equal(run.status, 0, run.stderr || run.stdout)
    assert.equal(fs.existsSync(quiet.alertCapture), false, 'silence must not call the alert channel')
    const health = quiet.health()
    assert.equal(health.verdict, 'QUIET')
    assert.equal(health.decryptFail1h, 0)
    assert.equal(health.failKeys, null)
    assert.match(health.noticeKeys, /sin-entrantes/)
    assert.match(health.noticeKeys, /pocos-contactos/)
    assert.match(quiet.output(), /quiet notice keys=.*sin-entrantes.*pocos-contactos/)
    assert.doesNotMatch(`${run.stdout}\n${quiet.output()}`, /repair/i)
  } finally { fs.rmSync(quiet.root, { recursive: true, force: true }) }

  const decrypt = watchdogAc007Fixture({ decryptFail1h: 30 })
  try {
    const run = decrypt.run()
    assert.equal(run.status, 0, run.stderr || run.stdout)
    assert.ok(fs.existsSync(decrypt.alertCapture), 'decrypt evidence must call the alert channel')
    const body = fs.readFileSync(decrypt.alertCapture, 'utf8')
    assert.match(body, /DECRYPTION FAILURES — 30 in the last hour/)
    assert.match(body, /descifrado-alto/)
    assert.doesNotMatch(body, /sin-entrantes|pocos-contactos|no real incoming|silence/i)
  } finally { fs.rmSync(decrypt.root, { recursive: true, force: true }) }

  const restarts = watchdogAc007Fixture({ kickstarts24h: 7 })
  try {
    const run = restarts.run()
    assert.equal(run.status, 0, run.stderr || run.stdout)
    assert.ok(fs.existsSync(restarts.alertCapture), 'restart budget breach must alert')
    const health = restarts.health()
    assert.equal(health.verdict, 'THRASHING')
    assert.match(health.failKeys, /reinicios-altos/)
    assert.equal(health.kickstarts24h, 7)
    assert.match(fs.readFileSync(restarts.alertCapture, 'utf8'), /7 daemon restarts in 24h/)
  } finally { fs.rmSync(restarts.root, { recursive: true, force: true }) }

  const forced = watchdogAc007Fixture({ testAlert: true })
  try {
    const run = forced.run()
    assert.equal(run.status, 0, run.stderr || run.stdout)
    const body = fs.readFileSync(forced.alertCapture, 'utf8')
    assert.match(body, /TEST ALERT — forced-test/)
    assert.match(body, /forced test of the configured WhatsApp alert channel/)
    assert.equal(forced.health().failKeys, 'forced-test')
  } finally { fs.rmSync(forced.root, { recursive: true, force: true }) }
})
