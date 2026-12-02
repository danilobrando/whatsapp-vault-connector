// The REAL Baileys socket (installed in scripts/node_modules), with its wire
// replaced by a recorder: no network, no account. Offline nodes are injected the
// way the server sends them, without the closing `offline` marker.
import test from 'node:test'
import assert from 'node:assert/strict'
import { protectOfflineBuffer } from './lib/offline-buffer-block.mjs'

let B = null
try { B = await import('@whiskeysockets/baileys') } catch {}
const skip = B ? false : 'scripts/node_modules not installed'
const quiet = { level: 'silent', child() { return quiet }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} }
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms))

// Baileys captures ws.send when it builds the socket, so the recorder goes on the
// class: one throwaway socket gives us its prototype.
let wire = null
function stubWire() {
  if (wire) return
  const probe = B.default({
    version: [2, 3000, 1], waWebSocketUrl: 'ws://127.0.0.1:9', logger: quiet,
    auth: { creds: B.initAuthCreds(), keys: { get: async () => ({}), set: async () => {} } },
  })
  probe.ws.on('error', () => {})
  const proto = Object.getPrototypeOf(probe.ws)
  wire = { frames: [] }
  Object.defineProperty(proto, 'isOpen', { get: () => true, configurable: true })
  proto.connect = function () {}
  proto.close = function () {}
  proto.send = function (data, cb) { wire.frames.push(Buffer.from(data)); cb?.(); return true }
  probe.end(undefined)
}

async function realSocket() {
  stubWire()
  wire.frames = []
  const creds = B.initAuthCreds()
  creds.me = { id: 'self:1@s.whatsapp.net', name: 'fixture' }
  const sock = B.default({
    version: [2, 3000, 1],
    waWebSocketUrl: 'ws://127.0.0.1:9',
    auth: { creds, keys: { get: async () => ({}), set: async () => {}, transaction: (f) => f(), isInTransaction: () => false } },
    logger: quiet,
    fireInitQueries: false,
    defaultQueryTimeoutMs: undefined,
  })
  const { frames } = wire
  sock.ws.on('error', () => {})
  await settle(30)
  const got = []
  sock.ev.on('messages.upsert', ({ messages }) => { for (const m of messages) got.push(m.key.id) })
  return { sock, frames, got }
}
const offlineMessage = (id) => ({
  tag: 'message',
  attrs: { id, from: 'peer@s.whatsapp.net', t: '1', type: 'text', offline: '1' },
  content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from([1, 2, 3]) }],
})
async function finish(sock) { try { sock.end(undefined) } catch {} await settle(20) }

test('real Baileys: offline nodes without the closing marker never surface (the outage)', { skip }, async () => {
  const { sock, got } = await realSocket()
  assert.equal(sock.ev.isBuffering(), true)
  sock.ws.emit('CB:message', offlineMessage('A1'))
  await settle(400)
  assert.equal(sock.ev.isBuffering(), true)
  assert.deepEqual(got, [])
  await finish(sock)
})

test('real Baileys: the guard delivers them once after the cap', { skip }, async () => {
  const { sock, got } = await realSocket()
  const g = protectOfflineBuffer(sock, { env: { WA_OFFLINE_BUFFER_MAX_SECONDS: '1' } })
  g.open()
  sock.ws.emit('CB:message', offlineMessage('A1'))
  await settle(300)
  assert.deepEqual(got, [])
  await settle(1500)
  assert.deepEqual(got, ['A1'])
  assert.equal(g.health().forcedFlushes, 1)
  g.close()
  await finish(sock)
})

test('real Baileys: closing the guard drains what was buffered', { skip }, async () => {
  const { sock, got } = await realSocket()
  const g = protectOfflineBuffer(sock)
  g.open()
  sock.ws.emit('CB:message', offlineMessage('A1'))
  await settle(300)
  g.close()
  assert.deepEqual(got, ['A1'])
  await finish(sock)
})

test('real Baileys: a status stanza goes unanswered without the guard and is acked with it', { skip }, async () => {
  const node = { tag: 'status', attrs: { id: 'S1', from: 'status@broadcast', type: 'media', offline: '1' }, content: [] }
  const decode = async (frame) => {
    // Frames before the handshake are [intro][3-byte length][payload], unencrypted.
    for (let i = 0; i + 4 < frame.length; i++) {
      const len = (frame[i] << 16) | (frame[i + 1] << 8) | frame[i + 2]
      if (len === frame.length - i - 3 && len > 4) {
        try { return await B.decodeBinaryNode(frame.subarray(i + 3)) } catch {}
      }
    }
    return null
  }
  const run = async (guarded) => {
    const { sock, frames } = await realSocket()
    const g = guarded ? protectOfflineBuffer(sock) : null
    const before = frames.length
    sock.ws.emit('CB:status', node)
    await settle()
    const nodes = []
    for (const f of frames.slice(before)) nodes.push(await decode(f))
    g?.close()
    await finish(sock)
    return nodes
  }
  assert.deepEqual(await run(false), [])
  const sent = await run(true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].tag, 'ack')
  assert.deepEqual({ ...sent[0].attrs }, { id: 'S1', to: 'status@broadcast', class: 'status', type: 'media' })
})

test('a listener that throws during the flush does not escape open, tick or close', { skip }, async () => {
  const { sock } = await realSocket()
  sock.ev.on('messages.upsert', () => { throw new Error('fixture') })
  const g = protectOfflineBuffer(sock)
  g.open()
  sock.ws.emit('CB:message', offlineMessage('A1'))
  await settle(300)
  assert.doesNotThrow(() => g.close())
  await finish(sock)
})
