import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')

async function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-descifrado-r3-'))
  const install = path.join(dir, 'scripts')
  fs.mkdirSync(path.join(install, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(install, 'logs'))
  fs.mkdirSync(path.join(install, 'baileys_auth'))
  fs.mkdirSync(path.join(dir, 'inbox'))
  fs.writeFileSync(path.join(install, '.media_config.json'), JSON.stringify({ humanSend: false, readBeforeReply: false }), { mode: 0o600 })
  for (const f of ['atomic-auth-state.mjs', 'lib/baileys-compat.mjs', 'lib/auth-version-backup.mjs', 'lib/human-send.mjs']) fs.copyFileSync(path.join(root, 'scripts', f), path.join(install, f))
  fs.symlinkSync(path.join(root, 'scripts/node_modules'), path.join(install, 'node_modules'), 'dir')
  let src = read('scripts/daemon.mjs')
  src = src.replace("const baileys = await import('@whiskeysockets/baileys')", "const baileys = { makeWASocket() {}, useMultiFileAuthState() {}, fetchLatestBaileysVersion() {}, DisconnectReason: { loggedOut: 401 }, isJidGroup() {}, isJidStatusBroadcast() {}, isJidNewsletter() {} }")
  src = src.replace("import pino from 'pino'", '')
  src = src.replace(/const logger = pino\(\{[\s\S]*?\n\}\)/, `const logger = { debug() {}, info() {}, warn() {}, error() {}, fatal() {} }`)
  src = src.replace("if (process.env.WA_DAEMON_IMPORT_ONLY !== '1') {", `export const __test = {
    setup({ connected: c = true, socket = null } = {}) { connected = c; sock = socket; daemonState = c ? 'CONNECTED' : 'DISCONNECTED'; decryptFailRing.splice(0); lastPreKeyRepairAt = 0; preKeyRepairBaseline = 0; preKeyRepairOutcome = null; connectionGeneration = 1; },
    push: (jid, reason) => pushDecryptFail(jid, crypto.randomUUID(), reason), // each call is a distinct message
    repair: maybeRepairPreKeys, health: inboundHealth,
    command: async cmd => { let response = ''; await handleIPCCommand(JSON.stringify(cmd), { write(v) { response += v } }); return JSON.parse(response) },
    async status() { let response = ''; await handleIPCCommand(JSON.stringify({ cmd: 'status' }), { write(v) { response += v } }); return JSON.parse(response) },
    load: loadState, save: saveState, getState: () => ({ lastPreKeyRepairAt, preKeyRepairBaseline, preKeyRepairBaselineStart, preKeyRepairOutcome }),
    setSocket(s, c = true, generation = connectionGeneration) { sock = s; connected = c; connectionGeneration = generation; },
  };
if (process.env.WA_DAEMON_IMPORT_ONLY !== '1') {`)
  fs.writeFileSync(path.join(install, 'daemon.mjs'), src)
  fs.writeFileSync(path.join(install, 'package.json'), '{"type":"module"}')
  fs.writeFileSync(path.join(install, 'lib/baileys-compat.mjs'), read('scripts/lib/baileys-compat.mjs'))
  const env = { WA_DAEMON_IMPORT_ONLY: process.env.WA_DAEMON_IMPORT_ONLY, WA_SOCKET_PATH: process.env.WA_SOCKET_PATH, WA_LEGACY_SOCKET_PATH: process.env.WA_LEGACY_SOCKET_PATH, VAULT_ROOT: process.env.VAULT_ROOT, WA_INBOX_PATH: process.env.WA_INBOX_PATH, WA_DECRYPT_GRACE_MS: process.env.WA_DECRYPT_GRACE_MS }
  process.env.WA_DAEMON_IMPORT_ONLY = '1'; process.env.WA_SOCKET_PATH = path.join(dir, 'daemon.sock'); process.env.WA_LEGACY_SOCKET_PATH = path.join(dir, 'legacy.sock'); process.env.VAULT_ROOT = dir; process.env.WA_INBOX_PATH = path.join(dir, 'inbox'); process.env.WA_DECRYPT_GRACE_MS = '0'
  const realTimeout = globalThis.setTimeout, realInterval = globalThis.setInterval
  globalThis.setTimeout = (...args) => { const timer = realTimeout(...args); timer.unref?.(); return timer }
  globalThis.setInterval = (...args) => { const timer = realInterval(...args); timer.unref?.(); return timer }
  try {
    const url = pathToFileURL(path.join(install, 'daemon.mjs')).href + `?t=${Date.now()}-${Math.random()}`
    const { __test } = await import(url)
    return { __test, dir, install, async restart() { const prev = process.env.WA_DAEMON_IMPORT_ONLY; process.env.WA_DAEMON_IMPORT_ONLY = '1'; try { return (await import(pathToFileURL(path.join(install, 'daemon.mjs')).href + `?t=${Math.random()}`)).__test } finally { if (prev === undefined) delete process.env.WA_DAEMON_IMPORT_ONLY; else process.env.WA_DAEMON_IMPORT_ONLY = prev } } }
  } finally {
    globalThis.setTimeout = realTimeout; globalThis.setInterval = realInterval
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : process.env[k] = v
  }
}
const opened = (uploadPreKeys = async () => {}) => ({ ws: { isOpen: true }, uploadPreKeys })

test('ac001: incoming decrypt failures never block sends; real disconnection does', async () => {
  const h = await harness()
  try {
    h.__test.setup({ socket: { ...opened(), async sendMessage() { return { key: { id: 'fixture-id' }, message: {} } } } })
    for (let i = 0; i < 30; i++) h.__test.push('15551234567@s.whatsapp.net', 'Invalid PreKey ID')
    assert.equal(h.__test.health().decryptReceptionDegraded, true)
    assert.equal(h.__test.health().preKeyRepairNeedsRelinkQuestion, false)
    const sent = await h.__test.command({ cmd: 'send', to: '15551234567@s.whatsapp.net', text: 'fixture' })
    assert.equal(sent.ok, true, JSON.stringify(sent))
    h.__test.setup({ connected: false })
    const blocked = await h.__test.command({ cmd: 'send', to: '15551234567@s.whatsapp.net', text: 'fixture' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.error, 'WhatsApp not connected')
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }) }
})

test('ac002: repair uses open captured socket and persisted six-hour throttle survives restart', async () => {
  const h = await harness()
  try {
    let uploads = 0
    h.__test.setup({ socket: opened(async () => { uploads++ }) })
    for (let i = 0; i < 12; i++) h.__test.push(`${15551234560 + i}@s.whatsapp.net`, 'Invalid PreKey ID')
    await h.__test.repair()
    assert.equal(uploads, 1)
    const restarted = await h.restart(); restarted.load()
    restarted.setup({ socket: opened(async () => { uploads++ }) })
    for (let i = 0; i < 12; i++) restarted.push(`${15551234560 + i}@s.whatsapp.net`, 'Invalid PreKey ID')
    await restarted.repair()
    assert.equal(uploads, 1)
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }) }
})

test('ac003: chat fingerprints use a private HMAC and never expose candidate number', async () => {
  const h = await harness()
  try {
    h.__test.setup()
    h.__test.push('15551234567@s.whatsapp.net', 'Invalid PreKey ID')
    const fingerprint = h.__test.health().decryptFailureChats1h[0].fingerprint
    assert.equal(fingerprint.length, 10)
    const candidates = Array.from({ length: 10000 }, (_, i) => `1555${String(i).padStart(7, '0')}`)
    assert.ok(!candidates.some(n => crypto.createHash('sha256').update(`individual:${n}`).digest('hex').slice(0, 10) === fingerprint), 'published HMAC cannot be derived from a candidate number with an unkeyed hash')
    assert.doesNotMatch(JSON.stringify(h.__test.health()), /15551234567/)
    const status = await h.__test.status()
    assert.doesNotMatch(JSON.stringify(status.decryptFailureChats1h), /15551234567/)
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }) }
})

test('ac004: closed comparable windows ask only when failures remain; zero improvement clears and expires', async () => {
  const h = await harness()
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    h.__test.setup({ socket: opened() })
    // Prior closed 15-minute window: 2 failures.
    now -= 20 * 60 * 1000
    for (let i = 0; i < 2; i++) h.__test.push('15551234567@s.whatsapp.net', 'Invalid PreKey ID')
    now += 20 * 60 * 1000
    // Move these to the prior window and seed trigger events in the latest hour.
    const ring = h.__test
    // Add ten triggers now; repair baseline is based on the 15m window before that.
    for (let i = 0; i < 10; i++) ring.push(`1555123456${i}@s.whatsapp.net`, 'Invalid PreKey ID')
    await ring.repair()
    now += 15 * 60 * 1000
    assert.equal(ring.health().preKeyRepairNeedsRelinkQuestion, false, 'improvement to zero must not ask')
    ring.setup({ socket: opened() })
    now -= 20 * 60 * 1000
    ring.push('15551234567@s.whatsapp.net', 'Invalid PreKey ID')
    ring.push('15551234568@s.whatsapp.net', 'Invalid PreKey ID')
    now += 20 * 60 * 1000
    for (let i = 0; i < 10; i++) ring.push(`1555123456${i}@s.whatsapp.net`, 'Invalid PreKey ID')
    await ring.repair()
    now += 5 * 60 * 1000
    ring.push('15551234567@s.whatsapp.net', 'No session found')
    now += 10 * 60 * 1000
    assert.equal(ring.health().preKeyRepairNeedsRelinkQuestion, true)
    now += 16 * 60 * 1000
    assert.equal(ring.health().preKeyRepairNeedsRelinkQuestion, false, 'question expires')
  } finally { Date.now = realNow; fs.rmSync(h.dir, { recursive: true, force: true }) }
})

test('ac005: socket close during upload is failure and consumes only a started attempt', async () => {
  const h = await harness()
  try {
    let uploads = 0
    const s = opened(async () => { uploads++; s.ws.isOpen = false })
    h.__test.setup({ socket: s })
    for (let i = 0; i < 10; i++) h.__test.push(`${15551234560 + i}@s.whatsapp.net`, 'Invalid PreKey ID')
    await h.__test.repair()
    assert.equal(uploads, 1)
    assert.equal(h.__test.getState().preKeyRepairOutcome.ok, false)
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }) }
})

test('ac006: doctor warns separately about instability and asks before relinking', () => {
  const doctor = read('scripts/wa-fix.py')
  const mcp = read('scripts/mcp/mcp-server.mjs')
  const skill = read('skills/whatsapp-connector/SKILL.md')
  const change = read('CHANGELOG.es.md')
  assert.match(doctor, /This alone does not mean you should repair or relink/)
  assert.match(doctor, /¿quieres revincular\?/)
  assert.match(mcp, /Puedes seguir enviando/)
  assert.match(skill, /Wait for an explicit yes/)
  assert.match(change, /Enmienda a S3-1054/)
})
