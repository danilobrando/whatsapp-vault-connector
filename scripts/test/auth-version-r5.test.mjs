import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT, createUpdateFixture, snapshotFiles, cleanupFixture } from './lib/update-harness.mjs'

function setup({ importOnlyExports = false } = {}) {
  const f = createUpdateFixture()
  fs.cpSync(path.join(f.source, 'scripts'), f.scriptsDir, { recursive: true })
  const modules = path.join(f.scriptsDir, 'node_modules')
  fs.rmSync(modules, { recursive: true, force: true })
  fs.mkdirSync(modules)
  for (const name of fs.readdirSync(path.join(ROOT, 'scripts/node_modules'))) {
    if (name !== '@whiskeysockets') fs.symlinkSync(path.join(ROOT, 'scripts/node_modules', name), path.join(modules, name))
  }
  const baileys = path.join(modules, '@whiskeysockets/baileys')
  fs.mkdirSync(baileys, { recursive: true })
  fs.writeFileSync(path.join(baileys, 'package.json'), JSON.stringify({
    name: '@whiskeysockets/baileys', version: '6.7.24', type: 'module',
    exports: { '.': importOnlyExports ? { import: './index.mjs' } : { import: './index.mjs', require: './index.mjs' } },
  }))
  fs.writeFileSync(path.join(baileys, 'index.mjs'), `
import fs from 'node:fs';
export const useMultiFileAuthState = async (auth) => ({ state: { creds: fs.existsSync(auth + '/creds.json') ? JSON.parse(fs.readFileSync(auth + '/creds.json')) : { registered: false } }, saveCreds: async () => {} });
export const fetchLatestBaileysVersion = async () => ({ version: [2, 3000, 1] });
export const DisconnectReason = { loggedOut: 401 };
export const isJidGroup = () => false;
export const isJidStatusBroadcast = () => false;
export const isJidNewsletter = () => false;
export const initAuthCreds = () => ({ registered: false });
export const BufferJSON = { replacer: (_k, v) => v, reviver: (_k, v) => v };
export const proto = { Message: { AppStateSyncKeyData: { fromObject: x => x } } };
export function makeWASocket(options) {
  const backupsBeforeSocket = fs.readdirSync(process.cwd()).filter(n => n.startsWith('baileys_auth_backup_'));
  const versionFile = process.cwd() + '/baileys_auth/.baileys-version';
  fs.writeFileSync(process.env.WA_TEST_CAPTURE, JSON.stringify({ registered: options.auth.creds.registered, backupsBeforeSocket, versionBeforeSocket: fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8') : null }));
  if (!process.env.WA_TEST_SYNC) setTimeout(() => process.kill(process.pid, 'SIGTERM'), 60);
  return { user: { id: 'synthetic@s.whatsapp.net' }, end() {}, ev: {
    on(name, handler) {
      if (process.env.WA_TEST_SYNC && name === 'connection.update') {
        setTimeout(() => { handler({ connection: 'open' }); setTimeout(() => process.exit(0), 30); }, 20);
      }
    }, removeAllListeners() {},
  } };
}
export default { makeWASocket };
`)
  f.env.WA_TEST_CAPTURE = path.join(f.temp, 'capture.json')
  f.env.WA_INBOX_PATH = path.join(f.temp, 'inbox')
  f.env.VAULT_ROOT = path.join(f.temp, 'vault')
  fs.mkdirSync(path.join(f.scriptsDir, 'logs'), { recursive: true })
  return f
}
const run = (f, name = 'daemon.mjs', options = []) => spawnSync(process.execPath, [...options, path.join(f.scriptsDir, name)], {
  env: f.env, cwd: f.scriptsDir, encoding: 'utf8', timeout: 10000,
})
const ok = (r) => assert.equal(r.status, 0, `${r.error || ''}\n${r.stdout}\n${r.stderr}`)
const backups = (f, version) => fs.readdirSync(f.scriptsDir).filter((n) => n.startsWith(`baileys_auth_backup_${version}_`))

test('M-6: real 2.12 auth without metadata is copied byte for byte, excluded and pruned per origin', () => {
  const f = setup()
  try {
    assert.equal(fs.existsSync(path.join(f.auth, '.baileys-version')), false)
    const original = snapshotFiles(f.auth)
    const other = path.join(f.scriptsDir, 'baileys_auth_backup_6.17.16_old')
    fs.cpSync(f.auth, other, { recursive: true })
    const legacySocket = f.env.WA_LEGACY_SOCKET_PATH
    fs.writeFileSync(legacySocket, 'test-only obsolete socket')
    ok(run(f))
    assert.equal(fs.readFileSync(legacySocket, 'utf8'), 'test-only obsolete socket')
    const first = backups(f, 'desconocida')
    assert.equal(first.length, 1)
    const saved = path.join(f.scriptsDir, first[0])
    assert.deepEqual(snapshotFiles(saved), original)
    assert.equal(fs.statSync(saved).mode & 0o777, 0o700)
    for (const [name] of original) assert.equal(fs.statSync(path.join(saved, name)).mode & 0o777, 0o600)
    assert.ok(fs.readFileSync(f.log, 'utf8').includes(`tmutil addexclusion ${fs.realpathSync(saved)}`))
    assert.equal(fs.readFileSync(path.join(f.auth, '.baileys-version'), 'utf8'), '6.7.24\n')
    ok(run(f))
    assert.deepEqual(backups(f, 'desconocida'), first)
    // Simulate a subsequent repair by a legacy pairing script.
    fs.unlinkSync(path.join(f.auth, '.baileys-version'))
    ok(run(f))
    assert.equal(backups(f, 'desconocida').length, 1)
    assert.notDeepEqual(backups(f, 'desconocida'), first)
    assert.equal(fs.existsSync(saved), false)
    assert.deepEqual(snapshotFiles(other), original)
  } finally { cleanupFixture(f) }
})

test('M-6: optional tmutil absence does not prevent daemon startup or credential backup', () => {
  const f = setup()
  try {
    const emptyBin = path.join(f.temp, 'empty-bin')
    fs.mkdirSync(emptyBin)
    f.env.PATH = emptyBin // spawnSync(tmutil) returns ENOENT; never calls host tmutil
    ok(run(f))
    assert.equal(backups(f, 'desconocida').length, 1)
  } finally { cleanupFixture(f) }
})

test('M-6: copy failure removes partial destination, keeps prior backup and does not advance metadata', () => {
  const f = setup()
  try {
    const previous = path.join(f.scriptsDir, 'baileys_auth_backup_desconocida_previous')
    fs.cpSync(f.auth, previous, { recursive: true })
    const before = snapshotFiles(f.auth)
    const preload = path.join(f.temp, 'fail-copy.mjs')
    fs.writeFileSync(preload, `import fs from 'node:fs';\nfs.cpSync = (_src, dst) => { fs.writeFileSync(dst, 'partial'); setTimeout(() => process.exit(7), 50); throw new Error('synthetic disk full'); };\n`)
    const result = run(f, 'daemon.mjs', ['--import', preload])
    assert.notEqual(result.status, 0)
    assert.deepEqual(backups(f, 'desconocida'), [path.basename(previous)])
    assert.deepEqual(snapshotFiles(f.auth), before)
    assert.equal(fs.existsSync(f.env.WA_TEST_CAPTURE), false)
  } finally { cleanupFixture(f) }
})

test('R5-4: sync preserves existing 2.12 credentials before socket and metadata; daemon reuses that backup', () => {
  const f = setup()
  try {
    const before = snapshotFiles(f.auth)
    f.env.WA_TEST_SYNC = '1'
    ok(run(f, 'sync.mjs'))
    const metadata = path.join(f.auth, '.baileys-version')
    assert.equal(fs.readFileSync(metadata, 'utf8'), '6.7.24\n')
    assert.equal(fs.statSync(metadata).mode & 0o777, 0o600)
    delete f.env.WA_TEST_SYNC
    ok(run(f))
    assert.equal(backups(f, 'desconocida').length, 1)
    const saved = backups(f, 'desconocida')[0]
    assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, saved)), before)
    assert.deepEqual(JSON.parse(fs.readFileSync(f.env.WA_TEST_CAPTURE)).backupsBeforeSocket, [saved])
  } finally { cleanupFixture(f) }
})

test('R6-1: an existing QR session with registered=false is backed up before sync opens the socket', () => {
  const f = setup()
  try {
    fs.rmSync(f.auth, { recursive: true, force: true })
    fs.cpSync(path.join(ROOT, 'scripts/test/fixtures/qr-session'), f.auth, { recursive: true })
    const original = snapshotFiles(f.auth)
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.auth, 'creds.json'), 'utf8')).registered, false)

    f.env.WA_TEST_SYNC = '1'
    ok(run(f, 'sync.mjs'))

    const capture = JSON.parse(fs.readFileSync(f.env.WA_TEST_CAPTURE, 'utf8'))
    const saved = backups(f, 'desconocida')
    const metadata = path.join(f.auth, '.baileys-version')
    assert.equal(capture.registered, false)
    assert.equal(saved.length, 1)
    assert.deepEqual(capture.backupsBeforeSocket, saved)
    assert.equal(capture.versionBeforeSocket, '6.7.24\n')
    assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, saved[0])), original)
    assert.equal(fs.existsSync(metadata), capture.backupsBeforeSocket.length > 0,
      '.baileys-version must not exist for this existing session unless its backup exists')
  } finally { cleanupFixture(f) }
})

test('M-9: real daemon loads a Baileys package with exports.import and no require/default', () => {
  const f = setup({ importOnlyExports: true })
  try {
    ok(run(f))
    assert.equal(fs.readFileSync(path.join(f.auth, '.baileys-version'), 'utf8'), 'desconocida\n')
    assert.equal(JSON.parse(fs.readFileSync(f.env.WA_TEST_CAPTURE)).registered, true)
    assert.equal(backups(f, 'desconocida').length, 1)
    ok(run(f))
    assert.equal(backups(f, 'desconocida').length, 1)
  } finally { cleanupFixture(f) }
})

for (const name of ['sync.mjs', 'daemon.mjs']) {
  test(`R5-4: ${name} backs up existing auth without lib/`, () => {
    const f = setup()
    try {
      const before = snapshotFiles(f.auth)
      fs.rmSync(path.join(f.scriptsDir, 'lib'), { recursive: true })
      if (name === 'sync.mjs') f.env.WA_TEST_SYNC = '1'
      ok(run(f, name))
      const saved = backups(f, 'desconocida')
      assert.equal(saved.length, 1)
      assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, saved[0])), before)
      assert.deepEqual(JSON.parse(fs.readFileSync(f.env.WA_TEST_CAPTURE)).backupsBeforeSocket, saved)
    } finally { cleanupFixture(f) }
  })
}

test('R5-4: a session born in sync writes metadata without a backup', () => {
  const f = setup()
  try {
    fs.rmSync(f.auth, { recursive: true })
    f.env.WA_TEST_SYNC = '1'
    ok(run(f, 'sync.mjs'))
    assert.equal(fs.readFileSync(path.join(f.auth, '.baileys-version'), 'utf8'), '6.7.24\n')
    assert.deepEqual(backups(f, 'desconocida'), [])
    assert.equal(JSON.parse(fs.readFileSync(f.env.WA_TEST_CAPTURE)).registered, false)
  } finally { cleanupFixture(f) }
})

test('P3-c: socket lstat double is removed, while ordinary files and symlinks survive', () => {
  const f = setup()
  try {
    // This sandbox disallows binding Unix sockets. Exercise the real cleanup
    // with a targeted lstat double; ordinary file coverage above is unmocked.
    fs.writeFileSync(f.env.WA_LEGACY_SOCKET_PATH, 'socket fixture')
    const preload = path.join(f.temp, 'socket-type.mjs')
    fs.writeFileSync(preload, `import fs from 'node:fs';
const original = fs.lstatSync;
fs.lstatSync = (file, ...args) => file === process.env.WA_LEGACY_SOCKET_PATH ? { isSocket: () => true } : original(file, ...args);
`)
    ok(run(f, 'daemon.mjs', ['--import', preload]))
    assert.equal(fs.existsSync(f.env.WA_LEGACY_SOCKET_PATH), false)
    fs.symlinkSync(path.join(f.auth, 'creds.json'), f.env.WA_LEGACY_SOCKET_PATH)
    ok(run(f))
    assert.ok(fs.lstatSync(f.env.WA_LEGACY_SOCKET_PATH).isSymbolicLink())
  } finally { cleanupFixture(f) }
})

test('R5-6: daemon publishes heartbeat JSON by asynchronous temporary write and rename', () => {
  const f = setup()
  try {
    const heartbeat = path.join(f.scriptsDir, '.daemon_heartbeat')
    fs.writeFileSync(heartbeat, '{"previous":true}')
    f.env.HEARTBEAT_IO = path.join(f.temp, 'heartbeat-io.jsonl')
    const preload = path.join(f.temp, 'heartbeat-tick.mjs')
    fs.writeFileSync(preload, `import fs from 'node:fs';
const write = fs.writeFile, rename = fs.rename, interval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => ms === 10000 ? setTimeout(fn, 0, ...args) : interval(fn, ms, ...args);
fs.writeFile = (file, ...args) => {
  if (String(file).includes('.daemon_heartbeat')) {
    fs.appendFileSync(process.env.HEARTBEAT_IO, JSON.stringify({ action: 'write', file, previous: fs.readFileSync(process.env.STUB_HEARTBEAT_FILE, 'utf8') }) + '\\n');
  }
  return write(file, ...args);
};
fs.rename = (src, dst, cb) => {
  if (String(src).includes('.daemon_heartbeat')) fs.appendFileSync(process.env.HEARTBEAT_IO, JSON.stringify({ action: 'rename', src, dst }) + '\\n');
  return rename(src, dst, cb);
};
`)
    ok(run(f, 'daemon.mjs', ['--import', preload]))
    const calls = fs.readFileSync(f.env.HEARTBEAT_IO, 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(calls.map(c => c.action), ['write', 'rename'])
    assert.match(calls[0].file, /\.daemon_heartbeat\.tmp-/)
    // 3.1.5: a complete first heartbeat replaces the previous process's at startup.
    assert.equal(typeof JSON.parse(calls[0].previous).pid, 'number')
    assert.equal(calls[1].src, calls[0].file)
    assert.equal(fs.realpathSync(calls[1].dst), fs.realpathSync(heartbeat))
    assert.equal(typeof JSON.parse(fs.readFileSync(heartbeat)).pid, 'number')
    assert.equal(fs.existsSync(calls[0].file), false)
  } finally { cleanupFixture(f) }
})
