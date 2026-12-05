import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bufferUrl = pathToFileURL(path.join(scripts, 'node_modules/@whiskeysockets/baileys/lib/index.js')).href
const skip = fs.existsSync(fileURLToPath(bufferUrl)) ? false : 'scripts/node_modules not installed'
const fakeBaileys = `
import { makeEventBuffer } from '${bufferUrl}'
import { EventEmitter } from 'node:events'
export const DisconnectReason = { loggedOut: 401 }
export const isJidGroup = () => false
export const isJidStatusBroadcast = () => false
export const isJidNewsletter = () => false
export const initAuthCreds = () => ({ registered: true, me: { id: 'self@s.whatsapp.net' } })
export const BufferJSON = { replacer: (_k, v) => v, reviver: (_k, v) => v }
export const proto = { Message: { AppStateSyncKeyData: { fromObject: x => x } } }
export const useMultiFileAuthState = async () => ({ state: { creds: initAuthCreds() }, saveCreds: async () => {} })
export const fetchLatestBaileysVersion = async () => ({ version: [2, 3000, 1] })
let serial = 0
const evs = []
const msg = (id) => ({ key: { id, remoteJid: '10001@s.whatsapp.net', fromMe: false }, message: { conversation: 'synthetic ' + id }, messageTimestamp: 1, pushName: 'Fixture' })
function makeWASocket({ logger }) {
  const n = ++serial
  // The REAL buffer: its ev is a facade, not an EventEmitter.
  const ev = makeEventBuffer({ debug() {}, trace() {}, info() {}, warn() {}, error() {} })
  evs.push(ev)
  const ws = Object.assign(new EventEmitter(), { isOpen: true })
  const sock = { ev, ws, user: { id: 'self@s.whatsapp.net' }, end() {}, async sendMessageAck() {
    if (n === 2) throw Error('synthetic write failure')
  } }
  setTimeout(() => {
    ev.emit('connection.update', { connection: 'open' })
    const original = { id: 'ack-fixture-' + n, from: 'self:2@s.whatsapp.net', recipient: 'fixture@lid' }
    ws.emit('CB:message', { tag: 'message', attrs: original })
    logger.debug({ attrs: { id: original.id, type: 'sender', to: original.recipient }, messageIds: [original.id] }, 'sending receipt for messages')
    ev.buffer()
    if (n === 1) {
      ev.emit('messaging-history.set', { chats: [], contacts: [], messages: Array.from({ length: 201 }, (_, i) => msg('id' + i)), syncType: 2 })
      setTimeout(() => {
        ev.flush()
        ev.buffer()
        ev.emit('messages.upsert', { messages: Array.from({ length: 201 }, (_, i) => msg('id' + i)), type: 'notify' })
        ev.flush()
        ev.buffer()
        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } })
        setTimeout(() => { ev.buffer(); ev.emit('messages.upsert', { messages: [msg('late-old')], type: 'notify' }) }, 80)
      }, 60)
    } else if (n === 2) {
      ev.emit('messages.upsert', { messages: [msg('second')], type: 'notify' })
      setTimeout(() => ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } }), 80)
    } else {
      ev.emit('messages.upsert', { messages: [msg('third')], type: 'notify' })
      // A stale event from the first, retired socket must change nothing.
      evs[0].emit('connection.update', { connection: 'open' })
      setTimeout(() => {
        process.kill(process.pid, 'SIGTERM')
        setTimeout(() => { ev.buffer(); ev.emit('messages.upsert', { messages: [msg('during-term')], type: 'notify' }) }, 80)
      }, 80)
    }
  }, 20)
  return sock
}
export { makeWASocket }
export default { makeWASocket }
`

test('daemon consumers persist 201 IDs once, two reconnects, closing work and SIGTERM work', { timeout: 30000, skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-r2-'))
  const install = path.join(dir, 'scripts')
  fs.mkdirSync(path.join(install, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(install, 'logs'), { recursive: true })
  fs.mkdirSync(path.join(install, 'baileys_auth'), { recursive: true })
  fs.writeFileSync(path.join(install, '.media_config.json'), JSON.stringify({ humanSend: false, readBeforeReply: false }), { mode: 0o600 })
  for (const name of ['daemon.mjs', 'atomic-auth-state.mjs', 'lib/baileys-compat.mjs', 'lib/auth-version-backup.mjs', 'lib/human-send.mjs']) {
    if (name !== 'daemon.mjs') fs.copyFileSync(path.join(scripts, name), path.join(install, name))
  }
  let daemonSource = fs.readFileSync(path.join(scripts, 'daemon.mjs'), 'utf8')
  daemonSource = daemonSource.replace('const HEARTBEAT_INTERVAL_MS = 10_000', 'const HEARTBEAT_INTERVAL_MS = 100')
  if (process.env.R2_MUTANT === 'no-consumer') daemonSource = daemonSource.replace('    let appended = 0\n', '    return 0\n    let appended = 0\n')
  if (process.env.R2_MUTANT === 'no-dedup') daemonSource = daemonSource.replace('if (!msgId || isProcessed(jid, msgId)) continue', 'if (!msgId) continue')
  if (process.env.R2_MUTANT === 'no-grace') daemonSource = daemonSource.replace('  const timer = setTimeout(finish, 10_000)', '  const timer = setTimeout(finish, 0)')
  if (process.env.R2_MUTANT === 'limit-200') daemonSource = daemonSource.replaceAll('2000', '200')
  fs.writeFileSync(path.join(install, 'daemon.mjs'), daemonSource)
  fs.writeFileSync(path.join(install, 'package.json'), '{"type":"module"}')
  fs.symlinkSync(path.join(scripts, 'node_modules'), path.join(install, 'node_modules'), 'dir')
  const loader = path.join(dir, 'loader.mjs')
  fs.writeFileSync(loader, `export async function resolve(specifier, context, nextResolve) {\n  if (specifier === '@whiskeysockets/baileys') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(fakeBaileys)}), shortCircuit: true }\n  return nextResolve(specifier, context)\n}`)
  const env = { ...process.env, VAULT_ROOT: dir, WA_INBOX_PATH: path.join(dir, 'inbox'), WA_SOCKET_PATH: path.join(dir, 'daemon.sock'), WA_LEGACY_SOCKET_PATH: path.join(dir, 'legacy.sock'), WA_WEB_VERSION: '2.3000.1', WA_LID_SENDER_ACK: '1' }
  const child = spawn(process.execPath, ['--experimental-loader', loader, path.join(install, 'daemon.mjs')], { cwd: install, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', d => { stderr += d })
  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('daemon timed out: ' + stderr)) }, 20000)
      child.on('exit', code => { clearTimeout(timer); resolve(code) })
    })
    assert.equal(code, 0, stderr)
    const log = fs.readFileSync(path.join(install, 'logs/daemon.log'), 'utf8')
    assert.equal((log.match(/Connected to WhatsApp/g) || []).length, 3)
    assert.doesNotMatch(log, /is not a function/)
    const ackLogs = log.split('\n').filter(line => line.includes('LID sender message ACK result'))
    assert.doesNotMatch(ackLogs.join('\n'), /ack-fixture-|@lid|@s\.whatsapp\.net/)
    assert.deepEqual(ackLogs.map(line => {
      const { lidSenderAcksTotal, lidSenderAcksFailed } = JSON.parse(line)
      return [lidSenderAcksTotal, lidSenderAcksFailed]
    }), [[1, 0], [2, 1], [3, 1]])
    const health = JSON.parse(fs.readFileSync(path.join(install, '.daemon_heartbeat'), 'utf8'))
    assert.deepEqual([health.lidSenderAcksTotal, health.lidSenderAcksFailed], [3, 1])
    const files = fs.readdirSync(path.join(dir, 'inbox')).filter(f => f.endsWith('.md'))
    assert.equal(files.length, 1)
    const content = fs.readFileSync(path.join(dir, 'inbox', files[0]), 'utf8')
    assert.match(content, /message_count: 205/)
    const ids = JSON.parse(fs.readFileSync(path.join(install, '.daemon_state.json'), 'utf8')).processedIds['10001@s.whatsapp.net']
    assert.equal(ids.length, 205)
    assert.equal(new Set(ids).size, 205)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
