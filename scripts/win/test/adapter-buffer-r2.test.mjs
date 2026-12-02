import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import * as B from '../../node_modules/@whiskeysockets/baileys/lib/index.js'

const sourcePath = fileURLToPath(new URL('../lib/adapter.mjs', import.meta.url))
function clock() {
  let now = 100000, next = 0
  const jobs = new Map()
  return { Date: { now: () => now },
    setInterval(fn, ms) { jobs.set(++next, { fn, ms, at: now + ms, repeat: true }); return next },
    clearInterval(id) { jobs.delete(id) },
    setTimeout(fn, ms) { jobs.set(++next, { fn, at: now + ms }); return next },
    clearTimeout(id) { jobs.delete(id) },
    async advance(ms) {
      const end = now + ms
      while (true) {
        const pair = [...jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!pair) break
        const [id, j] = pair; now = j.at
        if (j.repeat) j.at += j.ms; else jobs.delete(id)
        j.fn(); await new Promise(r => setImmediate(r))
      }
      now = end
    },
  }
}
const message = id => ({ key: { remoteJid: '10001@s.whatsapp.net', id, fromMe: false }, messageTimestamp: 1, message: { conversation: 'synthetic ' + id } })
async function fixture() {
  const c = clock(); let sock; let ends = 0
  const makeWASocket = () => {
    sock = { ev: B.makeEventBuffer({ trace() {}, debug() {}, info() {}, warn() {}, error() {} }), ws: new EventEmitter(), end() { ends++; sock.ev.emit('connection.update', { connection: 'close' }) } }
    sock.ev.buffer()
    return sock
  }
  let src = fs.readFileSync(sourcePath, 'utf8').replace(/^import .*$/gm, '').replace('const require = createRequire(import.meta.url)', '')
  const start = src.indexOf('async function loadBaileys()'), end = src.indexOf('\nfunction tagged(', start)
  src = src.slice(0, start) + 'async function loadBaileys() { return deps }\n' + src.slice(end)
  src = src.replace("await import('../../atomic-auth-state.mjs')", 'authModule').replace(/^export /gm, '')
  if (process.env.R2_WIN_MUTANT === 'no-pmodel-drain') src = src.replace('sock.offlineBufferGuard?.flush()\n        return await toModel', 'return await toModel')
  const ctx = vm.createContext({ ...c, process: { env: {} }, console, Set, Map, fs: { mkdirSync() {} }, deps: { baileys: B, makeWASocket }, authModule: { useAtomicMultiFileAuthState: async () => ({ state: { creds: { me: { id: 'self@s.whatsapp.net' } } }, saveCreds() {} }) }, isAllowed: () => true })
  vm.runInContext(src + '\nglobalThis.create = createAdapter', ctx)
  const adapter = await ctx.create({ paths: { authDir: 'fixture' }, env: { WA_WEB_VERSION: '2.3000.1' } })
  return { c, adapter, getSock: () => sock, ends: () => ends }
}

test('drains buffered messages before building the Windows model', async () => {
  const f = await fixture()
  let result; const pending = f.adapter.fetchChats().then(v => { result = v })
  await new Promise(r => setImmediate(r))
  const sock = f.getSock()
  sock.ev.flush()
  sock.ev.emit('connection.update', { connection: 'open' })
  sock.ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [message('first')] })
  sock.ev.buffer(); sock.ev.emit('messages.upsert', { type: 'append', messages: [message('late')] })
  await f.c.advance(3100); await pending
  assert.equal(result[0].mensajes.length, 2)
  assert.equal(f.ends(), 1)
})

test('Windows cap drains within capture and timeout returns buffered data', async () => {
  const f = await fixture()
  let result, error; const pending = f.adapter.fetchChats().then(v => { result = v }, e => { error = e })
  await new Promise(r => setImmediate(r))
  const sock = f.getSock()
  await f.c.advance(100)
  sock.ev.emit('connection.update', { connection: 'open' })
  sock.ev.emit('messages.upsert', { type: 'append', messages: [message('held')] })
  await f.c.advance(9000)
  assert.equal(sock.ev.isBuffering(), false)
  await f.c.advance(21000); await pending
  assert.equal(error, undefined)
  assert.equal(result[0].mensajes.length, 1)
})

test('drains buffered chats before building Windows inventory', async () => {
  const f = await fixture()
  let result; const pending = f.adapter.fetchChatInventory().then(v => { result = v })
  await new Promise(r => setImmediate(r))
  const sock = f.getSock()
  sock.ev.flush()
  sock.ev.emit('connection.update', { connection: 'open' })
  sock.ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [message('first')] })
  sock.ev.buffer()
  sock.ev.emit('messages.upsert', { type: 'append', messages: [{ ...message('second'), key: { ...message('second').key, remoteJid: '10002@s.whatsapp.net' } }] })
  await f.c.advance(3100); await pending
  assert.equal(result.length, 2)
  assert.equal(f.ends(), 1)
})
