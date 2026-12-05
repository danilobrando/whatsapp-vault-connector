import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { protectOfflineBuffer, bufferCapMs, daemonBlock, adapterBlock, daemonSource, adapterSource } from './lib/offline-buffer-block.mjs'

function fake() {
  const ws = new EventEmitter()
  const out = []
  const ev = new EventEmitter()
  let buffering = false
  let pending = []
  ev.isBuffering = () => buffering
  ev.buffer = () => { buffering = true }
  ev.flush = () => {
    if (!buffering) return false
    buffering = false
    for (const item of pending) out.push(item)
    pending = []
    return true
  }
  const emit = ev.emit.bind(ev)
  ev.emit = (name, value) => {
    if (name === 'messages.upsert' && buffering) { pending.push(...value.messages); return true }
    return emit(name, value)
  }
  const acks = []
  const sock = { ws, ev, sendMessageAck: async node => { acks.push(node) } }
  return { sock, out, acks, put: id => ev.emit('messages.upsert', { messages: [{ key: { id } }] }) }
}

function timer() {
  const callbacks = new Map()
  let next = 0
  return { callbacks, setInterval(fn) { callbacks.set(++next, fn); return next }, clearInterval(id) { callbacks.delete(id) }, fire() { for (const fn of [...callbacks.values()]) fn() } }
}

test('status exact node, other tags ignored, handler exception contained, newer Baileys handler wins', async () => {
  const f = fake(); const g = protectOfflineBuffer(f.sock)
  const node = { tag: 'status', attrs: { id: 'opaque', from: 'server', type: 'media' }, content: [] }
  f.sock.ws.emit('CB:status', node)
  f.sock.ws.emit('CB:receipt', { tag: 'receipt', attrs: { id: 'other' } })
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(f.acks, [node])
  f.sock.ws.on('CB:status', () => {})
  f.sock.ws.emit('CB:status', node)
  await Promise.resolve()
  assert.equal(f.acks.length, 1)
  g.close()
  const h = fake(); h.sock.sendMessageAck = async () => { throw Error('ack failed') }
  const guard = protectOfflineBuffer(h.sock)
  h.sock.ws.emit('CB:status', node)
  await Promise.resolve(); await Promise.resolve()
  guard.close()
})

test('missing offline marker stays silent without guard; cap delivers once and repeats', () => {
  const f = fake(); const t = timer()
  f.sock.ev.buffer(); f.put('one')
  assert.equal(f.out.length, 0) // baseline 8a0cab8: no offline marker, no flush
  const g = protectOfflineBuffer(f.sock, { env: { WA_OFFLINE_BUFFER_MAX_SECONDS: '1' }, timers: t })
  g.open()
  const before = Date.now
  let now = before()
  Date.now = () => now
  try {
    now += 1001; t.fire()
    assert.equal(f.out.length, 1)
    assert.equal(g.health().forcedFlushes, 1)
    f.sock.ev.buffer(); f.put('two'); t.fire()
    now += 1001; t.fire()
    assert.equal(f.out.length, 2)
    assert.equal(g.health().forcedFlushes, 2)
  } finally { Date.now = before; g.close() }
})

test('teardown drains, old timer inert, two reconnects, healthy flow and duplicate dedup', () => {
  const t = timer(); const written = new Set(); const f = fake()
  f.sock.ev.on('messages.upsert', ({ messages }) => { for (const m of messages) written.add(m.key.id) })
  const g = protectOfflineBuffer(f.sock, { timers: t })
  g.open(); f.sock.ev.buffer(); f.put('a')
  const stale = [...t.callbacks.values()][0]
  g.close(); assert.deepEqual(f.out.map(x => x.key.id), ['a'])
  assert.equal(t.callbacks.size, 0)
  f.sock.ev.buffer(); f.put('late'); stale()
  assert.deepEqual(f.out.map(x => x.key.id), ['a'])
  for (let i = 0; i < 2; i++) {
    const x = fake(); const q = protectOfflineBuffer(x.sock, { timers: t })
    q.open(); x.sock.ev.buffer(); x.put(String(i)); q.close()
    assert.equal(x.out.length, 1)
  }
  const healthy = fake(); const q = protectOfflineBuffer(healthy.sock, { timers: t })
  q.open(); healthy.sock.ev.buffer(); healthy.put('a'); healthy.sock.ev.flush(); t.fire()
  assert.equal(healthy.out.length, 1); assert.equal(q.health().forcedFlushes, 0)
  q.close()
  // Consumer-side idempotency on redelivery: one durable record per key.
  f.sock.ev.flush(); for (const m of f.out) written.add(m.key.id)
  assert.equal(written.size, 2)
})

test('invalid cap falls back to 30 seconds', () => {
  for (const bad of ['0', '-1', '1.5', 'NaN', 'Infinity', '99999999', ' 2 ', 'abc']) assert.equal(bufferCapMs(bad), 30000)
  assert.equal(bufferCapMs('2'), 2000)
})

test('both copies are identical and wired: guard created, opened, closed before teardown', () => {
  assert.equal(daemonBlock, adapterBlock)
  const d = daemonSource.replace(daemonBlock, '')
  assert.match(d, /makeWASocket\(\{[\s\S]*?\n  \}\)\n  humanSender\.socketChanged\?\.\(sock\)\n  offlineGuard = protectOfflineBuffer\(sock/)
  assert.match(d, /connection === 'open'\) \{\n\s+thisGuard\.open\(\)/)
  assert.match(d, /connection === 'close'\) \{\n\s+\/\/ Drain only[^\n]*\n\s+thisGuard\.close\(\)/)
  assert.match(d, /guard\?\.close\(\)[\s\S]*oldSock\.ev\.removeAllListeners\(\)/)
  assert.match(d, /const shutdown = async \(signal\)/)
  const a = adapterSource.replace(adapterBlock, '')
  assert.match(a, /linkedAtCreation = !!auth\.state\?\.creds\?\.me\?\.id/)
  assert.match(a, /if \(connection === 'open' && linkedAtCreation\) guard\.open\(\)/)
  assert.doesNotMatch(d + a, /offline-buffer\.mjs/)
})
