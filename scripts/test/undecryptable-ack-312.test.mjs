import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync, realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import pino from 'pino'

// Load the installed 6.7.24 receiver and sender over a local recording transport.
// No socket, network or account is used.
const original = pathToFileURL(realpathSync(new URL('../node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js', import.meta.url)))
const sender = new URL('./messages-send.js', original)
assert.equal(JSON.parse(readFileSync(new URL('../../package.json', original))).version, '6.7.24')
const source = readFileSync(new URL('../daemon.mjs', import.meta.url), 'utf8')
const block = /^\/\/ >>> undecryptable-ack\n([\s\S]*?)^\/\/ <<< undecryptable-ack$/m.exec(source)?.[1]
assert.ok(block, 'inline hook must exist')
const { protectUndecryptableAck } = new Function(`${block}\nreturn { protectUndecryptableAck }`)()
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === sender.href && specifier === './groups.js') {
    return { shortCircuit: true, url: 'data:text/javascript,export const makeGroupsSocket = config => config.transport' }
  }
  return next(specifier, context)
} })
const { makeMessagesRecvSocket } = await import(original.href)
const { makeMutex } = await import(new URL('../Utils/make-mutex.js', original))
const { proto } = await import(new URL('../../WAProto/index.js', original))

const wait = () => delay(80)
const compileBlock = edit => new Function(`${edit(block)}\nreturn protectUndecryptableAck`)()
async function setup({ kind = 'fail', offline = false, maxMsgRetryCount = 5, env = {}, rejectAck = false, buffer = false, implementation = protectUndecryptableAck, current, receiptFailure, maxPendingOriginals } = {}) {
  const frames = []
  const attempts = []
  const results = []
  const ws = Object.assign(new EventEmitter(), { isOpen: true })
  const ev = Object.assign(new EventEmitter(), { buffer() {}, flush() {} })
  let decryptResult = kind
  const lidResults = []
  const generalResults = []
  let rejectAckCount = rejectAck ? Infinity : 0
  const placeholderResendCache = { get: () => true, set() {}, del() {} }
  let queued = []
  const base = {
    level: 'warn', child() { return this }, trace() {}, warn() {}, error() {}, fatal() {},
    info() {}, debug() {},
  }
  let receiver
  const hook = implementation(base, { env, current: current || (() => ws.isOpen), maxPendingOriginals, report: failed => results.push(failed), reportLid: failed => lidResults.push(failed), reportGeneral: failed => generalResults.push(failed) })
  const transport = {
    ws, ev, processingMutex: makeMutex(),
    authState: { creds: { me: { id: '002@s.whatsapp.net' }, account: {}, registrationId: 7 }, keys: { transaction: fn => fn() } },
    signalRepository: { async decryptMessage() {
      if (decryptResult === 'ok') return Buffer.concat([proto.Message.encode({ conversation: 'redelivered text' }).finish(), Buffer.from([1])])
      throw Error(decryptResult === 'missing' ? 'Key used already or never filled' : 'synthetic decryption failure')
    } },
    onUnexpectedError(err) { throw err },
    async sendNode(node) {
      attempts.push(node)
      if (receiptFailure && node.tag === 'receipt') {
        if (receiptFailure === 'closed') ws.isOpen = false
        throw Error(receiptFailure === 'closed' ? 'Connection Closed' : 'synthetic receipt timeout')
      }
      if (rejectAckCount > 0 && node.tag === 'ack') { rejectAckCount--; throw Error('synthetic ACK failure') }
      frames.push(node)
    },
    async upsertMessage(msg, type) { ev.emit('messages.upsert', { messages: [msg], type }) },
  }
  receiver = makeMessagesRecvSocket({ logger: hook.logger, transport, placeholderResendCache, retryRequestDelayMs: 0, maxMsgRetryCount, shouldIgnoreJid: () => false })
  hook.setSocket(receiver)
  const attrs = { id: 'same-id', from: '000@g.us', participant: '001@s.whatsapp.net', type: 'text', t: '10000' }
  if (offline) attrs.offline = '1'
  const node = (originalAttrs) => ({ tag: 'message', attrs: originalAttrs, content: [{ tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from([0]) }] })
  const emit = (originalAttrs = attrs) => { if (buffer) queued.push(node(originalAttrs)); else ws.emit('CB:message', node(originalAttrs)) }
  const flush = () => { for (const item of queued) ws.emit('CB:message', item); queued = [] }
  return { frames, attempts, results, lidResults, generalResults, ws, ev, hook, emit, flush, attrs, setDecrypt: (result = 'ok') => { decryptResult = result }, setRejectAckCount: value => { rejectAckCount = value }, receiver }
}

test('direct and queued offline retry ACKs follow receipts exactly once', async () => {
  for (const buffer of [false, true]) {
    const c = await setup({ offline: buffer, buffer })
    c.emit()
    if (buffer) { await wait(); assert.equal(c.frames.length, 0); c.flush() }
    await wait()
    assert.deepEqual(c.frames.map(f => [f.tag, f.attrs.error]), [['receipt', undefined], ['ack', '500']])
    assert.deepEqual({ ...c.frames[1].attrs }, { id: 'same-id', to: '000@g.us', class: 'message', error: '500', participant: '001@s.whatsapp.net', type: 'text' })
    assert.deepEqual(c.results, [false])
    c.hook.close()
  }
})

test('retry limit ACKs remembered attrs; a new socket cannot ACK an old retry', async () => {
  const c = await setup({ maxMsgRetryCount: 1 })
  c.emit(); await wait(); c.emit(); await wait()
  assert.deepEqual(c.frames.map(f => f.tag), ['receipt', 'ack', 'ack'])
  assert.equal(c.frames[2].attrs.error, '500')
  c.hook.close()
  const replacement = await setup()
  c.emit(); await wait()
  assert.deepEqual(c.frames.map(f => f.tag), ['receipt', 'ack', 'ack', 'receipt'])
  replacement.emit(); await wait()
  assert.deepEqual(replacement.frames.map(f => f.tag), ['receipt', 'ack'])
  replacement.hook.close()
})

test('missing keys keep their 487 NACK; successful decrypt gets only the general ACK', async () => {
  for (const kind of ['missing', 'ok']) {
    const c = await setup({ kind }); c.emit(); await wait()
    assert.deepEqual(c.frames.filter(f => f.attrs.error === '500'), [])
    if (kind === 'missing') assert.deepEqual(c.frames.map(f => [f.tag, f.attrs.error]), [['ack', '487']])
    else assert.deepEqual(c.frames.map(f => [f.tag, f.attrs.class, f.attrs.error]), [['receipt', undefined, undefined], ['ack', 'message', undefined]])
    c.hook.close()
  }
  const c = await setup()
  c.ws.emit('CB:message', { tag: 'message', attrs: { id: 'unavailable', from: '000@g.us', participant: '001@s.whatsapp.net', t: '10000' }, content: [{ tag: 'unavailable', attrs: {} }] })
  await wait()
  assert.deepEqual(c.frames.filter(f => f.attrs.error === '500'), [])
  c.hook.close()
})

test('switch, closure, rejection and redelivery', async () => {
  const disabled = await setup({ env: { WA_UNDECRYPTABLE_ACK: '0' } })
  disabled.emit(); await wait()
  assert.deepEqual(disabled.frames.map(f => f.tag), ['receipt'])
  disabled.hook.close()

  const closed = await setup(); closed.ws.isOpen = false; closed.emit(); await wait()
  assert.deepEqual(closed.frames, [])
  closed.hook.close()

  const failed = await setup({ rejectAck: true }); failed.emit(); await wait()
  assert.deepEqual(failed.results, [true])
  failed.hook.close()

  const delivered = await setup()
  const stored = []
  const seen = new Set()
  delivered.ev.on('messages.upsert', ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message?.conversation || seen.has(msg.key.id)) continue
      stored.push(msg.message.conversation); seen.add(msg.key.id)
    }
  })
  delivered.emit(); await wait()
  assert.equal(seen.size, 0)
  delivered.setDecrypt(); delivered.emit(); await wait()
  assert.deepEqual(stored, ['redelivered text'])
  delivered.hook.close()
})

test('Baileys retry log contract remains exactly the one intercepted', () => {
  const real = readFileSync(original, 'utf8')
  assert.match(real, /await sendNode\(receipt\);\s*logger\.info\(\{ msgAttrs: node\.attrs, retryCount \}, 'sent retry receipt'\)/)
  assert.match(real, /logger\.debug\(\{ retryCount, msgId \}, 'reached retry limit, clearing'\)/)
})

const ownLid = { id: 'lid-msg', from: '002:3@s.whatsapp.net', recipient: '004@lid', type: 'text', t: '1' }
const drain = () => new Promise(resolve => setImmediate(resolve))
const receiptFor = attrs => ({ tag: 'receipt', attrs: { id: attrs.id, type: 'sender', to: attrs.recipient } })
const ackFor = attrs => ({ tag: 'ack', attrs: { id: attrs.id, class: 'message', to: attrs.from, recipient: attrs.recipient, type: attrs.type } })

test('LID sender receipt precedes exactly one original ACK, live and in the real offline queue', async () => {
  for (const offline of [false, true]) {
    const c = await setup({ kind: 'ok', env: { WA_UNDECRYPTABLE_ACK: '0' } })
    const upserts = []
    c.ev.on('messages.upsert', ({ messages, type }) => {
      for (const msg of messages) upserts.push([msg.key.id, msg.key.fromMe, msg.message.conversation, type])
    })
    const input = offline ? [{ ...ownLid, offline: '1' }, { ...ownLid, offline: '1', id: 'queued' }] : [ownLid]
    for (const attrs of input) c.emit(attrs)
    await drain()
    assert.deepEqual(c.frames, input.flatMap(attrs => [receiptFor(attrs), ackFor(attrs)]))
    assert.deepEqual(upserts, input.map(attrs => [attrs.id, true, 'redelivered text', offline ? 'append' : 'notify']))
    assert.deepEqual(c.lidResults, input.map(() => false))
    assert.deepEqual(c.results, [])
    c.hook.close()
  }
})

test('the LID switch preserves ordinary private, group and incoming LID receipt behavior', async () => {
  const c = await setup({ kind: 'ok', env: { WA_GENERAL_ACK: '0' } })
  for (const [originalAttrs, receiptAttrs] of [
    [{ ...ownLid, recipient: '004@s.whatsapp.net' }, { type: 'sender', recipient: '004@s.whatsapp.net', to: ownLid.from }],
    [{ from: '003@g.us', participant: ownLid.from }, { type: 'sender', to: '003@g.us', participant: ownLid.from }],
    [{ from: '004@lid' }, { type: 'inactive', to: '004@lid' }],
  ]) {
    c.emit({ id: ownLid.id, t: '1', ...originalAttrs })
    await drain()
    assert.deepEqual(c.frames.splice(0), [{ tag: 'receipt', attrs: { id: ownLid.id, ...receiptAttrs } }])
  }
  assert.deepEqual(c.lidResults, [])
  c.hook.close()
})

test('LID redelivery with a used key emits only Baileys 487, and other failures use only the retry NACK', async () => {
  const c = await setup({ kind: 'ok' })
  c.emit(ownLid)
  await drain()
  assert.deepEqual(c.frames.splice(0), [receiptFor(ownLid), ackFor(ownLid)])
  c.setDecrypt('missing')
  c.emit(ownLid)
  await drain()
  assert.deepEqual(c.frames.splice(0), [{ tag: 'ack', attrs: { ...ackFor(ownLid).attrs, error: '487' } }])
  c.setDecrypt('fail')
  c.emit(ownLid)
  await drain()
  assert.deepEqual(c.frames.map(node => [node.tag, node.attrs.type, node.attrs.error]), [
    ['receipt', 'retry', undefined], ['ack', 'text', '500'],
  ])
  assert.deepEqual(c.lidResults, [false])
  assert.deepEqual(c.results, [false])
  c.hook.close()
})

test('disabling the LID switch leaves the malformed receipt alone and keeps retry ACKs enabled', async () => {
  const c = await setup({ kind: 'ok', env: { WA_LID_SENDER_ACK: '0', WA_GENERAL_ACK: '0' } })
  assert.equal(c.ws.listenerCount('CB:message'), 1)
  c.emit(ownLid)
  await drain()
  assert.deepEqual(c.frames.splice(0), [receiptFor(ownLid)])
  c.setDecrypt('fail')
  c.emit(ownLid)
  await drain()
  assert.deepEqual(c.results, [false])
  assert.deepEqual(c.lidResults, [])
  c.hook.close()
})

test('a rejected LID ACK is counted once by the LID reporter', async () => {
  const c = await setup({ kind: 'ok', rejectAck: true })
  c.emit(ownLid)
  await drain()
  assert.deepEqual(c.frames, [receiptFor(ownLid)])
  assert.deepEqual(c.lidResults, [true])
  assert.deepEqual(c.results, [])
  c.hook.close()
})

test('Baileys sender receipt log contract identifies the fields and the sendNode order', () => {
  assert.match(readFileSync(sender, 'utf8'), /logger\.debug\(\{ attrs: node\.attrs, messageIds \}, 'sending receipt for messages'\);\s*await sendNode\(node\)/)
})

test('only matching originals from the current socket can be consumed, with at most 10000 retained', async () => {
  const frames = []
  const open = () => {
    const ws = new EventEmitter()
    const guard = protectUndecryptableAck(pino({ level: 'warn' }))
    guard.setSocket({ ws, sendMessageAck: node => frames.push(node) })
    const remember = id => ws.emit('CB:message', { tag: 'message', attrs: { ...ownLid, id } })
    const receipt = (id, extra = {}) => guard.logger.child({}).debug({
      attrs: { ...receiptFor(ownLid).attrs, id, ...extra }, messageIds: [id],
    }, 'sending receipt for messages')
    return { ws, guard, remember, receipt }
  }
  const old = open()
  for (let i = 0; i <= 10000; i++) old.remember(String(i))
  old.receipt('0')
  old.receipt('1', { recipient: 'correct@lid' })
  old.receipt('1', { to: 'different@lid' })
  await drain()
  assert.deepEqual(frames, [])
  old.receipt('1')
  old.receipt('1')
  await drain()
  assert.deepEqual(frames.splice(0), [{ tag: 'message', attrs: { ...ownLid, id: '1' } }])
  old.receipt('2')
  old.guard.close()
  assert.equal(old.ws.listenerCount('CB:message'), 0)
  const fresh = open()
  fresh.receipt('3')
  old.remember('late')
  old.receipt('late')
  await drain()
  assert.deepEqual(frames, [])
  fresh.remember('3')
  fresh.receipt('3')
  await drain()
  assert.deepEqual(frames, [{ tag: 'message', attrs: { ...ownLid, id: '3' } }])
  fresh.guard.close()
})

test('logger keeps child and method receivers; malformed and status attrs are ignored', async () => {
  const calls = []
  const base = {
    level: 'warn',
    child() { assert.equal(this, base); return this },
    warn() { assert.equal(this, base); calls.push('warn') },
    info() { assert.equal(this, base); calls.push('info') },
    debug() { assert.equal(this, base); calls.push('debug') },
  }
  const frames = []
  const hook = protectUndecryptableAck(base)
  hook.setSocket({ sendMessageAck: async (...args) => frames.push(args) })
  assert.equal(hook.logger.level, 'warn')
  hook.logger.child({ component: 'receiver' }).warn('keep receiver')
  hook.logger.info({ msgAttrs: { id: 'missing-from' } }, 'sent retry receipt')
  hook.logger.info({ msgAttrs: { id: 'status', from: 'status@broadcast' } }, 'sent retry receipt')
  hook.logger.debug({ msgId: 'missing-from' }, 'reached retry limit, clearing')
  await wait()
  assert.deepEqual(frames, [])
  assert.deepEqual(calls, ['warn', 'info', 'info', 'debug'])
  hook.close()
})

test('a real warn-level pino child still triggers the hook', async () => {
  const base = pino({ level: 'warn' }, { write() {} })
  const sent = []
  const hook = protectUndecryptableAck(base)
  const ws = new EventEmitter()
  hook.setSocket({ ws, sendMessageAck: async (_node, code) => { sent.push(code) } })
  assert.equal(hook.logger.level, 'warn')
  ws.emit('CB:message', { tag: 'message', attrs: { id: 'M', from: 'peer@s.whatsapp.net' }, content: [] })
  hook.logger.child({ component: 'receiver' }).info({ msgAttrs: { id: 'M', from: 'peer@s.whatsapp.net' } }, 'sent retry receipt')
  await delay(0)
  assert.deepEqual(sent, [500])
  hook.close()
})

test('the daemon dedup does not consume a ciphertext stub before a decryptable redelivery', () => {
  const extract = source.slice(source.indexOf('function extractText(msg) {'), source.indexOf('// ── Contact resolution'))
  const pipeline = source.slice(source.indexOf('  function processMessages(messages, source) {'), source.indexOf("\n  sock.ev.on('messages.upsert'"))
  assert.ok(extract.startsWith('function extractText'))
  assert.ok(pipeline.includes('markProcessed(jid, msgId)'))
  const seen = new Set()
  const appended = []
  const ctx = {
    rememberMessage() {}, isJidStatusBroadcast: () => false, isJidNewsletter: () => false,
    isProcessed: (jid, id) => seen.has(`${jid}:${id}`),
    markProcessed: (jid, id) => seen.add(`${jid}:${id}`),
    _recomputeDaemonState() {},
    pushDecryptFail() {}, isJidGroup: () => false,
    getSenderName: () => 'Sender', appendMessage: (_jid, _sender, text) => appended.push(text),
    ownJidBare: '', jidBare: jid => jid.split('@')[0], SENDER_NAME: 'Me',
    inboundRing: [], logger: { info() {}, error() {} }, humanSender: { add() {} },
  }
  const processMessages = new Function('ctx', `with(ctx) { ${extract}\n${pipeline}\nreturn processMessages }`)(ctx)
  const key = { remoteJid: 'peer@s.whatsapp.net', id: 'same-id' }
  assert.equal(processMessages([{ key, messageStubType: 2, messageStubParameters: ['decrypt failed'] }], 'stub'), 0)
  assert.equal(seen.size, 0)
  assert.equal(processMessages([{ key, message: { conversation: 'recovered' }, messageTimestamp: 1 }], 'redelivery'), 1)
  assert.deepEqual(appended, ['recovered'])
  assert.equal(seen.size, 1)
})

test('mutants removing either ACK path are detected by the wire assertions', async () => {
  async function wire(implementation) {
    const sent = []
    const guard = implementation({ info() {}, debug() {}, child() { return this } })
    guard.setSocket({ sendMessageAck: async (_node, code) => { sent.push(code) } })
    guard.logger.info({ msgAttrs: { id: 'M', from: 'peer@s.whatsapp.net' } }, 'sent retry receipt')
    await delay(0)
    guard.logger.debug({ msgId: 'M' }, 'reached retry limit, clearing')
    await delay(0)
    guard.close()
    return sent
  }
  const compile = code => new Function(`${code}\nreturn protectUndecryptableAck`)()
  assert.deepEqual(await wire(protectUndecryptableAck), [500, 500])
  const noRetryAck = compile(block.replace('ack(previous.get(attrs.id), 500, report)', 'void 0'))
  const noLimitAck = compile(block.replace('ack(attrs, 500, report) }', 'void 0 }'))
  assert.deepEqual(await wire(noRetryAck), [500])
  assert.deepEqual(await wire(noLimitAck), [500])
})

test('the daemon wires the guard to the socket it creates and closes it', () => {
  const start = source.indexOf('async function _connect()')
  assert.ok(start > 0)
  const connect = source.slice(start)
  const at = (text) => { const i = connect.indexOf(text); assert.ok(i >= 0, `missing: ${text}`); return i }
  const guard = at('undecryptableAckGuard = protectUndecryptableAck(baileysLogger')
  const make = at('sock = makeWASocket({')
  const logger = at('logger: undecryptableAckGuard?.logger || baileysLogger')
  const observed = at('observedAckSocket = sock\n')
  const set = at('undecryptableAckGuard?.setSocket(sock)')
  assert.ok(guard < make && make < logger && logger < observed && observed < set)
  assert.match(connect, /const thisAckGuard = undecryptableAckGuard/)
  assert.match(connect, /reportGeneral: \(failed\) => \{[\s\S]*?generalMessageAcksTotal\+\+/)
  assert.match(source, /generalMessageAcksTotal,\s*generalMessageAcksFailed/)
  assert.match(connect, /connection === 'close'[\s\S]{0,300}?thisAckGuard\?\.close\(\)/)
  const retire = source.match(/function retireSocket\([\s\S]*?\n}/)[0]
  assert.match(retire, /undecryptableAckGuard\?\.close\(\)/)
  const retireCall = at('retireSocket(sock, offlineGuard)')
  assert.ok(retireCall < guard, 'retire the old guard before creating the new one')
})

test('two originals sharing id and LID chat are never confused: neither is acknowledged', async () => {
  const ws = Object.assign(new EventEmitter(), { isOpen: true })
  const sent = []
  const base = { level: 'warn', child() { return this }, trace() {}, warn() {}, error() {}, info() {}, debug() {} }
  const hook = protectUndecryptableAck(base, { env: {}, current: () => true })
  hook.setSocket({ ws, sendMessageAck: async (node) => { sent.push(node.attrs) } })
  const emit = (attrs) => ws.emit('CB:message', { tag: 'message', attrs })
  const receipt = (id) => hook.logger.debug({ attrs: { id, type: 'sender', to: '9@lid' }, messageIds: [id] }, 'sending receipt for messages')
  const one = { id: 'x', from: '1@s.whatsapp.net', recipient: '9@lid', type: 'text' }
  emit(one); emit({ ...one, from: '2@s.whatsapp.net' }); emit({ ...one, from: '2@s.whatsapp.net' })
  receipt('x'); receipt('x'); await wait()
  assert.deepEqual(sent, [])
  // A plain redelivery of the same stanza stays unambiguous.
  emit({ ...one, id: 'y' }); emit({ ...one, id: 'y', offline: '1' })
  receipt('y'); receipt('y'); await wait()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].from, '1@s.whatsapp.net')
  hook.close()
})

test('same-id routing conflicts in from, participant or recipient remain ambiguous', async () => {
  const ws = new EventEmitter()
  const sent = []
  const base = { child() { return this }, info() {}, debug() {} }
  const hook = protectUndecryptableAck(base)
  hook.setSocket({ ws, sendMessageAck: async node => sent.push(node) })
  const pairs = [
    [{ id: 'from-conflict', from: 'one@s.whatsapp.net', recipient: 'chat@lid', type: 'text' }, { from: 'two@s.whatsapp.net' }],
    [{ id: 'participant-conflict', from: '123@g.us', recipient: 'chat@lid', participant: 'one@lid', type: 'media' }, { participant: 'two@lid' }],
    [{ id: 'recipient-conflict', from: 'self@s.whatsapp.net', recipient: 'one@bot', type: 'text' }, { recipient: 'two@bot' }],
  ]
  for (const [original, changes] of pairs) {
    const conflicting = { ...original, ...changes }
    ws.emit('CB:message', { tag: 'message', attrs: original })
    ws.emit('CB:message', { tag: 'message', attrs: conflicting })
    const targetFor = attrs => attrs.from.endsWith('@g.us') || attrs.recipient?.endsWith('@bot') ? attrs.from : attrs.recipient
    for (const target of [targetFor(original), targetFor(conflicting)]) {
      hook.logger.debug({ attrs: { id: original.id, to: target }, messageIds: [original.id] }, 'sending receipt for messages')
    }
  }
  await drain()
  assert.deepEqual(sent, [])
  hook.close()
})

test('replacing a socket drops saved originals and pending ACK tasks', async () => {
  const oldWs = new EventEmitter()
  const newWs = new EventEmitter()
  const oldFrames = []
  const newFrames = []
  const hook = protectUndecryptableAck({ child() { return this }, info() {}, debug() {} })
  hook.setSocket({ ws: oldWs, sendMessageAck: async node => oldFrames.push(node) })
  oldWs.emit('CB:message', { tag: 'message', attrs: { id: 'old', from: 'old@s.whatsapp.net' } })
  hook.logger.debug({ attrs: { id: 'old', to: 'old@s.whatsapp.net' }, messageIds: ['old'] }, 'sending receipt for messages')
  hook.setSocket({ ws: newWs, sendMessageAck: async node => newFrames.push(node) })
  await drain()
  assert.deepEqual(oldFrames, [])
  assert.deepEqual(newFrames, [])
  oldWs.emit('CB:message', { tag: 'message', attrs: { id: 'late', from: 'old@s.whatsapp.net' } })
  hook.logger.debug({ attrs: { id: 'late', to: 'old@s.whatsapp.net' }, messageIds: ['late'] }, 'sending receipt for messages')
  newWs.emit('CB:message', { tag: 'message', attrs: { id: 'new', from: 'new@s.whatsapp.net' } })
  hook.logger.debug({ attrs: { id: 'new', to: 'new@s.whatsapp.net' }, messageIds: ['new'] }, 'sending receipt for messages')
  await drain()
  assert.deepEqual(oldFrames, [])
  assert.deepEqual(newFrames.map(frame => frame.attrs.id), ['new'])
  hook.close()
})

test('general ACK follows successful receipts with the original stanza attrs', async () => {
  const c = await setup({ kind: 'ok' })
  const cases = [
    [{ id: 'direct-inactive', from: 'peer@s.whatsapp.net', type: 'text', t: '1' }, 'inactive'],
    [{ id: 'direct-active', from: 'active@s.whatsapp.net', type: 'text', t: '1' }, undefined],
    [{ id: 'group-lid-media', from: '123@g.us', participant: '456@lid', type: 'media', t: '1' }, 'inactive'],
    [{ id: 'group-with-recipient', from: '123@g.us', participant: '456@lid', recipient: 'unexpected@lid', type: 'media', t: '1' }, 'inactive'],
    [{ id: 'own-lid', from: '002:3@s.whatsapp.net', recipient: '004@lid', type: 'image', t: '1' }, 'sender'],
    [{ id: 'own-pn', from: '002:3@s.whatsapp.net', recipient: '004@s.whatsapp.net', type: 'text', t: '1' }, 'sender'],
    [{ id: 'own-meta-ai', from: '002:3@s.whatsapp.net', recipient: '123@bot', type: 'text', t: '1' }, 'sender'],
    [{ id: 'peer-category', from: 'peer-category@s.whatsapp.net', category: 'peer', type: 'text', t: '1' }, 'peer_msg'],
  ]
  for (const [attrs, receiptType] of cases) {
    if (attrs.id === 'direct-active') c.ev.emit('connection.update', { isOnline: true })
    if (attrs.id === 'group-lid-media') c.ev.emit('connection.update', { isOnline: false })
    c.emit(attrs)
    await drain()
    const sent = c.frames.splice(0)
    assert.equal(sent[0]?.tag, 'receipt', attrs.id)
    assert.equal(sent[0]?.attrs.type, receiptType, attrs.id)
    assert.equal(sent[1]?.tag, 'ack', attrs.id)
    assert.equal(sent[1]?.attrs.class, 'message', attrs.id)
    assert.equal(sent[1]?.attrs.to, attrs.from, attrs.id)
    assert.equal(sent[1]?.attrs.id, attrs.id, attrs.id)
    assert.equal(sent[1]?.attrs.type, attrs.type, attrs.id)
    assert.equal(sent[1]?.attrs.participant, attrs.participant, attrs.id)
    assert.equal(sent[1]?.attrs.recipient, attrs.recipient, attrs.id)
    assert.equal(sent.length, 2, attrs.id)
  }
  assert.equal(c.generalResults.length, cases.length - 1) // malformed LID sender ACK uses the existing counter
  assert.deepEqual(c.lidResults, [false])
  c.hook.close()
})

test('the decoded chat keeps group recipient and own Meta AI receipts matched', async () => {
  const inputs = [
    { id: 'group-recipient-chat', from: '123@g.us', participant: '456@lid', recipient: 'unexpected@lid', type: 'media', t: '1' },
    { id: 'own-meta-chat', from: '002:3@s.whatsapp.net', recipient: '123@bot', type: 'text', t: '1' },
  ]
  async function run(implementation) {
    const c = await setup({ kind: 'ok', implementation })
    for (const attrs of inputs) c.emit(attrs)
    await wait()
    const acks = c.frames.filter(frame => frame.tag === 'ack' && frame.attrs.class === 'message')
      .map(frame => [frame.attrs.id, frame.attrs.to])
    c.hook.close()
    return acks
  }
  const expected = [['group-recipient-chat', '123@g.us'], ['own-meta-chat', '002:3@s.whatsapp.net']]
  assert.deepEqual(await run(protectUndecryptableAck), expected)

  const wrongRecipientWins = compileBlock(code => code.replace(/const chatOf = attrs => \{[\s\S]*?\n  \}/, 'const chatOf = attrs => attrs?.recipient || attrs?.from'))
  const mutated = await run(wrongRecipientWins)
  assert.throws(() => assert.deepEqual(mutated, expected))
})

test('unavailable with an enc child that decrypts still gets the general ACK', async () => {
  async function run(implementation) {
    const c = await setup({ kind: 'ok', implementation })
    c.ws.emit('CB:message', {
      tag: 'message', attrs: { id: 'unavailable-and-enc', from: 'peer@s.whatsapp.net', type: 'text', t: '1' },
      content: [
        { tag: 'unavailable', attrs: {} },
        { tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from([0]) },
      ],
    })
    await wait()
    const wire = c.frames.map(frame => [frame.tag, frame.attrs.class])
    c.hook.close()
    return wire
  }
  const expected = [['receipt', undefined], ['ack', 'message']]
  assert.deepEqual(await run(protectUndecryptableAck), expected)
  const oldUnavailableFilter = compileBlock(code => code.replace(
    '(!hasEnc && children.some(child => child?.tag === \'unavailable\'))',
    'children.some(child => child?.tag === \'unavailable\')',
  ))
  const mutated = await run(oldUnavailableFilter)
  assert.throws(() => assert.deepEqual(mutated, expected))
})

test('600+ offline stanzas retained before the first receipt all get ACKs', async () => {
  const count = 601
  async function run(implementation) {
    const c = await setup({ kind: 'ok', buffer: true, implementation })
    for (let i = 0; i < count; i++) {
      c.emit({ id: `offline-${i}`, from: `peer-${i}@s.whatsapp.net`, type: 'text', t: '1', offline: '1' })
    }
    c.flush()
    const deadline = Date.now() + 3000
    let acks = []
    while (acks.length < count && Date.now() < deadline) {
      await delay(10)
      acks = c.frames.filter(frame => frame.tag === 'ack' && frame.attrs.class === 'message')
    }
    const receipts = c.frames.filter(frame => frame.tag === 'receipt')
    const result = { ackIds: acks.map(frame => frame.attrs.id), receiptCount: receipts.length }
    c.hook.close()
    return result
  }
  const expected = { ackIds: Array.from({ length: count }, (_, i) => `offline-${i}`), receiptCount: count }
  assert.deepEqual(await run(protectUndecryptableAck), expected)
  const oldLimit = compileBlock(code => code.replace('const maxRemembered = 10000', 'const maxRemembered = 500'))
  const mutated = await run(oldLimit)
  assert.throws(() => assert.deepEqual(mutated, expected))
})

test('a rejected general ACK releases id plus chat for redelivery', async () => {
  async function run(implementation) {
    const c = await setup({ kind: 'ok', rejectAck: true, implementation })
    const attrs = { id: 'retry-general-ack', from: 'peer@s.whatsapp.net', type: 'text', t: '1' }
    c.emit(attrs)
    await wait()
    c.setRejectAckCount(0)
    c.emit(attrs)
    await wait()
    const result = { tags: c.frames.map(frame => frame.tag), reports: [...c.generalResults] }
    c.hook.close()
    return result
  }
  const expected = { tags: ['receipt', 'receipt', 'ack'], reports: [true, false] }
  assert.deepEqual(await run(protectUndecryptableAck), expected)
  const stuckPending = compileBlock(code => code.replace('releasePending()\n      reportResult(true)', 'reportResult(true)'))
  const mutated = await run(stuckPending)
  assert.throws(() => assert.deepEqual(mutated, expected))
})

test('same message id in different chats gets a separate original ACK for each chat', async () => {
  async function run(implementation) {
    const c = await setup({ kind: 'ok', implementation })
    c.emit({ id: 'shared-id', from: 'one@s.whatsapp.net', type: 'text', t: '1' })
    c.emit({ id: 'shared-id', from: 'two@s.whatsapp.net', type: 'text', t: '1' })
    await wait()
    const acks = c.frames.filter(frame => frame.tag === 'ack' && frame.attrs.class === 'message')
      .map(frame => [frame.attrs.id, frame.attrs.to])
    c.hook.close()
    return acks
  }
  const expected = [['shared-id', 'one@s.whatsapp.net'], ['shared-id', 'two@s.whatsapp.net']]
  assert.deepEqual(await run(protectUndecryptableAck), expected)
  const idOnlyDedup = compileBlock(code => code.replace('dedupKey = JSON.stringify([attrs.id, chat])', 'dedupKey = attrs.id'))
  const mutated = await run(idOnlyDedup)
  assert.throws(() => assert.deepEqual(mutated, expected))
})

test('successful offline-queued messages are acknowledged after their receipt', async () => {
  const c = await setup({ kind: 'ok' })
  const attrs = { id: 'queued-success', from: '123@g.us', participant: '456@lid', type: 'media', t: '1', offline: '1' }
  const delivered = []
  c.ev.on('messages.upsert', ({ messages, type }) => delivered.push([messages[0]?.key?.id, type]))
  c.emit(attrs)
  await wait()
  assert.deepEqual(c.frames.map(frame => frame.tag), ['receipt', 'ack'])
  assert.deepEqual({ ...c.frames[1].attrs }, {
    id: attrs.id, to: attrs.from, class: 'message', participant: attrs.participant, type: 'media',
  })
  assert.deepEqual(delivered, [[attrs.id, 'append']])
  c.hook.close()
})

test('a repeated success receipt for the same id produces one original ACK', async () => {
  const c = await setup({ kind: 'ok' })
  const attrs = { id: 'one-general-ack', from: 'peer@s.whatsapp.net', type: 'text', t: '1' }
  c.emit(attrs)
  await drain()
  c.hook.logger.debug({ attrs: { id: attrs.id, to: attrs.from, type: 'inactive' }, messageIds: [attrs.id] }, 'sending receipt for messages')
  await drain()
  assert.deepEqual(c.frames.map(frame => frame.tag), ['receipt', 'ack'])
  assert.deepEqual(c.generalResults, [false])
  c.hook.close()
})

test('general ACK switch is independent of LID and undecryptable ACK switches', async () => {
  const c = await setup({ kind: 'ok', env: { WA_GENERAL_ACK: '0' } })
  c.emit({ id: 'general-off', from: 'peer@s.whatsapp.net', type: 'text', t: '1' })
  await drain()
  assert.deepEqual(c.frames.map(frame => frame.tag), ['receipt'])
  c.emit(ownLid)
  await drain()
  assert.deepEqual(c.frames.splice(0).map(frame => frame.tag), ['receipt', 'receipt', 'ack'])
  c.setDecrypt('fail')
  c.emit({ id: 'retry-still-on', from: 'peer@s.whatsapp.net', type: 'text', t: '1' })
  await wait()
  assert.deepEqual(c.frames.map(frame => [frame.tag, frame.attrs.error]), [['receipt', undefined], ['ack', '500']])
  c.hook.close()
})

test('unavailable and status stanzas receive no second general message ACK', async () => {
  const c = await setup({ kind: 'ok' })
  c.ws.emit('CB:message', {
    tag: 'message', attrs: { id: 'unavailable-once', from: 'peer@s.whatsapp.net', type: 'text', t: '1' },
    content: [{ tag: 'unavailable', attrs: {} }],
  })
  await drain()
  assert.deepEqual(c.frames.map(frame => [frame.tag, frame.attrs.class, frame.attrs.error]), [['ack', 'message', undefined]])
  c.frames.splice(0)
  c.emit({ id: 'status-no-second-ack', from: 'status@broadcast', participant: '001@s.whatsapp.net', type: 'media', t: '1' })
  await drain()
  assert.equal(c.frames.filter(frame => frame.tag === 'ack' && frame.attrs.class === 'message').length, 0)
  c.hook.close()
})

test('msmsg stanzas keep Baileys own ACK without a duplicate', async () => {
  const c = await setup({ kind: 'ok' })
  c.ws.emit('CB:message', {
    tag: 'message', attrs: { id: 'msmsg-once', from: 'peer@s.whatsapp.net', type: 'media', t: '1' },
    content: [{ tag: 'enc', attrs: { type: 'msmsg' }, content: Buffer.from([0]) }],
  })
  await drain()
  assert.deepEqual(c.frames.map(frame => [frame.tag, frame.attrs.class, frame.attrs.error]), [['ack', 'message', undefined]])
  c.hook.close()
})

test('rejected general ACKs are contained and counted without message data', async () => {
  const c = await setup({ kind: 'ok', rejectAck: true })
  c.emit({ id: 'reject-general', from: 'peer@s.whatsapp.net', type: 'media', t: '1' })
  await wait()
  assert.deepEqual(c.frames.map(frame => frame.tag), ['receipt'])
  assert.deepEqual(c.generalResults, [true])
  c.hook.close()
})

test('mutating away the general receipt ACK makes the wire assertion fail', async () => {
  const run = async implementation => {
    const ws = new EventEmitter()
    const frames = []
    const base = { info() {}, debug() {}, child() { return this } }
    const hook = implementation(base, { env: { WA_GENERAL_ACK: '1' } })
    hook.setSocket({ ws, sendMessageAck: async node => frames.push(node) })
    ws.emit('CB:message', { tag: 'message', attrs: { id: 'mutant', from: 'peer@s.whatsapp.net', type: 'media' }, content: [] })
    hook.logger.child({}).debug({ attrs: { id: 'mutant', to: 'peer@s.whatsapp.net' }, messageIds: ['mutant'] }, 'sending receipt for messages')
    await drain()
    hook.close()
    return frames
  }
  const compile = code => new Function(`${code}\nreturn protectUndecryptableAck`)()
  const expected = [{ tag: 'message', attrs: { id: 'mutant', from: 'peer@s.whatsapp.net', type: 'media' } }]
  assert.deepEqual(await run(protectUndecryptableAck), expected)
  const mutant = compile(block.replace(
    'if (original) ack(original.attrs, undefined, isLidSender ? reportLid : reportGeneral, original.chat, original.content)',
    'void 0',
  ))
  const mutatedFrames = await run(mutant)
  assert.throws(() => assert.deepEqual(mutatedFrames, expected))
})

test('the receipt log wording is pinned and a changed runtime log is non-fatal', async () => {
  const sendSource = readFileSync(sender, 'utf8')
  assert.match(sendSource, /logger\.debug\(\{ attrs: node\.attrs, messageIds \}, 'sending receipt for messages'\);\s*await sendNode\(node\)/)
  const base = { debug() {}, info() {}, child() { return this } }
  const hook = protectUndecryptableAck(base)
  hook.setSocket({ ws: new EventEmitter(), sendMessageAck: async () => { throw new Error('must not run') } })
  assert.doesNotThrow(() => hook.logger.debug({ attrs: { id: 'changed-log', to: 'peer@s.whatsapp.net' }, messageIds: ['changed-log'] }, 'receipt log wording changed'))
  hook.close()
})

const replaceRequired = (code, before, after) => {
  assert.ok(code.includes(before), `mutation target missing: ${before}`)
  return code.replace(before, after)
}

test('complete wire ACK attrs match real Baileys sendMessageAck on every original, including unavailable + enc', async () => {
  async function check(implementation) {
    const c = await setup({ kind: 'ok', implementation })
    try {
      const inputs = [
        { id: 'wire-private', from: 'peer@s.whatsapp.net', type: 'text', t: '1' },
        { id: 'wire-group', from: '123@g.us', participant: '456@lid', type: 'media', t: '1' },
        { ...ownLid, id: 'wire-own-lid' },
        { ...ownLid, id: 'wire-own-pn', recipient: '004@s.whatsapp.net' },
        { id: 'wire-unavailable', from: '123@g.us', participant: '456@lid', recipient: 'extra@lid', type: 'media', t: '1' },
      ]
      for (const attrs of inputs) {
        const unavailable = attrs.id === 'wire-unavailable'
        const node = {
          tag: 'message', attrs,
          content: [
            ...(unavailable ? [{ tag: 'unavailable', attrs: {} }] : []),
            { tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from([0]) },
          ],
        }
        c.ws.emit('CB:message', node)
        await drain()
        const actual = c.frames.splice(0)
        assert.deepEqual(actual.map(frame => frame.tag), ['receipt', 'ack'])
        // Reference is the installed implementation, on the full original node.
        await c.receiver.sendMessageAck(node)
        const reference = c.frames.splice(0)
        assert.equal(reference.length, 1)
        assert.equal(reference[0].tag, 'ack')
        assert.equal(reference[0].attrs.from, unavailable ? '002@s.whatsapp.net' : undefined)
        // Compare the entire object: id, to, class, participant, recipient, type,
        // from, their absence, and any unexpected extra attribute all matter.
        assert.deepEqual(actual[1].attrs, reference[0].attrs, attrs.id)
      }
    } finally { c.hook.close() }
  }
  await check(protectUndecryptableAck)
  for (const [before, after] of [
    ["{ content: [{ tag: 'unavailable', attrs: {} }] }", '{}'],
    ['original.chat, original.content)', 'original.chat)'],
  ]) {
    const mutant = compileBlock(code => replaceRequired(code, before, after))
    await assert.rejects(check(mutant), { code: 'ERR_ASSERTION', message: /wire-unavailable/ })
  }
})

for (const firstUnavailable of [true, false]) {
  test(`redelivery ${firstUnavailable ? 'unavailable + enc -> enc' : 'enc -> unavailable + enc'} ACK matches the stored stanza`, async () => {
    async function check(implementation) {
      const c = await setup({ implementation })
      const upserts = []
      const stored = []
      c.ev.on('messages.upsert', ({ messages }) => {
        upserts.push(...messages)
        stored.push(...messages.filter(msg => msg.message?.conversation))
      })
      const node = (unavailable, t) => ({
        tag: 'message',
        attrs: { id: 'marker-redelivery', from: '123@g.us', participant: '456@lid', recipient: 'extra@lid', type: 'media', t },
        content: [
          ...(unavailable ? [{ tag: 'unavailable', attrs: {} }] : []),
          { tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from([0]) },
        ],
      })
      try {
        c.ws.emit('CB:message', node(firstUnavailable, '1'))
        await drain()
        assert.equal(upserts.length, 1)
        assert.equal(upserts[0].messageStubType, proto.WebMessageInfo.StubType.CIPHERTEXT)
        assert.deepEqual(stored, [])
        assert.deepEqual(c.frames.splice(0).map(frame => [frame.tag, frame.attrs.error]),
          firstUnavailable ? [] : [['receipt', undefined], ['ack', '500']])
        assert.deepEqual(c.generalResults, [])

        const redelivery = node(!firstUnavailable, '2')
        c.setDecrypt()
        c.ws.emit('CB:message', redelivery)
        await drain()
        assert.equal(upserts.length, 2)
        assert.deepEqual(stored.map(msg => [msg.key.id, msg.key.remoteJid, Number(msg.messageTimestamp), msg.message.conversation]),
          [[redelivery.attrs.id, redelivery.attrs.from, Number(redelivery.attrs.t), 'redelivered text']])
        const actual = c.frames.splice(0)
        assert.deepEqual(actual.map(frame => frame.tag), ['receipt', 'ack'])
        assert.deepEqual(c.generalResults, [false])
        assert.deepEqual(c.results, firstUnavailable ? [] : [false])
        // Use the full node that produced the stored message as the oracle.
        await c.receiver.sendMessageAck(redelivery)
        const reference = c.frames.splice(0)
        assert.equal(reference.length, 1)
        assert.equal(reference[0].tag, 'ack')
        assert.equal(reference[0].attrs.from, firstUnavailable ? undefined : '002@s.whatsapp.net')
        assert.deepEqual(actual[1].attrs, reference[0].attrs, 'redelivery ACK must use the latest unavailable marker')
      } finally { c.hook.close() }
    }
    await check(protectUndecryptableAck)
    const staleMarker = compileBlock(code => replaceRequired(code,
      "entry.content = children.some(child => child?.tag === 'unavailable') ? [{ tag: 'unavailable', attrs: {} }] : undefined",
      'void 0'))
    await assert.rejects(check(staleMarker), { code: 'ERR_ASSERTION', message: /redelivery ACK must use the latest unavailable marker/ })
  })
}

test('identical stanzas keep one ACK with complete attrs before and after the first receipt', async () => {
  for (const unavailable of [false, true]) {
    const c = await setup({ kind: 'ok' })
    const stored = []
    c.ev.on('messages.upsert', ({ messages }) => stored.push(...messages))
    const node = {
      tag: 'message',
      attrs: { id: 'identical-marker', from: '123@g.us', participant: '456@lid', recipient: 'extra@lid', type: 'media', t: '1' },
      content: [
        ...(unavailable ? [{ tag: 'unavailable', attrs: {} }] : []),
        { tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from([0]) },
      ],
    }
    try {
      c.ws.emit('CB:message', node)
      c.ws.emit('CB:message', node)
      await drain()
      c.ws.emit('CB:message', node)
      await drain()
      assert.deepEqual(stored.map(msg => [msg.key.id, msg.message.conversation]),
        Array.from({ length: 3 }, () => [node.attrs.id, 'redelivered text']))
      assert.equal(c.frames.filter(frame => frame.tag === 'receipt').length, 3)
      const actual = c.frames.splice(0).filter(frame => frame.tag === 'ack')
      assert.equal(actual.length, 1)
      assert.deepEqual(c.generalResults, [false])
      assert.deepEqual(c.results, [])
      await c.receiver.sendMessageAck(node)
      assert.equal(c.frames.length, 1)
      assert.equal(c.frames[0].tag, 'ack')
      assert.deepEqual(actual[0].attrs, c.frames[0].attrs)
    } finally { c.hook.close() }
  }
})

test('a receipt rejected on connection close cannot ACK; unreadable state and open timeout retain compatibility', async () => {
  async function check(implementation) {
    // current() deliberately checks identity only. The ACK microtask itself
    // must read isOpen after sendNode has changed it and rejected the receipt.
    for (const receiptFailure of ['closed', 'timeout']) {
      const c = await setup({ kind: 'ok', implementation, receiptFailure, current: () => true })
      const upserts = []
      c.ev.on('messages.upsert', event => upserts.push(event))
      try {
        c.emit({ id: `failed-receipt-${receiptFailure}`, from: 'peer@s.whatsapp.net', type: 'media', t: '1' })
        await drain()
        assert.deepEqual(upserts, [])
        assert.equal(c.ws.isOpen, receiptFailure !== 'closed')
        assert.deepEqual(c.attempts.map(frame => frame.tag), receiptFailure === 'closed' ? ['receipt'] : ['receipt', 'ack'])
        assert.deepEqual(c.frames.map(frame => frame.tag), receiptFailure === 'closed' ? [] : ['ack'])
        assert.deepEqual(c.generalResults, receiptFailure === 'closed' ? [] : [false])
      } finally { c.hook.close() }
    }
    for (const state of ['absent', 'throws']) {
      const c = await setup({ kind: 'ok', implementation, current: () => true })
      try {
        if (state === 'absent') delete c.ws.isOpen
        else Object.defineProperty(c.ws, 'isOpen', { get() { throw Error('unreadable state') } })
        c.emit({ id: `state-${state}`, from: 'peer@s.whatsapp.net', type: 'text', t: '1' })
        await drain()
        assert.deepEqual(c.frames.map(frame => frame.tag), ['receipt', 'ack'])
        assert.deepEqual(c.generalResults, [false])
      } finally { c.hook.close() }
    }
  }
  await check(protectUndecryptableAck)
  for (const [before, after] of [
    ['isOpen = target.ws?.isOpen', 'isOpen = undefined'],
    ['isOpen !== undefined && isOpen !== true', 'isOpen !== true'],
  ]) {
    const mutant = compileBlock(code => replaceRequired(code, before, after))
    await assert.rejects(check(mutant), { code: 'ERR_ASSERTION' })
  }
})

test('pending eviction counts originals, logs no identifiers and reaches the real heartbeat across sockets', async () => {
  const payloadStart = source.indexOf('function heartbeatPayload() {')
  const payloadEnd = source.indexOf('\nfunction writeInitialHeartbeat()', payloadStart)
  assert.ok(payloadStart > 0 && payloadEnd > payloadStart)
  const payload = source.slice(payloadStart, payloadEnd)
  const heartbeatStart = source.indexOf('  // Heartbeat: touch a file periodically.')
  const heartbeatEnd = source.indexOf('  // Audit rotation + retention', heartbeatStart)
  assert.ok(heartbeatStart > 0 && heartbeatEnd > heartbeatStart)
  const heartbeat = source.slice(heartbeatStart, heartbeatEnd)
  async function check(code) {
    const logs = []
    let tick, snapshot
    const context = {
      inboundHealth: () => ({ inboundReal1h: 7 }),
      logger: { warn: (fields, message) => logs.push({ fields, message }) },
      setInterval(fn) { tick = fn },
      fs: {
        writeFile(_path, data, _options, done) { snapshot = JSON.parse(data); done(null) },
        rename(_from, _to, done) { done(null) },
      },
      process: { pid: 7 }, HEARTBEAT_FILE: '/synthetic/heartbeat', HEARTBEAT_INTERVAL_MS: 10000,
      signalSince: '2026-01-01T00:00:00.000Z', pruneRings() {},
      _recomputeDaemonState() {},
      connected: true, daemonState: 'CONNECTED', offlineGuard: null, forcedFlushesTotal: 0,
      pauseExpiry: () => 0, servicePaused: false, loggedOutDormant: false,
      undecryptableAcksTotal: 3, undecryptableAcksFailed: 1,
      lidSenderAcksTotal: 5, lidSenderAcksFailed: 2,
      generalMessageAcksTotal: 9, generalMessageAcksFailed: 4,
      offlineNodesSeen: 0, lastOfflineProgressAt: null,
      messageStore: new Map(), jidToFile: new Map(), recentReconnects: [], recentSuccessfulSends: [],
    }
    // Execute the unmodified heartbeat callback with recording fs/timers; this
    // proves the serialized file gets the new field, not just a health getter.
    const implementation = new Function('context', `with (context) { ${code}\n${payload}\n${heartbeat}\nreturn protectUndecryptableAck }`)(context)
    const readHeartbeat = () => { tick(); return snapshot }
    assert.equal(readHeartbeat().generalAckPendingEvicted, 0)
    const c = await setup({ kind: 'ok', buffer: true, implementation, maxPendingOriginals: 2 })
    const upserts = []
    c.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
    const input = (id, from = 'peer@s.whatsapp.net') => ({ id, from, type: 'text', t: '1', offline: '1' })
    try {
      // One evicted map record contains two originals with the same ID in
      // distinct chats. Count both, while all four messages still reach upsert.
      for (const attrs of [input('shared', 'one@s.whatsapp.net'), input('shared', 'two@s.whatsapp.net'), input('b'), input('c')]) c.emit(attrs)
      c.flush()
      await drain()
      assert.equal(upserts.length, 4)
      assert.deepEqual(c.frames.filter(frame => frame.tag === 'ack').map(frame => frame.attrs.id), ['b', 'c'])
      assert.equal(readHeartbeat().generalAckPendingEvicted, 2)
      // Evict an already acknowledged redelivery: it is not a lost pending ACK.
      for (const attrs of [input('b'), input('d'), input('e')]) c.emit(attrs)
      c.flush()
      await drain()
      assert.equal(upserts.length, 7)
      assert.deepEqual(c.frames.filter(frame => frame.tag === 'ack').map(frame => frame.attrs.id), ['b', 'c', 'd', 'e'])
      const health = readHeartbeat()
      assert.equal(health.generalAckPendingEvicted, 2)
      assert.deepEqual([
        health.inboundReal1h, health.undecryptableAcksTotal, health.undecryptableAcksFailed,
        health.lidSenderAcksTotal, health.lidSenderAcksFailed, health.generalMessageAcksTotal, health.generalMessageAcksFailed,
      ], [7, 3, 1, 5, 2, 9, 4])
      assert.deepEqual(logs, [{ fields: { generalAckPendingEvicted: 2 }, message: 'General message ACK pending originals evicted' }])
    } finally { c.hook.close() }
    assert.equal(readHeartbeat().generalAckPendingEvicted, 2)
    const replacement = await setup({ kind: 'ok', buffer: true, implementation, maxPendingOriginals: 1 })
    try {
      replacement.emit(input('replacement-first'))
      replacement.emit(input('replacement-next'))
      replacement.flush()
      await drain()
      assert.equal(readHeartbeat().generalAckPendingEvicted, 3)
      assert.deepEqual(logs, [2, 3].map(total => ({
        fields: { generalAckPendingEvicted: total }, message: 'General message ACK pending originals evicted',
      })))
    } finally { replacement.hook.close() }
  }
  await check(block)
  for (const [before, after] of [
    ['generalAckPendingEvicted += pending', 'void pending'],
    ['...originalInboundHealth(...args), generalAckPendingEvicted', '...originalInboundHealth(...args)'],
    ["logger.warn({ generalAckPendingEvicted }, 'General message ACK pending originals evicted')", 'void 0'],
    ['map === originals ? pendingLimit : maxRemembered', 'maxRemembered'],
  ]) {
    await assert.rejects(check(replaceRequired(block, before, after)), { code: 'ERR_ASSERTION' })
  }
})
