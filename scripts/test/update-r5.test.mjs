import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT, createUpdateFixture, assertIsolatedDoubles, runUpdate, snapshotFiles, cleanupFixture } from './lib/update-harness.mjs'

const ok = (r) => assert.equal(r.status, 0, `${r.error || ''}\n${r.stdout}\n${r.stderr}`)
const output = (r) => `${r.stdout}\n${r.stderr}`
const update = (f) => ok(runUpdate(f, ['--source', f.source]))
const snapshot = (f) => {
  const root = path.join(f.scriptsDir, '.update-prev')
  return fs.readdirSync(root).map((n) => path.join(root, n)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
}
const backup = (f) => {
  const dir = path.join(f.scriptsDir, 'baileys_auth_backup_desconocida_test')
  fs.cpSync(f.auth, dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'creds.json'), '{"registered":true,"old":true}\n')
  return dir
}

test('M-1: rollback with backup, closed stdin and no TTY never prompts; explicit restoration preserves current auth', () => {
  const f = createUpdateFixture()
  try {
    const saved = backup(f)
    const currentAuth = snapshotFiles(f.auth)
    update(f)
    assertIsolatedDoubles(f)
    const result = spawnSync('python3', ['-c',
      'import subprocess,sys; sys.exit(subprocess.run(["/bin/bash", *sys.argv[1:]], stdin=subprocess.DEVNULL, start_new_session=True).returncode)',
      f.installScript, '--rollback'], { env: f.env, input: '', encoding: 'utf8', timeout: 10000 })
    ok(result)
    assert.match(result.stdout, /credentials backup available/)
    assert.ok(result.stdout.includes(`--restore-auth ${saved}`))
    assert.deepEqual(snapshotFiles(f.auth), currentAuth)
    const restored = runUpdate(f, ['--restore-auth', saved])
    ok(restored)
    assert.deepEqual(snapshotFiles(f.auth), snapshotFiles(saved))
    const renamed = fs.readdirSync(f.scriptsDir).find((n) => n.startsWith('baileys_auth_before_rollback_'))
    assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, renamed)), currentAuth)
    assert.doesNotMatch(fs.readFileSync(f.installScript, 'utf8'), /\/dev\/tty/)
  } finally { cleanupFixture(f) }
})

test('M-1: --restore-auth-latest restores only with explicit flag', () => {
  const f = createUpdateFixture()
  try {
    const saved = backup(f)
    update(f)
    ok(runUpdate(f, ['--rollback', '--restore-auth-latest']))
    assert.deepEqual(snapshotFiles(f.auth), snapshotFiles(saved))
  } finally { cleanupFixture(f) }
})

test('M-2 A: update without dependency changes never swaps an older node_modules.prev', () => {
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    update(f) // U1 moves A to .prev, installs B
    const live = snapshotFiles(path.join(f.scriptsDir, 'node_modules'))
    const previous = snapshotFiles(path.join(f.scriptsDir, 'node_modules.prev'))
    update(f) // U2 reuses B, but .prev is still A
    const manifest = JSON.parse(fs.readFileSync(path.join(snapshot(f), 'manifest.json')))
    assert.deepEqual(manifest.dependencies.map((d) => d.moved), [false, false])
    ok(runUpdate(f, ['--rollback']))
    assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, 'node_modules')), live)
    assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, 'node_modules.prev')), previous)
  } finally { cleanupFixture(f) }
})

test('M-2 B: consumed snapshot refuses a second rollback without flipping dependencies', () => {
  const f = createUpdateFixture()
  try {
    update(f)
    const saved = snapshot(f)
    const manifest = JSON.parse(fs.readFileSync(path.join(saved, 'manifest.json')))
    assert.deepEqual(manifest.dependencies[0], { name: 'node_modules', moved: true, changed: true, baileys_version: '6.7.24' })
    ok(runUpdate(f, ['--rollback']))
    assert.ok(fs.existsSync(path.join(saved, 'consumed')))
    const files = snapshotFiles(f.scriptsDir)
    const result = runUpdate(f, ['--rollback'])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /already consumed/)
    assert.deepEqual(snapshotFiles(f.scriptsDir), files)
  } finally { cleanupFixture(f) }
})

test('M-2: mismatched Baileys in saved dependencies aborts without changing programs or trees', () => {
  const f = createUpdateFixture()
  try {
    update(f)
    fs.writeFileSync(path.join(f.scriptsDir, 'node_modules.prev/@whiskeysockets/baileys/package.json'), '{"version":"6.17.16"}\n')
    const modules = snapshotFiles(path.join(f.scriptsDir, 'node_modules'))
    const daemon = fs.readFileSync(path.join(f.scriptsDir, 'daemon.mjs'))
    const result = runUpdate(f, ['--rollback'])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /dependency version mismatch/)
    assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, 'node_modules')), modules)
    assert.deepEqual(fs.readFileSync(path.join(f.scriptsDir, 'daemon.mjs')), daemon)
    assert.equal(fs.existsSync(path.join(snapshot(f), 'consumed')), false)
  } finally { cleanupFixture(f) }
})

test('M-2: rollback reports failure when restored daemon never starts and remains consumed', () => {
  const f = createUpdateFixture()
  try {
    update(f)
    f.env.STUB_DAEMON_NEVER_START = '1'
    const result = runUpdate(f, ['--rollback'])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /rollback restored files but daemon health failed/)
    assert.ok(fs.existsSync(path.join(snapshot(f), 'consumed')))
    assert.match(output(runUpdate(f, ['--rollback'])), /already consumed/)
  } finally { cleanupFixture(f) }
})

test('M-3: legacy clone without snapshot prints exact manual commands and executes none', () => {
  const f = createUpdateFixture()
  try {
    fs.mkdirSync(path.join(f.source, '.git'))
    f.installScript = path.join(f.source, 'update.sh')
    const saved = backup(f)
    const before = snapshotFiles(f.scriptsDir)
    const result = runUpdate(f, ['--rollback'])
    ok(result)
    assert.ok(result.stdout.includes(`git -C ${f.source} checkout v2.12.1`))
    assert.ok(result.stdout.includes(`git -C ${f.source} archive v2.12.1 scripts | tar -x --strip-components=1 -C ${f.scriptsDir}`))
    assert.ok(result.stdout.includes(`cd ${f.scriptsDir} && npm ci --omit=dev`))
    assert.ok(result.stdout.includes(`mv ${f.scriptsDir}/baileys_auth`))
    assert.ok(result.stdout.includes(`mv ${f.scriptsDir}/baileys_auth ${f.scriptsDir}/baileys_auth_before_manual_$(date +%Y%m%d%H%M%S)-$$`))
    assert.ok(!result.stdout.includes('baileys_auth_backup_before_manual_'))
    assert.ok(result.stdout.includes(`cp -Rp ${saved}`))
    assert.match(result.stdout, /no automatic rollback[\s\S]*scan a new QR/)
    assert.equal(fs.readFileSync(f.log, 'utf8'), '')
    assert.deepEqual(snapshotFiles(f.scriptsDir), before)
  } finally { cleanupFixture(f) }
})

test('M-4: git replaces the running clone updater; pre-pull hash causes exactly one re-exec', () => {
  const f = createUpdateFixture()
  try {
    fs.mkdirSync(path.join(f.source, '.git'))
    fs.writeFileSync(path.join(f.scriptsDir, '.connector-source'), `${f.source}\n`)
    f.installScript = path.join(f.source, 'update.sh')
    f.env.STUB_NEW_UPDATER = path.join(f.temp, 'new-updater.sh')
    f.env.REEXEC_MARKER = path.join(f.temp, 'reexec.txt')
    fs.writeFileSync(f.env.STUB_NEW_UPDATER, fs.readFileSync(f.installScript, 'utf8') + '\nprintf "new updater\\n" >> "$REEXEC_MARKER"\n')
    fs.writeFileSync(path.join(f.stubBin, 'git'), '#!/bin/sh\nprintf "git %s\\n" "$*" >> "$STUB_LOG"\n/bin/cp "$STUB_NEW_UPDATER" "$2/update.new"\n/bin/mv "$2/update.new" "$2/update.sh"\n', { mode: 0o755 })
    ok(runUpdate(f))
    assert.equal(fs.readFileSync(f.env.REEXEC_MARKER, 'utf8'), 'new updater\n')
    assert.equal(fs.readFileSync(f.log, 'utf8').split('\n').filter((l) => l.startsWith('git ')).length, 1)
  } finally { cleanupFixture(f) }
})

test('M-5: unregistered clone pulls on its first update and records its source', () => {
  const f = createUpdateFixture()
  try {
    fs.mkdirSync(path.join(f.source, '.git'))
    f.installScript = path.join(f.source, 'update.sh')
    ok(runUpdate(f))
    assert.match(fs.readFileSync(f.log, 'utf8'), /git -C .* pull --ff-only origin main/)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.connector-source'), 'utf8'), `${f.source}\n`)
  } finally { cleanupFixture(f) }
})

test('M-5b: explicit 3.0.x source never executes its legacy updater', () => {
  const f = createUpdateFixture()
  try {
    const legacy = spawnSync('git', ['show', 'v3.0.1:update.sh'], { cwd: ROOT, encoding: 'utf8' })
    ok(legacy)
    fs.writeFileSync(path.join(f.source, 'update.sh'), legacy.stdout)
    const files = snapshotFiles(f.scriptsDir)
    const result = runUpdate(f, ['--source', f.source])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /source is incomplete.*protocol 2/)
    assert.equal(fs.readFileSync(f.log, 'utf8'), '')
    assert.deepEqual(snapshotFiles(f.scriptsDir), files)
  } finally { cleanupFixture(f) }
})

test('M-7: heartbeat then daemon exit 2 within the observation window triggers rollback', () => {
  const f = createUpdateFixture()
  try {
    const before = snapshotFiles(f.scriptsDir)
    const fake = path.join(f.temp, 'fake-daemon.py')
    f.env.STUB_DAEMON = fake
    f.env.STUB_EXIT = path.join(f.temp, 'daemon-exit')
    fs.writeFileSync(fake, `import json,os,pathlib,time\npathlib.Path(os.environ['STUB_HEARTBEAT_FILE']).write_text(json.dumps({'pid':os.getpid(),'connected':False}))\ntime.sleep(0.25)\npathlib.Path(os.environ['STUB_EXIT']).write_text('2')\nraise SystemExit(2)\n`)
    fs.writeFileSync(path.join(f.stubBin, 'launchctl'), `#!/bin/sh\nprintf "launchctl %s\\n" "$*" >> "$STUB_LOG"\ncase "$*" in 'load '*daemon.plist) python3 "$STUB_DAEMON" >/dev/null 2>&1 & ;; esac\nexit 0\n`, { mode: 0o755 })
    fs.writeFileSync(path.join(f.stubBin, 'sleep'), '#!/bin/sh\nexec /bin/sleep 0.2\n', { mode: 0o755 })
    f.env.WA_UPDATE_HEALTH_SECONDS = '4'
    const result = runUpdate(f, ['--source', f.source])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /daemon died or reported logged out/)
    assert.equal(fs.readFileSync(f.env.STUB_EXIT, 'utf8'), '2')
    // Automatic rollback reloads the fake old daemon; allow that child to exit.
    spawnSync('/bin/sleep', ['0.4'])
    fs.rmSync(path.join(f.scriptsDir, '.daemon_heartbeat'), { force: true })
    assert.deepEqual(snapshotFiles(f.scriptsDir), before)
  } finally { cleanupFixture(f) }
})

for (const state of ['LOGGED_OUT', 'RECONNECTING']) {
  test(`M-7: connected=false with state ${state}`, () => {
    const f = createUpdateFixture()
    try {
      const sleep = path.join(f.stubBin, 'sleep')
      fs.writeFileSync(sleep, fs.readFileSync(sleep, 'utf8').replace('{"pid":%s}', `{"pid":%s,"connected":false,"state":"${state}"}`))
      const result = runUpdate(f, ['--source', f.source])
      if (state === 'LOGGED_OUT') {
        assert.notEqual(result.status, 0)
        assert.match(output(result), /reported logged out/)
      } else ok(result)
    } finally { cleanupFixture(f) }
  })
}

test('M-7: a session that was already logged out before update commits with a live dormant daemon', () => {
  const f = createUpdateFixture()
  try {
    fs.writeFileSync(path.join(f.scriptsDir, '.daemon_heartbeat'), JSON.stringify({ pid: 1, connected: false, state: 'LOGGED_OUT' }))
    fs.writeFileSync(path.join(f.scriptsDir, '.wa-logged-out'), '{"fingerprint":"synthetic"}\n')
    f.env.STUB_HEARTBEAT_STATE = 'LOGGED_OUT'
    const result = runUpdate(f, ['--source', f.source])
    ok(result)
    assert.match(output(result), /re-pairing is needed/i)
    assert.ok(fs.readdirSync(path.join(f.scriptsDir, '.update-prev')).some(n => !n.startsWith('.pending-')))
  } finally { cleanupFixture(f) }
})

test('M-8: incomplete rollback is marked and preserved by cleanup after 24 hours', () => {
  const f = createUpdateFixture()
  try {
    const cp = path.join(f.stubBin, 'cp')
    fs.writeFileSync(cp, '#!/bin/sh\nfor arg in "$@"; do case "$arg" in */.connector-source.update-tmp.*|*.update-restore-*) exit 1 ;; esac; done\nexec /bin/cp "$@"\n', { mode: 0o755 })
    const result = runUpdate(f, ['--source', f.source])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /rollback had errors/)
    const txn = fs.readdirSync(f.scriptsDir).find((n) => n.startsWith('.update-txn.'))
    const dir = path.join(f.scriptsDir, txn)
    assert.ok(fs.existsSync(path.join(dir, 'rollback-failed')))
    const saved = snapshotFiles(dir)
    fs.utimesSync(dir, new Date(1), new Date(1))
    f.env.STUB_NPM_FAIL = '1'
    runUpdate(f, ['--source', f.source])
    assert.deepEqual(snapshotFiles(dir), saved)
  } finally { cleanupFixture(f) }
})

test('P3: both update and rollback honor the same lock before mutation', () => {
  const f = createUpdateFixture()
  try {
    const lock = path.join(f.scriptsDir, '.update-lock')
    fs.mkdirSync(lock)
    fs.writeFileSync(path.join(lock, 'owner-pid'), `${process.pid}\n`)
    const before = snapshotFiles(f.scriptsDir)
    for (const args of [['--source', f.source], ['--rollback']]) {
      const result = runUpdate(f, args)
      assert.notEqual(result.status, 0)
      assert.match(output(result), /another update or rollback holds/)
      assert.deepEqual(snapshotFiles(f.scriptsDir), before)
    }
    assert.equal(fs.readFileSync(f.log, 'utf8'), '')
  } finally { cleanupFixture(f) }
})

test('P3: failure before UPDATE_STARTED reports unchanged install and ignores SIGPIPE', () => {
  const f = createUpdateFixture()
  try {
    f.env.STUB_NPM_FAIL = '1'
    const before = snapshotFiles(f.scriptsDir)
    const result = runUpdate(f, ['--source', f.source])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /failed before changing live programs; installation unchanged/)
    assert.doesNotMatch(output(result), /restored the previous/)
    assert.deepEqual(snapshotFiles(f.scriptsDir), before)
    assert.match(fs.readFileSync(f.installScript, 'utf8'), /trap '' PIPE/)
  } finally { cleanupFixture(f) }
})
