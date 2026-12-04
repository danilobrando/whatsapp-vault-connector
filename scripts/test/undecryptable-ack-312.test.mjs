import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync, realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import pino from 'pino'

// Load the installed 6.7.24 receiver with only its transport replaced.
// No socket, network or account is used.
const original = pathToFileURL(realpathSync(new URL('../node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js', import.meta.url)))
assert.equal(JSON.parse(readFileSync(new URL('../../package.json', original))).version, '6.7.24')
const source = readFileSync(new URL('../daemon.mjs', import.meta.url), 'utf8')
const block = /^\/\/ >>> undecryptable-ack\n([\s\S]*?)^\/\/ <<< undecryptable-ack$/m.exec(source)?.[1]
assert.ok(block, 'inline hook must exist')
const { protectUndecryptableAck } = new Function(`${block}\nreturn { protectUndecryptableAck }`)()
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL !== original.href) return next(specifier, context)
  if (specifier === './messages-send.js') return { shortCircuit: true, url: 'data:text/javascript,export const makeMessagesSocket = config => config.transport' }
  return next(specifier, context)
} })
const { makeMessagesRecvSocket } = await import(original.href)
const { makeMutex } = await import(new URL('../Utils/make-mutex.js', original))
const { proto } = await import(new URL('../../WAProto/index.js', original))

const wait = () => delay(80)
async function setup({ kind = 'fail', offline = false, maxMsgRetryCount = 5, env = {}, rejectAck = false, buffer = false } = {}) {
  const frames = []
  const results = []
  const ws = Object.assign(new EventEmitter(), { isOpen: true })
  const ev = Object.assign(new EventEmitter(), { buffer() {}, flush() {} })
  let canDecrypt = kind === 'ok'
  const placeholderResendCache = { get: () => true, set() {}, del() {} }
  let queued = []
  const base = {
    level: 'warn', child() { return this }, trace() {}, warn() {}, error() {}, fatal() {},
    info() {}, debug() {},
  }
  let receiver
  const hook = protectUndecryptableAck(base, { env, current: () => ws.isOpen, report: failed => results.push(failed) })
  const transport = {
    ws, ev, processingMutex: makeMutex(),
    authState: { creds: { me: { id: '002@s.whatsapp.net' }, account: {}, registrationId: 7 }, keys: { transaction: fn => fn() } },
    signalRepository: { async decryptMessage() {
      if (canDecrypt) return Buffer.concat([proto.Message.encode({ conversation: 'redelivered text' }).finish(), Buffer.from([1])])
      throw Error(kind === 'missing' ? 'Key used already or never filled' : 'synthetic decryption failure')
    } },
    onUnexpectedError(err) { throw err },
    async sendPeerDataOperationMessage() { return 'synthetic' },
    async sendNode(node) { if (rejectAck && node.tag === 'ack' && node.attrs.error === '500') throw Error('synthetic ACK failure'); frames.push(node) },
    async sendReceipt() {},
    async upsertMessage(msg) { ev.emit('messages.upsert', { messages: [msg], type: 'notify' }) },
  }
  receiver = makeMessagesRecvSocket({ logger: hook.logger, transport, placeholderResendCache, retryRequestDelayMs: 0, maxMsgRetryCount, shouldIgnoreJid: () => false })
  hook.setSocket(receiver)
  const attrs = { id: 'same-id', from: '000@g.us', participant: '001@s.whatsapp.net', type: 'text', t: '10000' }
  if (offline) attrs.offline = '1'
  const node = () => ({ tag: 'message', attrs, content: [{ tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from([0]) }] })
  const emit = () => { if (buffer) queued.push(node()); else ws.emit('CB:message', node()) }
  const flush = () => { for (const item of queued) ws.emit('CB:message', item); queued = [] }
  return { frames, results, ws, ev, hook, emit, flush, setDecrypt: () => { canDecrypt = true }, receiver }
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

test('missing keys, unavailable and successful decrypt do not get a 500 ACK', async () => {
  for (const kind of ['missing', 'ok']) {
    const c = await setup({ kind }); c.emit(); await wait()
    assert.deepEqual(c.frames.filter(f => f.attrs.error === '500'), [])
    if (kind === 'missing') assert.equal(c.frames[0]?.attrs.error, '487')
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
  hook.setSocket({ sendMessageAck: async (_node, code) => { sent.push(code) } })
  assert.equal(hook.logger.level, 'warn')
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
    pushDecryptFail() {}, isJidGroup: () => false,
    getSenderName: () => 'Sender', appendMessage: (_jid, _sender, text) => appended.push(text),
    ownJidBare: '', jidBare: jid => jid.split('@')[0], SENDER_NAME: 'Me',
    inboundRing: [], logger: { info() {}, error() {} },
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
  const noRetryAck = compile(block.replace('ack({ ...attrs })', 'void 0'))
  const noLimitAck = compile(block.replace('ack(attrs) }', 'void 0 }'))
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
  assert.match(connect, /connection === 'close'[\s\S]{0,300}?thisAckGuard\?\.close\(\)/)
  const retire = source.match(/function retireSocket\([\s\S]*?\n}/)[0]
  assert.match(retire, /undecryptableAckGuard\?\.close\(\)/)
  const retireCall = at('retireSocket(sock, offlineGuard)')
  assert.ok(retireCall < guard, 'retire the old guard before creating the new one')
})
