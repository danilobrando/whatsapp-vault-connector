import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT, createUpdateFixture, runUpdate, snapshotFiles, cleanupFixture, assertIsolatedDoubles } from './lib/update-harness.mjs'

const output = r => `${r.error || ''}\n${r.stdout}\n${r.stderr}`
const ok = r => assert.equal(r.status, 0, output(r))
const stub = (f, name, source) => fs.writeFileSync(path.join(f.stubBin, name), `#!/bin/sh\n${source}\n`, { mode: 0o755 })
const saveAuth = f => {
  const backup = path.join(f.scriptsDir, 'baileys_auth_backup_desconocida_test')
  fs.cpSync(f.auth, backup, { recursive: true })
  fs.writeFileSync(path.join(backup, 'creds.json'), '{"registered":true,"restored":true}\n')
  return backup
}
const liveFiles = f => snapshotFiles(f.scriptsDir).filter(([n]) => !n.startsWith('.update-') && n !== '.daemon_heartbeat')

for (const expired of [false, true]) {
  test(`R5-1: ${expired ? 'live owner older than two hours' : 'dead owner PID'} releases stale lock`, () => {
    const f = createUpdateFixture()
    try {
      const lock = path.join(f.scriptsDir, '.update-lock')
      fs.mkdirSync(lock)
      const pid = expired ? process.pid : 2147483647
      fs.writeFileSync(path.join(lock, 'owner-pid'), `${pid}\n`)
      fs.writeFileSync(path.join(lock, 'started-at'), `${Date.now() / 1000 - (expired ? 7201 : 1)}\n`)
      const result = runUpdate(f, ['--source', f.source])
      ok(result)
      assert.match(output(result), /stale lock moved/)
      const stale = fs.readdirSync(f.scriptsDir).filter(n => n.startsWith('.update-lock.stale-'))
      assert.equal(stale.length, 1)
      assert.equal(fs.readFileSync(path.join(f.scriptsDir, stale[0], 'owner-pid'), 'utf8'), `${pid}\n`)
      assert.equal(fs.existsSync(lock), false)
    } finally { cleanupFixture(f) }
  })
}

for (const phase of ['unload', 'dependencies']) {
  test(`R5-1: SIGKILL after ${phase} restores that transaction and reloads both jobs on next invocation`, () => {
    const f = createUpdateFixture({ mcp: 'true' })
    try {
      fs.mkdirSync(path.join(f.scriptsDir, 'node_modules.prev'), { recursive: true })
      fs.writeFileSync(path.join(f.scriptsDir, 'node_modules.prev/older'), 'unrelated older dependency tree\n')
      fs.mkdirSync(path.join(f.scriptsDir, 'mcp/node_modules'), { recursive: true })
      fs.writeFileSync(path.join(f.scriptsDir, 'mcp/node_modules/live'), 'old MCP dependencies\n')
      const before = liveFiles(f)
      const plists = snapshotFiles(path.join(f.home, 'Library/LaunchAgents'))
      f.env.KILL_ONCE = path.join(f.temp, 'killed')
      if (phase === 'unload') {
        stub(f, 'launchctl', 'printf "launchctl %s\\n" "$*" >> "$STUB_LOG"\ncase "$*" in "unload "*watchdog.plist) if [ ! -f "$KILL_ONCE" ]; then touch "$KILL_ONCE"; kill -KILL "$PPID"; fi ;; esac\nexit 0')
      } else {
        stub(f, 'cp', 'for arg in "$@"; do case "$arg" in */.connector-source.update-tmp.*) if [ ! -f "$KILL_ONCE" ]; then touch "$KILL_ONCE"; kill -KILL "$PPID"; exit 1; fi ;; esac; done\nexec /bin/cp "$@"')
      }
      const killed = runUpdate(f, ['--source', f.source])
      assert.equal(killed.signal, 'SIGKILL', output(killed))
      const txn = fs.readdirSync(f.scriptsDir).find(n => n.startsWith('.update-txn.'))
      assert.ok(fs.existsSync(path.join(f.scriptsDir, txn, 'recovery.json')))
      assert.match(fs.readFileSync(f.log, 'utf8'), /launchctl unload/)
      assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /launchctl load/)
      if (phase === 'dependencies') assert.notDeepEqual(liveFiles(f), before)
      fs.writeFileSync(f.log, '')
      // An unavailable source prevents a second update from hiding recovery.
      const recovered = runUpdate(f, ['--source', path.join(f.temp, 'missing')])
      assert.notEqual(recovered.status, 0)
      assert.match(output(recovered), /interrupted transaction rolled back/)
      assert.match(output(recovered), /source directory does not exist/)
      assert.deepEqual(liveFiles(f), before)
      assert.deepEqual(snapshotFiles(path.join(f.home, 'Library/LaunchAgents')), plists)
      assert.match(fs.readFileSync(f.log, 'utf8'), /launchctl load .*daemon\.plist/)
      assert.match(fs.readFileSync(f.log, 'utf8'), /launchctl load .*watchdog\.plist/)
      assert.equal(fs.existsSync(path.join(f.scriptsDir, txn)), false)
      assert.deepEqual(fs.readdirSync(path.join(f.scriptsDir, '.update-prev')), [])
    } finally { cleanupFixture(f) }
  })
}

test('R5-2: two distinct connected heartbeats finish the default window in under ten seconds', () => {
  const f = createUpdateFixture()
  try {
    delete f.env.WA_UPDATE_HEALTH_SECONDS
    const sleep = path.join(f.stubBin, 'sleep')
    fs.writeFileSync(sleep, fs.readFileSync(sleep, 'utf8').replace('{"pid":%s}', '{"pid":%s,"connected":true}'))
    const start = performance.now()
    ok(runUpdate(f, ['--source', f.source]))
    assert.ok(performance.now() - start < 10000)
    const sleeps = fs.readFileSync(f.log, 'utf8').split('\n').filter(l => l.startsWith('sleep '))
    assert.deepEqual(sleeps, ['sleep 2', 'sleep 1', 'sleep 1'])
  } finally { cleanupFixture(f) }
})

test('R5-2: reading the same connected heartbeat twice does not end observation early', () => {
  const f = createUpdateFixture()
  try {
    f.env.WA_UPDATE_HEALTH_SECONDS = '4'
    stub(f, 'sleep', `printf "sleep %s\\n" "$*" >> "$STUB_LOG"
if [ "$1" = 1 ] && [ ! -f "$STUB_HEARTBEAT_FILE" ]; then
  printf '{"pid":%s,"connected":true}\\n' "$PPID" > "$STUB_HEARTBEAT_FILE"
fi`)
    ok(runUpdate(f, ['--source', f.source]))
    assert.equal(fs.readFileSync(f.log, 'utf8').split('\n').filter(l => l === 'sleep 1').length, 4)
  } finally { cleanupFixture(f) }
})

test('R5-3: restored credentials and staging are ignored; renamed auth is excluded from Time Machine', () => {
  const f = createUpdateFixture()
  try {
    ok(spawnSync('git', ['init', '-q', f.scriptsDir], { encoding: 'utf8' }))
    const saved = saveAuth(f)
    const before = snapshotFiles(f.auth)
    ok(runUpdate(f, ['--restore-auth', saved]))
    const renamed = fs.readdirSync(f.scriptsDir).find(n => n.startsWith('baileys_auth_before_'))
    assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, renamed)), before)
    const ignored = spawnSync('git', ['-C', f.scriptsDir, 'check-ignore', '--no-index', `${renamed}/creds.json`, '.baileys_auth.restore-test/creds.json'], { encoding: 'utf8' })
    ok(ignored)
    assert.equal(ignored.stdout.trim().split('\n').length, 2)
    assert.ok(fs.readFileSync(f.log, 'utf8').includes(`tmutil addexclusion ${path.join(f.scriptsDir, renamed)}`))
  } finally { cleanupFixture(f) }
})

test('R5-3: partial auth copy is deleted without changing live credentials', () => {
  const f = createUpdateFixture()
  try {
    const saved = saveAuth(f)
    const before = snapshotFiles(f.auth)
    // Inject disk-full into the real Python copy implementation, only for auth.
    const updater = fs.readFileSync(f.installScript, 'utf8').replace('        copy_any(auth_backup, auth_new)', "        auth_new.mkdir()\n        (auth_new / 'partial').write_text('partial')\n        raise OSError('synthetic disk full')\n        copy_any(auth_backup, auth_new)")
    fs.writeFileSync(f.installScript, updater)
    const result = runUpdate(f, ['--restore-auth', saved])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /synthetic disk full/)
    assert.deepEqual(snapshotFiles(f.auth), before)
    assert.equal(fs.readdirSync(f.scriptsDir).some(n => n.startsWith('.baileys_auth.restore-')), false)
  } finally { cleanupFixture(f) }
})

test('R5-5c: a failed first update leaving an empty snapshot directory still prints the legacy guide', () => {
  const f = createUpdateFixture()
  try {
    fs.mkdirSync(path.join(f.source, '.git'))
    f.installScript = path.join(f.source, 'update.sh')
    f.env.STUB_DAEMON_NEVER_START = '1'
    assert.notEqual(runUpdate(f, ['--source', f.source]).status, 0)
    assert.deepEqual(fs.readdirSync(path.join(f.scriptsDir, '.update-prev')), [])
    fs.writeFileSync(f.log, '')
    const result = runUpdate(f, ['--rollback'])
    ok(result)
    assert.match(result.stdout, /legacy clone: no automatic rollback/)
    assert.equal(fs.readFileSync(f.log, 'utf8'), '')
  } finally { cleanupFixture(f) }
})

for (const stale of [false, true]) {
  test(`R5-6: final invalid JSON retries three times and ${stale ? 'rejects an old' : 'accepts a recent'} observed heartbeat`, () => {
    const f = createUpdateFixture()
    try {
      f.env.WA_UPDATE_HEALTH_SECONDS = '2'
      if (stale) f.env.WA_UPDATE_HEARTBEAT_MAX_AGE_SECONDS = '1'
      f.env.SLEEP_COUNT = path.join(f.temp, 'sleep-count')
      stub(f, 'sleep', `printf "sleep %s\\n" "$*" >> "$STUB_LOG"
if [ "$1" = 2 ]; then exit 0; fi
n=$(cat "$SLEEP_COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$SLEEP_COUNT"
if [ "$n" = 1 ]; then printf '{"pid":%s,"connected":false}\\n' "$PPID" > "$STUB_HEARTBEAT_FILE"
else ${stale ? 'if [ "$n" = 2 ]; then /bin/sleep 1.1; fi;' : ''} printf '{broken' > "$STUB_HEARTBEAT_FILE"; fi`)
      const result = runUpdate(f, ['--source', f.source])
      if (stale) {
        assert.notEqual(result.status, 0)
        assert.match(output(result), /did not produce a live heartbeat/)
      } else ok(result)
      assert.equal(fs.readFileSync(f.env.SLEEP_COUNT, 'utf8').trim(), '5')
    } finally { cleanupFixture(f) }
  })
}

test('R5-7: protocol 3 source re-executes once and completes', () => {
  const f = createUpdateFixture()
  try {
    const source = path.join(f.source, 'update.sh')
    fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace('# wa-updater-protocol: 2', '# wa-updater-protocol: 3'))
    ok(runUpdate(f, ['--source', f.source]))
    assert.match(fs.readFileSync(f.installScript, 'utf8'), /# wa-updater-protocol: 3/)
  } finally { cleanupFixture(f) }
})

test('P3-f: restore-auth alone reports credential health failure, without claiming program rollback', () => {
  const f = createUpdateFixture()
  try {
    const saved = saveAuth(f)
    f.env.STUB_DAEMON_NEVER_START = '1'
    const result = runUpdate(f, ['--restore-auth', saved])
    assert.notEqual(result.status, 0)
    assert.match(output(result), /credentials restored but daemon health failed/)
    assert.doesNotMatch(output(result), /rollback restored files/)
  } finally { cleanupFixture(f) }
})

test('P3-g: TERM during rollback Python is ignored and both jobs are reloaded', () => {
  const f = createUpdateFixture()
  try {
    const saved = saveAuth(f)
    const source = fs.readFileSync(f.installScript, 'utf8').replace('import json, os, pathlib, shutil, subprocess, sys, time', 'import json, os, pathlib, shutil, subprocess, sys, time, signal\nassert signal.getsignal(signal.SIGTERM) == signal.SIG_IGN\nos.kill(os.getpid(), signal.SIGTERM)\nos.kill(os.getppid(), signal.SIGTERM)')
    fs.writeFileSync(f.installScript, source)
    ok(runUpdate(f, ['--restore-auth', saved]))
    assert.deepEqual(snapshotFiles(f.auth), snapshotFiles(saved))
    const calls = fs.readFileSync(f.log, 'utf8')
    assert.match(calls, /launchctl load .*daemon\.plist/)
    assert.match(calls, /launchctl load .*watchdog\.plist/)
  } finally { cleanupFixture(f) }
})

for (const [label, installed, flagNeeded] of [['F2: reinstall over a 2.12 session (6.17.16) takes the supported migration without a flag', '6.17.16', false], ['R5-4: reinstall over a non-planned newer Baileys refuses, then backs up before npm when explicitly allowed', '6.8.0', true]]) test(label, () => {
  const f = createUpdateFixture({ installedBaileysVersion: installed, installedConnectorVersion: '2.12.1' })
  try {
    assertIsolatedDoubles(f)
    const before = snapshotFiles(f.auth)
    f.env.WA_MCP = 'false'
    f.env.REAL_NODE = process.execPath
    stub(f, 'node', 'if [ "${1:-}" = sync.mjs ]; then printf "sync double\\n" >> "$STUB_LOG"; exit 0; fi\nexec "$REAL_NODE" "$@"')
    const npm = path.join(f.stubBin, 'npm')
    fs.writeFileSync(npm, fs.readFileSync(npm, 'utf8').replace('if [ "${STUB_NPM_FAIL:-0}"', 'if [ "${1:-}" = ci ]; then test -f "$PWD"/baileys_auth_backup_'+installed+'_*/creds.json || exit 9; fi\nif [ "${STUB_NPM_FAIL:-0}"'))
    const run = args => spawnSync('/bin/bash', [path.join(ROOT, 'install.sh'), ...args], {
      env: f.env, encoding: 'utf8', timeout: 20000,
      input: [path.join(f.home, 'vault'), '', '', '', '', '', '', 'Y', '', '', ''].join('\n'),
    })
    if (flagNeeded) {
      const refused = run([])
      assert.equal(refused.status, 3, output(refused))
      assert.match(output(refused), /use update.sh|Use update.sh/)
      assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /npm ci|launchctl unload/)
      assert.deepEqual(snapshotFiles(f.auth), before)
      ok(run(['--allow-baileys-downgrade']))
    } else {
      const planned = run([])
      ok(planned)
      assert.match(output(planned), /supported migration/)
    }
    const names = fs.readdirSync(f.scriptsDir).filter(n => n.startsWith(`baileys_auth_backup_${installed}_`))
    assert.equal(names.length, 1)
    const saved = path.join(f.scriptsDir, names[0])
    assert.deepEqual(snapshotFiles(saved), before)
    assert.equal(fs.statSync(saved).mode & 0o777, 0o700)
    for (const [name] of before) assert.equal(fs.statSync(path.join(saved, name)).mode & 0o777, 0o600)
    const calls = fs.readFileSync(f.log, 'utf8')
    assert.ok(calls.indexOf('tmutil addexclusion') < calls.indexOf('npm ci'))
    assert.match(calls, /sync double/)
  } finally { cleanupFixture(f) }
})
