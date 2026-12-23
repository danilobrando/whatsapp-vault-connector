// The crash loop of 22-dic-2026: an undecryptable message, no session under our
// own phone number, and WhatsApp answering `bad-request`. Runs the daemon's own
// block against the retry code of the installed Baileys, with no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DAEMON = fs.readFileSync(path.join(SCRIPTS, 'daemon.mjs'), 'utf8')
const RECV = path.join(SCRIPTS, 'node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js')

async function load() {
  const a = DAEMON.indexOf('// >>> retry-crash-guard'), b = DAEMON.indexOf('// <<< retry-crash-guard')
  assert.ok(a >= 0 && b > a, 'retry-crash-guard block missing')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-retry-'))
  const mod = path.join(dir, 'm.mjs')
  fs.writeFileSync(mod, `${DAEMON.slice(a, b)}\nexport { createPlaceholderResendCache, isBaileysRequestRejection }\n`)
  try { return await import(pathToFileURL(mod).href) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
const { createPlaceholderResendCache, isBaileysRequestRejection } = await load()

function plainCache() {
  const m = new Map()
  return { get: (k) => m.get(k), set: (k, v) => m.set(k, v), del: (k) => m.delete(k), flushAll: () => m.clear() }
}

// Baileys' own sendRetryRequest + requestPlaceholderResend, with doubles around.
function retryFlow(placeholderResendCache) {
  const src = fs.readFileSync(RECV, 'utf8')
  const cut = (from, to) => { const i = src.indexOf(from), j = src.indexOf(to, i); assert.ok(i > 0 && j > i, from); return src.slice(i, j) }
  const code = cut('const sendRetryRequest = async', 'const handleEncryptNotification') + cut('const requestPlaceholderResend = async', 'const handleCall')
  const sent = [], asked = []
  const badRequest = Object.assign(new Error('bad-request'), { isBoom: true, data: 400 })
  const deps = {
    placeholderResendCache, maxMsgRetryCount: 5, msgRetryCache: plainCache(),
    authState: { creds: { me: { id: '1:63@s.whatsapp.net' }, registrationId: 1, signedIdentityKey: {} }, keys: { transaction: (f) => f() } },
    decodeMessageNode: (n) => ({ fullMessage: { key: { id: n.attrs.id, participant: 'p' } } }),
    encodeSignedDeviceIdentity: () => 'x', encodeBigEndian: () => 'x', logger: { debug() {}, info() {} },
    sendNode: async (n) => { sent.push(n) }, delay: async () => {}, setTimeout: () => {},
    proto: { Message: { PeerDataOperationRequestType: {} } },
    sendPeerDataOperationMessage: async () => { asked.push(1); throw badRequest },
  }
  const run = new Function(...Object.keys(deps), `${code}; return sendRetryRequest`)(...Object.values(deps))
  return { run: () => run({ attrs: { id: 'M1', from: 'g@g.us', t: '1' } }), sent, asked }
}
const skip = fs.existsSync(RECV) ? false : 'Baileys is not installed here'

test('the failure: with Baileys own cache, bad-request means no retry receipt', { skip }, async () => {
  const f = retryFlow(plainCache())
  await assert.rejects(f.run(), /bad-request/)
  assert.equal(f.sent.length, 0)
})

test('no session under our number: the retry receipt reaches the sender', { skip }, async () => {
  const f = retryFlow(createPlaceholderResendCache({ canAskPhone: () => false }))
  await f.run()
  assert.equal(f.asked.length, 0)
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].attrs.type, 'retry')
})

test('with a session under our number the phone is still asked', { skip }, async () => {
  const f = retryFlow(createPlaceholderResendCache({ canAskPhone: () => true }))
  await assert.rejects(f.run(), /bad-request/)
  assert.equal(f.asked.length, 1)
})

test('the cache keeps the contract Baileys relies on', () => {
  const c = createPlaceholderResendCache({ canAskPhone: () => true })
  assert.equal(c.get('a'), undefined); c.set('a', true); assert.equal(c.get('a'), true)
  c.del('a'); assert.equal(c.get('a'), undefined)
  c.set('b', true); c.flushAll(); assert.equal(c.get('b'), undefined)
})

test('only Baileys request errors are survivable', () => {
  const boom = Object.assign(new Error('bad-request'), { isBoom: true })
  boom.stack = 'Error: bad-request\n at file:///x/node_modules/@whiskeysockets/baileys/lib/WABinary/generic-utils.js:46'
  assert.equal(isBaileysRequestRejection(boom), true)
  assert.equal(isBaileysRequestRejection(new TypeError('ours')), false)
  assert.equal(isBaileysRequestRejection(Object.assign(new Error('x'), { isBoom: true, stack: 'at daemon.mjs' })), false)
  assert.equal(isBaileysRequestRejection(undefined), false)
  for (const code of [1000, 1001, 4000, 4999]) assert.equal(isBaileysRequestRejection(code), true)
  for (const code of [999, 5000, '1000']) assert.equal(isBaileysRequestRejection(code), false)
})

test('the daemon wires both pieces', () => {
  const socket = DAEMON.slice(DAEMON.indexOf('sock = makeWASocket({'))
  assert.match(socket.slice(0, 3000), /placeholderResendCache: createPlaceholderResendCache\(/)
  assert.match(DAEMON, /process\.on\('unhandledRejection'/)
  assert.match(DAEMON, /if \(!connected && sock\)[\s\S]{0,160}sock\.end\(undefined\)/)
  assert.match(DAEMON, /120_000\)[\s\S]{0,60}openDeadline\.unref\?\.\(\)/)
  assert.match(DAEMON, /beginProcessRun\(\)\n  writeInitialHeartbeat\(\)/)
  assert.match(DAEMON, /if \(loggedOutDormant \|\| servicePaused\) return/)
  assert.match(DAEMON, /unavailableSkipped24h/)
  assert.match(DAEMON, /if \(!connected\) disconnectedSince \|\|=/)
  assert.match(DAEMON, /Connect after pause failed[\s\S]{0,180}scheduleReconnect\(reconnectDelay, 'retry-after-pause'\)/)
  assert.match(DAEMON, /Connect after re-pair failed[\s\S]{0,180}scheduleReconnect\(reconnectDelay, 'retry-after-repair'\)/)
  assert.match(DAEMON, /if \(oldSock === sock && openDeadline\)[\s\S]{0,60}clearTimeout\(openDeadline\)/)
  assert.match(DAEMON, /if \(sock\)[\s\S]{0,140}connected = false[\s\S]{0,180}retireSocket\(sock, offlineGuard\)/)
})

test('sync and the Windows adapter carry the exact daemon guard and sync uses both cache and rejection handler', () => {
  const sync = fs.readFileSync(path.join(SCRIPTS, 'sync.mjs'), 'utf8')
  const adapter = fs.readFileSync(path.join(SCRIPTS, 'win/lib/adapter.mjs'), 'utf8')
  const block = source => {
    const a = source.indexOf('// >>> retry-crash-guard')
    const b = source.indexOf('// <<< retry-crash-guard', a)
    assert.ok(a >= 0 && b > a)
    return source.slice(a, b)
  }
  assert.equal(block(sync), block(DAEMON))
  assert.equal(block(adapter), block(DAEMON))
  assert.match(sync.slice(sync.indexOf('const sock = makeWASocket({')).slice(0, 1500), /placeholderResendCache: createPlaceholderResendCache\(/)
  assert.match(sync, /process\.on\('unhandledRejection'/)
  assert.match(sync, /try \{ protectSensitiveFiles\(\) \} finally \{ process\.exit\(1\) \}/)
})
