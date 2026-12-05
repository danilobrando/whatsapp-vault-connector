import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createHumanSender } from '../lib/human-send.mjs'

const jid = 'chat@s.whatsapp.net'
function fixture(random = () => 0) {
  const calls = [], audits = []
  const sender = createHumanSender({ random, sleep: async ms => calls.push(['sleep', ms]), now: () => 100000, audit: (...x) => audits.push(x) })
  const socket = { readMessages: async m => calls.push(['readMessages', m]), sendPresenceUpdate: async (...a) => calls.push(['presence', ...a]), presenceSubscribe: async (...a) => calls.push(['subscribe', ...a]), sendMessage: async (j, c) => { calls.push(['sendMessage', j, c]); return { key: { id: 'out' } } } }
  return { sender, socket, calls, audits }
}

test('lee solo los pendientes del chat destino y respeta el orden de lectura/presencia/envío', async () => {
  const f = fixture()
  f.sender.add({ key: { id: 'a', remoteJid: jid, participant: 'person@g.us' } })
  f.sender.add({ key: { id: 'b', remoteJid: 'other@s.whatsapp.net' } })
  await f.sender.send(f.socket, jid, { text: 'hola' })
  const names = f.calls.map(c => c[0] === 'presence' ? c[1] : c[0])
  assert.deepEqual(names.slice(1), ['readMessages', 'available', 'subscribe', 'composing', 'sleep', 'paused', 'sendMessage'])
  assert.equal(f.calls.find(c => c[0] === 'readMessages')[1][0].participant, 'person@g.us')
  assert.deepEqual([...f.sender.pending.keys()], ['other@s.whatsapp.net'])
})

test('ignora mensajes propios, status y stubs; limita a 200 y lectura del teléfono limpia', async () => {
  const f = fixture()
  for (let i = 0; i < 205; i++) f.sender.add({ key: { id: String(i), remoteJid: jid } })
  f.sender.add({ key: { id: 'own', remoteJid: jid, fromMe: true } })
  f.sender.add({ key: { id: 'stub', remoteJid: jid }, messageStubType: 2 })
  f.sender.add({ key: { id: 'status', remoteJid: 'status@broadcast' } })
  assert.equal(f.sender.pending.get(jid).length, 200)
  f.sender.clearOwnRead(jid)
  assert.equal(f.sender.pending.has(jid), false)
})

test('un fallo de readMessages no bloquea envío; human-send off envía directo', async () => {
  const f = fixture()
  f.sender.add({ key: { id: 'a', remoteJid: jid } })
  f.socket.readMessages = async () => { throw Error('private error') }
  await f.sender.send(f.socket, jid, { text: 'x' })
  assert.ok(f.calls.some(c => c[0] === 'sendMessage'))
  assert.equal(f.audits[0][0], 'read.marked')
  const g = fixture(); await g.sender.send(g.socket, jid, { text: 'x' }, { human: false, readBeforeReply: false })
  assert.deepEqual(g.calls.map(c => c[0]), ['sendMessage'])
})

test('serializa envíos en el orden de cola', async () => {
  const f = fixture()
  const a = f.sender.send(f.socket, jid, { text: 'a' }, { human: false })
  const b = f.sender.send(f.socket, jid, { text: 'b' }, { human: false })
  await Promise.all([a, b])
  assert.deepEqual(f.calls.filter(c => c[0] === 'sendMessage').map(c => c[2].text), ['a', 'b'])
})

test('el intervalo entre envíos se respeta y human-send off no activa esperas', async () => {
  const f = fixture()
  await f.sender.send(f.socket, jid, { text: 'a' })
  await f.sender.send(f.socket, jid, { text: 'b' })
  assert.ok(f.calls.some(c => c[0] === 'sleep' && c[1] >= 8000 && c[1] <= 28000))
  const direct = fixture()
  await direct.sender.send(direct.socket, jid, { text: 'a' }, { human: false, readBeforeReply: false })
  assert.deepEqual(direct.calls.map(c => c[0]), ['sendMessage'])
})

test('el cliente IPC mantiene viva la conexión durante envíos de duración larga', async () => {
  const fs = await import('node:fs')
  const source = fs.readFileSync(new URL('../mcp/mcp-server.mjs', import.meta.url), 'utf8')
  assert.match(source, /if \(!\['send', 'send_document'\]\.includes\(cmd\.cmd\)\) client\.setTimeout\(10000/)
})

test('logs de auditoría de lectura no incluyen JID, texto ni número', async () => {
  const f = fixture(); f.sender.add({ key: { id: 'a', remoteJid: jid } })
  await f.sender.send(f.socket, jid, { text: 'dato confidencial' })
  const encoded = JSON.stringify(f.audits)
  assert.doesNotMatch(encoded, /chat@s|confidencial|read\.marked.*remoteJid/)
})

test('readMessages usa una copia y conserva los mensajes entrantes durante la llamada', async () => {
  const f = fixture()
  f.sender.add({ key: { id: 'a', remoteJid: jid } })
  let finishRead
  f.socket.readMessages = messages => {
    f.calls.push(['read-start', messages.map(x => x.id)])
    if (messages[0]?.id === 'a') return new Promise(resolve => { finishRead = resolve })
    return Promise.resolve()
  }
  const first = f.sender.send(f.socket, jid, { text: 'uno' })
  await new Promise(resolve => setImmediate(resolve))
  f.sender.add({ key: { id: 'b', remoteJid: jid } })
  finishRead()
  await first
  assert.deepEqual(f.sender.pending.get(jid).map(x => x.id), ['b'])
  await f.sender.send(f.socket, jid, { text: 'dos' })
  assert.deepEqual(f.calls.filter(x => x[0] === 'read-start').map(x => x[1]), [['a'], ['b']])
})

test('clearOwnRead quita IDs concretos y solo borra el chat con recibo global', () => {
  const f = fixture()
  for (const id of ['a', 'b', 'c']) f.sender.add({ key: { id, remoteJid: jid } })
  f.sender.clearOwnRead(jid, ['b'])
  assert.deepEqual(f.sender.pending.get(jid).map(x => x.id), ['a', 'c'])
  f.sender.clearOwnRead(jid)
  assert.equal(f.sender.pending.has(jid), false)
})

test('sendMessage tiene timeout explícito y la cola global avanza', async () => {
  const timers = new Map(); let nextTimer = 0
  const f = fixture()
  const sender = createHumanSender({ random: () => 0, sleep: async () => {}, now: () => 100000, readTimeoutMs: 5, presenceTimeoutMs: 5, sendTimeoutMs: 60,
    setTimer: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id }, clearTimer: id => timers.delete(id) })
  let calls = 0
  f.socket.sendMessage = async () => { calls++; if (calls === 1) return new Promise(() => {}); return { key: { id: 'second' } } }
  const first = sender.send(f.socket, jid, { text: 'hang' }, { human: false, readBeforeReply: false })
  await new Promise(resolve => setImmediate(resolve))
  const timeout = [...timers].find(([, timer]) => timer.ms === 60)
  assert.ok(timeout, 'send operation owns its timeout')
  timeout[1].fn(); timers.delete(timeout[0])
  await assert.rejects(first, error => error.cause === 'send_unconfirmed' && error.detailCause === 'send_timeout')
  assert.deepEqual(await sender.send(f.socket, jid, { text: 'continues' }, { human: false, readBeforeReply: false }), { key: { id: 'second' } })
})

test('timeouts cortos de lectura y presencia son blandos: el envío sigue', async () => {
  const timers = new Map(); let nextTimer = 0; const calls = []
  const sender = createHumanSender({ random: () => 0, sleep: async () => {}, readTimeoutMs: 5, presenceTimeoutMs: 7, sendTimeoutMs: 60,
    setTimer: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id }, clearTimer: id => timers.delete(id) })
  const socket = {
    readMessages: () => new Promise(() => {}),
    sendPresenceUpdate: async state => { calls.push(state); if (state !== 'unavailable') return new Promise(() => {}) },
    presenceSubscribe: async () => calls.push('subscribe'),
    sendMessage: async () => { calls.push('send'); return { ok: true } },
  }
  sender.add({ key: { id: 'inbound', remoteJid: jid } })
  const send = sender.send(socket, jid, { text: 'llega' })
  for (let i = 0; i < 8 && !calls.includes('send'); i++) {
    await new Promise(resolve => setImmediate(resolve))
    const timer = [...timers].find(([, value]) => value.ms < 10000)
    if (!timer) continue
    timers.delete(timer[0]); timer[1].fn()
  }
  assert.deepEqual(await send, { ok: true })
  assert.ok(calls.includes('send'), 'short read and presence timeouts must not block sending')
})

test('socket change rejects old queued work and permits work on the new socket', async () => {
  const timers = new Map(); let nextTimer = 0
  const sender = createHumanSender({ sleep: async () => {}, sendTimeoutMs: 60000,
    setTimer: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id }, clearTimer: id => timers.delete(id) })
  const oldSocket = { sendMessage: () => new Promise(() => {}) }
  const newSocket = { sendMessage: async () => ({ ok: true }) }
  const first = sender.send(oldSocket, jid, { text: 'old' }, { human: false, readBeforeReply: false })
  await new Promise(resolve => setImmediate(resolve))
  sender.socketClosed(oldSocket); sender.socketChanged(newSocket)
  await assert.rejects(first, error => error.cause === 'send_unconfirmed' && error.detailCause === 'socket_changed')
  assert.deepEqual(await sender.send(newSocket, jid, { text: 'new' }, { human: false, readBeforeReply: false }), { ok: true })
})

test('cambio de socket durante lectura, antes de sendMessage, permite reintento seguro', async () => {
  let enteredRead
  const readStarted = new Promise(resolve => { enteredRead = resolve })
  const sender = createHumanSender({ sleep: async () => {}, readTimeoutMs: 60000 })
  const oldSocket = { readMessages: () => { enteredRead(); return new Promise(() => {}) }, sendMessage: async () => ({}) }
  const nextSocket = { sendMessage: async () => ({ ok: true }) }
  sender.add({ key: { id: 'inbound', remoteJid: jid } })
  const first = sender.send(oldSocket, jid, { text: 'old' })
  await readStarted
  sender.socketClosed(oldSocket)
  sender.socketChanged(nextSocket)
  await assert.rejects(first, error => error.cause === 'socket_changed')
  assert.deepEqual(await sender.send(nextSocket, jid, { text: 'retry' }, { human: false, readBeforeReply: false }), { ok: true })
})

test('presencia diferida se cancela al cambiar de socket', async () => {
  const timers = new Map(); let nextTimer = 0; const unavailable = []
  const sender = createHumanSender({ random: () => 0, sleep: async () => {},
    setTimer: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id }, clearTimer: id => timers.delete(id) })
  const oldSocket = { sendMessage: async () => ({}), sendPresenceUpdate: async state => unavailable.push(state) }
  const newSocket = { sendMessage: async () => ({}) }
  await sender.send(oldSocket, jid, { text: 'hola' }, { readBeforeReply: false })
  assert.ok([...timers.values()].some(timer => timer.ms >= 10000), 'unavailable timer was scheduled')
  sender.socketClosed(oldSocket)
  sender.socketChanged(newSocket)
  for (const timer of timers.values()) timer.fn()
  assert.equal(unavailable.includes('unavailable'), false)
})

test('mutante real sin plazo de sendMessage escapa a la detección', async t => {
  const source = fs.readFileSync(new URL('../lib/human-send.mjs', import.meta.url), 'utf8')
  const needle = '        reject(error)\n      }, timeoutMs)'
  assert.ok(source.includes(needle), 'send timeout implementation target missing')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-send-timeout-mutant-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'human-send.mjs')
  fs.writeFileSync(file, source.replace(needle, '        // timeout ignored\n      }, timeoutMs)'))
  const { createHumanSender: mutated } = await import(`${new URL(`file://${file}`).href}?mutant`)
  const probe = async create => {
    const timers = new Map(); let id = 0
    const sender = create({ setTimer: (fn, ms) => { timers.set(++id, { fn, ms }); return id }, clearTimer: key => timers.delete(key), sendTimeoutMs: 10 })
    const socket = { sendMessage: () => new Promise(() => {}) }
    let settled = false
    sender.send(socket, jid, { text: 'hang' }, { human: false, readBeforeReply: false }).then(() => { settled = true }, () => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    ;[...timers.values()][0].fn()
    await Promise.resolve(); await Promise.resolve()
    assert.equal(settled, true, 'send timeout must settle the operation')
  }
  await assert.rejects(probe(mutated), undefined, 'mutant escaped detection')
  console.log('mutante real human-send send_timeout: FALLO esperado detectado')
})

test('mutantes reales de human-send hacen fallar las reglas de envío', async t => {
  const source = fs.readFileSync(new URL('../lib/human-send.mjs', import.meta.url), 'utf8')
  const cases = [
    ['read before presence', 'if (readBeforeReply) {', 'if (false) {', async sender => {
      const f = fixture(); f.sender.add({ key: { id: 'a', remoteJid: jid } })
      await sender.send(f.socket, jid, { text: 'x' })
      assert.ok(f.calls.findIndex(c => c[0] === 'readMessages') < f.calls.findIndex(c => c[0] === 'presence'))
    }],
    ['available subscribe composing order', "[['sendPresenceUpdate', ['available']], ['presenceSubscribe', [jid]], ['sendPresenceUpdate', ['composing', jid]]]", "[['sendPresenceUpdate', ['available']], ['sendPresenceUpdate', ['composing', jid]], ['presenceSubscribe', [jid]]]", async sender => {
      const f = fixture(); await sender.send(f.socket, jid, { text: 'x' })
      const names = f.calls.map(c => c[0] === 'presence' ? c[1] : c[0]).filter(x => ['available', 'composing', 'subscribe'].includes(x))
      assert.deepEqual(names, ['available', 'subscribe', 'composing'])
    }],
    ['pause before send', "() => sock.sendPresenceUpdate?.('paused', jid), presenceTimeoutMs", '() => undefined, presenceTimeoutMs', async sender => {
      const f = fixture(); await sender.send(f.socket, jid, { text: 'x' })
      assert.ok(f.calls.findIndex(c => c[0] === 'presence' && c[1] === 'paused') < f.calls.findIndex(c => c[0] === 'sendMessage'))
    }],
    ['only target chat read', 'const messages = [...(pending.get(jid) || [])]', 'const messages = [...(pending.values().next().value || [])]', async sender => {
      const f = fixture(); f.sender.add({ key: { id: 'other', remoteJid: 'other@s.whatsapp.net' } })
      await sender.send(f.socket, jid, { text: 'x' })
      assert.equal(f.calls.some(c => c[0] === 'readMessages'), false)
    }],
    ['read off', 'if (readBeforeReply) {', 'if (true) {', async sender => {
      const f = fixture(); f.sender.add({ key: { id: 'a', remoteJid: jid } })
      await sender.send(f.socket, jid, { text: 'x' }, { readBeforeReply: false })
      assert.equal(f.calls.some(c => c[0] === 'readMessages'), false)
    }],
    ['read failure nonblocking', "} catch (error) { result = error?.cause === 'socket_changed' ? 'socket_changed' : 'error' }", '} catch (error) { throw error }', async sender => {
      const f = fixture(); f.sender.add({ key: { id: 'a', remoteJid: jid } }); f.socket.readMessages = async () => { throw Error('read failure') }
      await sender.send(f.socket, jid, { text: 'x' })
      assert.ok(f.calls.some(c => c[0] === 'sendMessage'))
    }],
    ['send spacing', 'const gap = delay(8000, 28000)', 'const gap = delay(0, 0)', async sender => {
      const f = fixture(); await sender.send(f.socket, jid, { text: 'a' }); const n = f.calls.length
      await sender.send(f.socket, jid, { text: 'b' })
      assert.ok(f.calls.slice(n).some(c => c[0] === 'sleep' && c[1] >= 8000))
    }],
    ['queue order', 'const result = queue.then(run, run)', 'const result = run()', async sender => {
      const f = fixture(); let release
      f.socket.sendMessage = async (_j, content) => { if (content.text === 'a') await new Promise(r => { release = r }); f.calls.push(['sendMessage', _j, content]); return {} }
      const a = sender.send(f.socket, jid, { text: 'a' }, { human: false })
      const b = sender.send(f.socket, jid, { text: 'b' }, { human: false })
      await new Promise(r => setImmediate(r));
      assert.equal(f.calls.some(c => c[0] === 'sendMessage' && c[2].text === 'b'), false)
      release(); await Promise.all([a, b])
    }],
    ['human off direct', 'if (human) {', 'if (true) {', async sender => {
      const f = fixture(); await sender.send(f.socket, jid, { text: 'x' }, { human: false, readBeforeReply: false })
      assert.deepEqual(f.calls.map(c => c[0]), ['sendMessage'])
    }],
    ['phone read clears pending', 'if (messageIds == null || (Array.isArray(messageIds) && messageIds.length === 0)) { clear(jid); return }', 'if (false) { clear(jid); return }', async sender => {
      const f = fixture(); f.sender.add({ key: { id: 'a', remoteJid: jid } }); f.sender.clearOwnRead(jid)
      await sender.send(f.socket, jid, { text: 'x' })
      assert.equal(f.calls.some(c => c[0] === 'readMessages'), false)
    }],
  ]
  for (const [name, needle, replacement, probe] of cases) {
    assert.ok(source.includes(needle), `mutation target missing: ${name}`)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-human-mutant-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const file = path.join(dir, 'human-send.mjs')
    fs.writeFileSync(file, source.replace(needle, replacement))
    const { createHumanSender: mutated } = await import(`${new URL(`file://${file}`).href}?${encodeURIComponent(name)}`)
    await assert.rejects(probe(mutated), undefined, `mutant escaped detection: ${name}`)
    console.log(`mutante real human-send ${name}: FALLO esperado detectado`)
  }
})

test('topes apagados por defecto; los dos límites persisten en archivo 0600 tras reinicio', t => {
  const daemon = fs.readFileSync(new URL('../daemon.mjs', import.meta.url), 'utf8')
  const start = daemon.indexOf('function takeSendSlot(jid) {'), end = daemon.indexOf('\nfunction bodyDigest', start)
  assert.ok(start >= 0 && end > start)
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-send-limits-')); t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  const config = path.join(folder, '.media_config.json'), state = path.join(folder, '.send_limits.json')
  const evaluate = (text = daemon.slice(start, end), cfg, known = new Map()) => {
    if (cfg !== undefined) fs.writeFileSync(config, JSON.stringify(cfg), { mode: 0o600 })
    return new Function('ctx', `with(ctx){ ${text}; return takeSendSlot }`)({ fs, crypto, Date, MEDIA_CONFIG: config, SEND_LIMIT_FILE: state, jidToFile: known })
  }
  const unlimited = evaluate(undefined, {})
  for (let i = 0; i < 26; i++) assert.equal(unlimited(`default-${i}@s.whatsapp.net`), null)
  fs.writeFileSync(state, JSON.stringify({ sends: [], newRecipients: [] }))
  fs.writeFileSync(config, JSON.stringify({ maxPerHour: 1, maxNewRecipientsPerHour: 0 }))
  assert.equal(evaluate()( 'a@s.whatsapp.net'), null)
  assert.equal(evaluate()( 'b@s.whatsapp.net'), 'rate_limited')
  assert.equal(fs.statSync(state).mode & 0o777, 0o600)
  // A fresh function instance models a daemon restart; the persisted counter remains binding.
  assert.equal(evaluate()( 'c@s.whatsapp.net'), 'rate_limited')
  fs.writeFileSync(state, JSON.stringify({ sends: [], newRecipients: [] }))
  fs.writeFileSync(config, JSON.stringify({ maxPerHour: 0, maxNewRecipientsPerHour: 1 }))
  const recipients = evaluate()
  assert.equal(recipients('new-a@s.whatsapp.net'), null)
  assert.equal(recipients('new-b@s.whatsapp.net'), 'recipient_limit')
})

test('mutantes reales del daemon en cada causa de topes rompen la prueba', t => {
  const daemon = fs.readFileSync(new URL('../daemon.mjs', import.meta.url), 'utf8')
  const start = daemon.indexOf('function takeSendSlot(jid) {'), end = daemon.indexOf('\nfunction bodyDigest', start)
  const block = daemon.slice(start, end)
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-limit-mutants-')); t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  const config = path.join(folder, '.media_config.json'), state = path.join(folder, '.send_limits.json')
  const build = text => new Function('ctx', `with(ctx){ ${text}; return takeSendSlot }`)({ fs, crypto, Date, MEDIA_CONFIG: config, SEND_LIMIT_FILE: state, jidToFile: new Map() })
  const cases = [
    ['rate_limited', "if (max && state.sends.length >= max) return 'rate_limited'", "if (false && state.sends.length >= max) return 'rate_limited'", { maxPerHour: 1, maxNewRecipientsPerHour: 0 }, 'rate_limited'],
    ['recipient_limit', "if (fresh && maxNew && !state.newRecipients.some(x => x.hash === hash) && state.newRecipients.length >= maxNew) return 'recipient_limit'", 'if (false) return \'recipient_limit\'', { maxPerHour: 0, maxNewRecipientsPerHour: 1 }, 'recipient_limit'],
  ]
  for (const [name, needle, replacement, cfg, expected] of cases) {
    assert.ok(block.includes(needle), `mutation target missing: ${name}`)
    const mutant = block.replace(needle, replacement)
    fs.writeFileSync(config, JSON.stringify(cfg)); fs.writeFileSync(state, JSON.stringify({ sends: [Date.now()], newRecipients: [{ ts: Date.now(), hash: 'already-counted' }] }))
    assert.throws(() => {
      const check = build(mutant)('target@s.whatsapp.net')
      assert.equal(check, expected, `expected ${expected}`)
    }, `mutant escaped detection: ${name}`)
    console.log(`mutante real daemon ${name}: FALLO esperado detectado`)
  }
})
