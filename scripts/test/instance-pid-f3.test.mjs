// F3: two installs on one Mac (a personal account and a support account).
// Each install's wa-fix and watchdog must resolve ONLY its own daemon.mjs and
// act ONLY on its own launchd job:
//   - the daemon is identified by its working directory, compared by identity
//     (not spelling: lsof escapes non-ASCII without a UTF-8 locale and reports
//     case differently from pwd);
//   - the launchd label is found from the plist that points at this install,
//     never taken blindly from WHATSAPP_DAEMON_LABEL or its default;
//   - an unreadable cwd is "unknown", which never triggers a restart.
// Every process here runs with a launchd-like environment: no LANG/LC_*.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_LABEL = 'com.whatsapp-connector.daemon'
const SOPORTE_LABEL = 'com.whatsapp-connector.soporte.daemon'

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-f3-')))
  const home = path.join(root, 'home')
  const stub = path.join(root, 'stub-bin')
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true })
  fs.mkdirSync(stub, { recursive: true })
  // launchctl double: records every call; `list LABEL` answers only for
  // STUB_LIST_LABEL; kickstart starts the fake daemon from STUB_START_DIR.
  fs.writeFileSync(path.join(stub, 'launchctl'), `#!/bin/bash
echo "$*" >> "$STUB_LOG"
if [ "$1" = list ]; then
  if [ -n "\${STUB_LIST_LABEL:-}" ] && [ "$2" = "$STUB_LIST_LABEL" ]; then
    printf '{\\n\\t"Label" = "%s";\\n\\t"PID" = %s;\\n};\\n' "$2" "$STUB_LIST_PID"; exit 0
  fi
  exit 113
fi
if [ "$1" = kickstart ] && [ -n "\${STUB_START_DIR:-}" ]; then
  ( cd "$STUB_START_DIR" && exec "$STUB_NODE" daemon.mjs ) >/dev/null 2>&1 &
  echo $! >> "$STUB_STARTED"
fi
exit 0
`, { mode: 0o755 })
  // No desktop notifications or mail from the watchdog under test.
  for (const b of ['osascript', 'mail', 'afplay']) fs.writeFileSync(path.join(stub, b), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  // lsof that fails, for the "cwd unreadable" cases.
  fs.writeFileSync(path.join(stub, 'lsof-broken'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  return { root, home, stub, log: path.join(root, 'launchctl.log'), started: path.join(root, 'started.pids') }
}

function makeInstall(fx, rel) {
  const dir = path.join(fx.root, rel, 'connectors', 'whatsapp')
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  for (const f of ['wa-fix.py', 'wa-watchdog.sh']) fs.copyFileSync(path.join(SCRIPTS, f), path.join(dir, f))
  fs.writeFileSync(path.join(dir, 'daemon.mjs'), 'setInterval(() => {}, 1 << 30)\n')
  fs.mkdirSync(path.join(dir, 'baileys_auth'), { recursive: true, mode: 0o700 })
  return dir
}

function writePlists(fx, label, dir) {
  const la = path.join(fx.home, 'Library', 'LaunchAgents')
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const plist = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${body}</dict></plist>
`
  fs.writeFileSync(path.join(la, `${label}.plist`), plist(
    `<key>Label</key><string>${label}</string>` +
    `<key>ProgramArguments</key><array><string>/bin/bash</string><string>${esc(dir)}/run-daemon.sh</string></array>` +
    `<key>WorkingDirectory</key><string>${esc(dir)}</string>`))
  const wd = label.replace(/\.daemon$/, '.watchdog')
  fs.writeFileSync(path.join(la, `${wd}.plist`), plist(
    `<key>Label</key><string>${wd}</string>` +
    `<key>ProgramArguments</key><array><string>/bin/bash</string><string>${esc(dir)}/wa-watchdog.sh</string></array>`))
}

// launchd-like environment: no LANG, no LC_*, no WHATSAPP_* unless given.
function env(fx, extra = {}) {
  return {
    PATH: `${fx.stub}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: fx.home, TMPDIR: os.tmpdir(), STUB_LOG: fx.log, STUB_STARTED: fx.started, STUB_NODE: process.execPath,
    ...extra,
  }
}

function startDaemon(dir) {
  return spawn(process.execPath, ['daemon.mjs'], { cwd: dir, stdio: 'ignore' })
}

async function waitAlive(pid) {
  for (let i = 0; i < 50; i++) {
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' })
    if (r.stdout.includes('daemon.mjs') || r.stdout.includes('tail')) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`process ${pid} did not start`)
}

function pyEval(dir, e, expr, wafix = path.join(dir, 'wa-fix.py')) {
  const code = "import importlib.util,sys\nspec=importlib.util.spec_from_file_location('wa_fix',sys.argv[1])\nwa=importlib.util.module_from_spec(spec);spec.loader.exec_module(wa)\nprint(eval(sys.argv[2]))\n"
  const r = spawnSync('python3', ['-c', code, wafix, expr], { env: e, encoding: 'utf8', timeout: 60000 })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

const daemonPid = (dir, e, wafix) => pyEval(dir, e, 'wa._daemon_pid()', wafix)

// "Not running here": FAIL. Under a loaded parallel run, lsof can still fail
// for a daemon.mjs of ANOTHER test file; that is correctly "unknown" (WARN, no
// restart). Accepted only if the WARN names none of this test's own daemons.
function assertNoOwnDaemon(check, ownPids) {
  if (check.status === 'FAIL') return
  assert.equal(check.status, 'WARN', check.detail)
  assert.match(check.detail, /Could not tell whether/)
  const named = (check.detail.match(/\d+/g) || []).map(Number)
  for (const pid of ownPids) assert.ok(!named.includes(pid), `own test daemon ${pid} reported as unknown: ${check.detail}`)
}

function doctor(dir, e) {
  const r = spawnSync('python3', [path.join(dir, 'wa-fix.py'), 'doctor', '--json'], { cwd: dir, env: e, encoding: 'utf8', timeout: 60000 })
  const json = JSON.parse(r.stdout)
  return Object.fromEntries(json.checks.map((c) => [c.name, c]))
}

function wafix(dir, e, ...args) {
  return spawnSync('python3', [path.join(dir, 'wa-fix.py'), ...args], { cwd: dir, env: e, encoding: 'utf8', timeout: 120000, input: '' })
}

function block(src, name) {
  const a = src.indexOf(`# >>> ${name}`)
  const b = src.indexOf(`# <<< ${name}`)
  assert.ok(a >= 0 && b > a, `watchdog block ${name} not found`)
  return src.slice(a, src.indexOf('\n', b) + 1)
}

// Run the watchdog's own identity + PID blocks, unchanged, against an install.
function watchdog(dir, e) {
  const src = fs.readFileSync(path.join(SCRIPTS, 'wa-watchdog.sh'), 'utf8')
  const script = `set -u\nSCRIPT_DIR=${JSON.stringify(dir)}\nLOCK_FILE="$SCRIPT_DIR/.daemon.lock"\n` +
    block(src, 'install-identity') + block(src, 'pid-resolution') +
    `printf '%s|%s|%s|%s' "$PID" "$CWD_UNKNOWN" "$DAEMON_LABEL" "$DAEMON_LABEL_VERIFIED"\n`
  const r = spawnSync('/bin/bash', ['-c', script], { env: e, encoding: 'utf8', timeout: 60000 })
  assert.equal(r.status, 0, r.stderr)
  const [pid, unknown, label, verified] = r.stdout.split('|')
  return { pid, unknown, label, verified }
}

// The whole watchdog, as launchd runs it (minus mail: no channel configured).
function runWatchdog(dir, e) {
  return spawnSync('/bin/bash', [path.join(dir, 'wa-watchdog.sh')], { cwd: dir, env: e, encoding: 'utf8', timeout: 120000 })
}

const calls = (fx) => (fs.existsSync(fx.log) ? fs.readFileSync(fx.log, 'utf8') : '')
const actions = (fx) => calls(fx).split('\n').filter((l) => /^(kickstart|load|unload|bootout|bootstrap)/.test(l))

function cleanup(fx, procs) {
  for (const p of procs) { try { p.kill('SIGKILL') } catch {} }
  if (fs.existsSync(fx.started)) {
    for (const pid of fs.readFileSync(fx.started, 'utf8').split(/\s+/).filter(Boolean)) {
      try { process.kill(Number(pid), 'SIGKILL') } catch {}
    }
  }
  fs.rmSync(fx.root, { recursive: true, force: true })
}

test('F3: with both installs alive, each resolves only its own daemon and label (wa-fix, doctor, watchdog)', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, SOPORTE_LABEL, soporte)
  writePlists(fx, DEFAULT_LABEL, personal)
  const sp = startDaemon(soporte)
  const pp = startDaemon(personal)
  try {
    await waitAlive(sp.pid); await waitAlive(pp.pid)
    const e = env(fx)
    assert.equal(daemonPid(personal, e), String(pp.pid))
    assert.equal(daemonPid(soporte, e), String(sp.pid))
    assert.equal(pyEval(soporte, e, 'wa.DAEMON_LABEL'), SOPORTE_LABEL)
    assert.equal(pyEval(personal, e, 'wa.DAEMON_LABEL'), DEFAULT_LABEL)
    assert.deepEqual(watchdog(personal, e), { pid: String(pp.pid), unknown: '', label: DEFAULT_LABEL, verified: '1' })
    assert.deepEqual(watchdog(soporte, e), { pid: String(sp.pid), unknown: '', label: SOPORTE_LABEL, verified: '1' })
    // A lock that names the other install's PID is never accepted.
    fs.writeFileSync(path.join(personal, '.daemon.lock'), String(sp.pid))
    assert.equal(daemonPid(personal, e), String(pp.pid))
    assert.equal(watchdog(personal, e).pid, String(pp.pid))
    // Doctor is green on process and lock with both alive.
    fs.writeFileSync(path.join(personal, '.daemon.lock'), String(pp.pid))
    const checks = doctor(personal, e)
    assert.equal(checks['daemon-process'].status, 'PASS', checks['daemon-process'].detail)
    assert.match(checks['daemon-process'].detail, new RegExp(`PID ${pp.pid}\\b`))
    assert.equal(checks['daemon-lock'].status, 'PASS', checks['daemon-lock'].detail)
    assert.equal(checks['launchd-plist'].status, 'PASS', checks['launchd-plist'].detail)
  } finally {
    cleanup(fx, [sp, pp])
  }
})

test('F3: with only the personal daemon alive, the support install sees no daemon', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, SOPORTE_LABEL, soporte)
  writePlists(fx, DEFAULT_LABEL, personal)
  const pp = startDaemon(personal)
  try {
    await waitAlive(pp.pid)
    const e = env(fx)
    assert.equal(daemonPid(personal, e), String(pp.pid))
    assert.equal(daemonPid(soporte, e), 'None')
    assert.equal(watchdog(soporte, e).pid, '')
    assertNoOwnDaemon(doctor(soporte, e)['daemon-process'], [pp.pid])
  } finally {
    cleanup(fx, [pp])
  }
})

test('R8 P1-1: non-ASCII install path, no locale: each install still finds its own daemon', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'José Núñez ⚙️ Meta')
  writePlists(fx, SOPORTE_LABEL, soporte)
  writePlists(fx, DEFAULT_LABEL, personal)
  const sp = startDaemon(soporte)
  const pp = startDaemon(personal)
  try {
    await waitAlive(sp.pid); await waitAlive(pp.pid)
    // PYTHONCOERCECLOCALE=0: without it Python quietly exports a UTF-8
    // LC_CTYPE to its children and would hide a missing locale on lsof.
    const e = env(fx, { PYTHONCOERCECLOCALE: '0' })
    assert.equal(daemonPid(personal, e), String(pp.pid))
    assert.equal(daemonPid(soporte, e), String(sp.pid))
    assert.equal(watchdog(personal, e).pid, String(pp.pid))
    assert.equal(watchdog(personal, e).label, DEFAULT_LABEL)
    assert.equal(doctor(personal, e)['daemon-process'].status, 'PASS')
  } finally {
    cleanup(fx, [sp, pp])
  }
})

test('R8 P1-1: same folder spelled with other capitals (case-insensitive disk)', async (t) => {
  const fx = fixture()
  const personal = makeInstall(fx, 'Caso')
  if (!fs.existsSync(path.join(fx.root, 'CASO'))) { cleanup(fx, []); t.skip('case-sensitive volume'); return }
  writePlists(fx, DEFAULT_LABEL, personal)
  const pp = startDaemon(personal)
  try {
    await waitAlive(pp.pid)
    const upper = path.join(fx.root, 'CASO', 'connectors', 'whatsapp')
    const e = env(fx)
    assert.equal(daemonPid(upper, e, path.join(upper, 'wa-fix.py')), String(pp.pid))
    assert.equal(watchdog(upper, e).pid, String(pp.pid))
  } finally {
    cleanup(fx, [pp])
  }
})

test('R8 P1-2: an install with no plist of its own never touches the default label (fix, repair, watchdog)', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, DEFAULT_LABEL, personal) // only the personal install has launchd jobs
  const pp = startDaemon(personal)
  try {
    await waitAlive(pp.pid)
    for (const e of [env(fx), env(fx, { WHATSAPP_DAEMON_LABEL: DEFAULT_LABEL })]) {
      fs.rmSync(fx.log, { force: true })
      assert.equal(pyEval(soporte, e, 'wa.DAEMON_LABEL_VERIFIED'), 'False')
      const checks = doctor(soporte, e)
      assertNoOwnDaemon(checks['daemon-process'], [pp.pid])
      assert.equal(checks['launchd-plist'].status, 'FAIL')
      assert.match(checks['launchd-plist'].detail, /another install/)
      // The advice must not lead to a label-less re-install that takes over the other install.
      assert.match(checks['launchd-plist'].detail, /Do NOT re-run install\.sh without labels/)
      assert.match(checks['launchd-plist'].detail, /WHATSAPP_WATCHDOG_LABEL=/)
      const fix = wafix(soporte, e, 'fix', '--quiet')
      assert.notEqual(fix.status, null, fix.stderr)
      const rep = wafix(soporte, e, 'repair', '--yes')
      assert.equal(rep.status, 2, rep.stdout + rep.stderr)
      assert.match(rep.stdout, /refusing to touch/)
      const wd = runWatchdog(soporte, e)
      assert.equal(wd.status, 0, wd.stderr)
      assert.deepEqual(actions(fx), [], `launchctl actions from the support install: ${calls(fx)}`)
      assert.match(fs.readFileSync(path.join(soporte, 'logs', 'watchdog.log'), 'utf8'), /refusing to kickstart/)
    }
    assert.ok(fs.existsSync(path.join(soporte, 'baileys_auth')), 'repair must not wipe anything when it refuses')
    process.kill(pp.pid, 0) // the personal daemon is untouched
  } finally {
    cleanup(fx, [pp])
  }
})

test('R8 P1-2: with its own plist and no env vars, the support install restarts ITS label', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, SOPORTE_LABEL, soporte)
  writePlists(fx, DEFAULT_LABEL, personal)
  const pp = startDaemon(personal)
  try {
    await waitAlive(pp.pid)
    const e = env(fx, { STUB_START_DIR: soporte, WHATSAPP_DAEMON_LABEL: DEFAULT_LABEL })
    const fix = wafix(soporte, e, 'fix', '--quiet')
    assert.notEqual(fix.status, null, fix.stderr)
    const acts = actions(fx)
    assert.ok(acts.some((l) => l.startsWith('kickstart') && l.endsWith(`/${SOPORTE_LABEL}`)), calls(fx))
    assert.ok(acts.every((l) => !l.includes(`/${DEFAULT_LABEL}`) && !l.includes(`${DEFAULT_LABEL}.plist`)), calls(fx))
    process.kill(pp.pid, 0)
  } finally {
    cleanup(fx, [pp])
  }
})

test('R8 P2-1: lsof failing is "unknown", never a restart; launchd PID of the verified label still proves identity', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, SOPORTE_LABEL, soporte)
  writePlists(fx, DEFAULT_LABEL, personal)
  const pp = startDaemon(personal)
  try {
    await waitAlive(pp.pid)
    const broken = path.join(fx.stub, 'lsof-broken')
    // launchd vouches for the personal daemon under the personal label.
    const eP = env(fx, { WA_LSOF_BIN: broken, STUB_LIST_LABEL: DEFAULT_LABEL, STUB_LIST_PID: String(pp.pid) })
    assert.equal(daemonPid(personal, eP), String(pp.pid))
    assert.equal(watchdog(personal, eP).pid, String(pp.pid))
    assert.equal(doctor(personal, eP)['daemon-process'].status, 'PASS')
    // The support install cannot tell whose that daemon.mjs is: WARN, no restart.
    const eS = env(fx, { WA_LSOF_BIN: broken })
    // (Other daemon.mjs processes on this machine are unknown too; only read here.)
    const [scanPid, scanUnknown] = JSON.parse(pyEval(soporte, eS, 'json.dumps(wa._daemon_scan())'.replace('json', '__import__("json")')))
    assert.equal(scanPid, null)
    assert.ok(scanUnknown.includes(pp.pid), String(scanUnknown))
    const w = watchdog(soporte, eS)
    assert.equal(w.pid, '')
    assert.ok(w.unknown.split(' ').includes(String(pp.pid)), w.unknown)
    const checks = doctor(soporte, eS)
    assert.equal(checks['daemon-process'].status, 'WARN', checks['daemon-process'].detail)
    fs.rmSync(fx.log, { force: true })
    wafix(soporte, eS, 'fix', '--quiet')
    const wd = runWatchdog(soporte, eS)
    assert.equal(wd.status, 0, wd.stderr)
    assert.deepEqual(actions(fx), [], calls(fx))
    assert.match(fs.readFileSync(path.join(soporte, 'logs', 'watchdog.log'), 'utf8'), /cannot tell whether/)
    process.kill(pp.pid, 0)
  } finally {
    cleanup(fx, [pp])
  }
})

test('R8 P2-3: launchd naming another install\'s PID for our label is not trusted', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, SOPORTE_LABEL, soporte)
  writePlists(fx, DEFAULT_LABEL, personal)
  const sp = startDaemon(soporte)
  const pp = startDaemon(personal)
  try {
    await waitAlive(sp.pid); await waitAlive(pp.pid)
    const e = env(fx, { STUB_LIST_LABEL: DEFAULT_LABEL, STUB_LIST_PID: String(sp.pid) })
    assert.equal(daemonPid(personal, e), String(pp.pid))
    assert.equal(watchdog(personal, e).pid, String(pp.pid))
  } finally {
    cleanup(fx, [sp, pp])
  }
})

test('R8 P3-1/P2-2: a non-node process mentioning daemon.mjs is not a daemon; a lock on a reused PID is stale', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, SOPORTE_LABEL, soporte)
  writePlists(fx, DEFAULT_LABEL, personal)
  const tail = spawn('tail', ['-f', 'daemon.mjs'], { cwd: soporte, stdio: 'ignore' })
  const pp = startDaemon(personal)
  try {
    await waitAlive(tail.pid); await waitAlive(pp.pid)
    const e = env(fx)
    assert.equal(daemonPid(soporte, e), 'None')
    assert.equal(watchdog(soporte, e).pid, '')
    // Lock names a live PID that is the other install's daemon.
    fs.writeFileSync(path.join(soporte, '.daemon.lock'), String(pp.pid))
    const lock = doctor(soporte, e)['daemon-lock']
    assert.equal(lock.status, 'FAIL', lock.detail)
    assert.equal(pyEval(soporte, e, 'wa._fix_remove_stale_lock()[0]'), 'True')
    assert.ok(!fs.existsSync(path.join(soporte, '.daemon.lock')))
    process.kill(pp.pid, 0)
  } finally {
    cleanup(fx, [tail, pp])
  }
})

test('R8 P1-2: the updater installed in one connector folder refuses to act on the install another label points at', async () => {
  const { createUpdateFixture, cleanupFixture, assertIsolatedDoubles } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    // A second install (support) with its own copy of update.sh, run with the
    // labels in the environment pointing at the first install.
    const other = path.join(f.home, 'soporte', 'connectors', 'whatsapp')
    fs.mkdirSync(other, { recursive: true })
    for (const name of ['daemon.mjs', 'wa-fix.py']) fs.copyFileSync(path.join(SCRIPTS, name), path.join(other, name))
    fs.copyFileSync(path.join(SCRIPTS, '..', 'update.sh'), path.join(other, 'update.sh'))
    assertIsolatedDoubles(f)
    for (const extra of [['--rollback'], []]) {
      fs.writeFileSync(f.log, '')
      const r = spawnSync('/bin/bash', [path.join(other, 'update.sh'), ...extra], { env: f.env, encoding: 'utf8', input: '', timeout: 30000 })
      assert.equal(r.status, 1, r.stdout + r.stderr)
      assert.match(r.stderr, /refusing to touch another install/)
      assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /launchctl/)
    }
    // Its own copy, inside the install the label points at, still runs.
    fs.writeFileSync(path.join(f.scriptsDir, 'daemon.mjs'), '')
    fs.writeFileSync(path.join(f.scriptsDir, 'wa-fix.py'), '')
    const own = spawnSync('/bin/bash', [f.installScript, '--rollback'], { env: f.env, encoding: 'utf8', input: '', timeout: 30000 })
    assert.doesNotMatch(own.stderr, /refusing to touch another install/)
  } finally {
    cleanupFixture(f)
  }
})

// A plist that belongs to another install, as a personal install writes it.
function foreignPlists(home, otherDir) {
  const la = path.join(home, 'Library', 'LaunchAgents')
  fs.mkdirSync(la, { recursive: true })
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>'
  const files = {
    [path.join(la, `${DEFAULT_LABEL}.plist`)]: `${head}<key>Label</key><string>${DEFAULT_LABEL}</string><key>ProgramArguments</key><array><string>/bin/bash</string><string>${otherDir}/run-daemon.sh</string></array><key>WorkingDirectory</key><string>${otherDir}</string></dict></plist>\n`,
    [path.join(la, 'com.whatsapp-connector.watchdog.plist')]: `${head}<key>Label</key><string>com.whatsapp-connector.watchdog</string><key>ProgramArguments</key><array><string>/bin/bash</string><string>${otherDir}/wa-watchdog.sh</string></array></dict></plist>\n`,
  }
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(file, body)
  return files
}

const plistBytes = (files) => Object.keys(files).map((f) => fs.readFileSync(f, 'utf8'))

test('R9 P2-1: update.sh with only the daemon label set never rewrites another install\'s watchdog', async () => {
  const { createUpdateFixture, cleanupFixture, assertIsolatedDoubles } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const other = path.join(f.home, 'personal', 'connectors', 'whatsapp')
    fs.mkdirSync(other, { recursive: true })
    const files = foreignPlists(f.home, other)
    delete files[path.join(f.home, 'Library', 'LaunchAgents', `${DEFAULT_LABEL}.plist`)]
    const before = plistBytes(files)
    const e = { ...f.env }
    delete e.WHATSAPP_WATCHDOG_LABEL // default watchdog label = the other install's
    assertIsolatedDoubles(f)
    for (const updater of [f.installScript, path.join(f.source, 'update.sh')]) {
      fs.writeFileSync(f.log, '')
      const r = spawnSync('/bin/bash', [updater, '--source', f.source], { env: e, encoding: 'utf8', input: '', timeout: 30000 })
      assert.equal(r.status, 1, r.stdout + r.stderr)
      assert.match(r.stderr, /belongs to another install/)
      assert.match(r.stderr, /WHATSAPP_WATCHDOG_LABEL/)
      assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /launchctl|npm/)
      assert.deepEqual(plistBytes(files), before)
    }
  } finally {
    cleanupFixture(f)
  }
})

test('R9 P2-2: install.sh without labels never takes over another install\'s launchd jobs', async () => {
  const { createUpdateFixture, cleanupFixture, assertIsolatedDoubles, snapshotFiles } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const other = path.join(f.home, 'personal', 'connectors', 'whatsapp')
    fs.mkdirSync(other, { recursive: true })
    const files = foreignPlists(f.home, other)
    const before = plistBytes(files)
    const scriptsBefore = snapshotFiles(f.scriptsDir)
    f.env.WA_MCP = 'false'
    const e = { ...f.env }
    delete e.WHATSAPP_DAEMON_LABEL
    delete e.WHATSAPP_WATCHDOG_LABEL
    assertIsolatedDoubles(f)
    const r = spawnSync('/bin/bash', [path.join(SCRIPTS, '..', 'install.sh')], {
      env: e, encoding: 'utf8', timeout: 30000,
      input: [path.join(f.home, 'vault'), '', '', '', '', '', '', 'Y', '', '', ''].join('\n'),
    })
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /belongs to another install/)
    assert.match(r.stderr, /WHATSAPP_DAEMON_LABEL=.*WHATSAPP_WATCHDOG_LABEL=/)
    // Only the read-only preflight (`npm --version`) may run before the refusal.
    assert.doesNotMatch(fs.readFileSync(f.log, 'utf8').replace(/^npm --version\n/gm, ''), /launchctl|npm|tmutil/)
    assert.deepEqual(plistBytes(files), before)
    assert.deepEqual(snapshotFiles(f.scriptsDir), scriptsBefore)
  } finally {
    cleanupFixture(f)
  }
})

test('R9 P3-5: without its own plist the watchdog neither kills its stale daemon nor trusts launchd for the default label', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, DEFAULT_LABEL, personal)
  const sp = startDaemon(soporte)
  const pp = startDaemon(personal)
  try {
    await waitAlive(sp.pid); await waitAlive(pp.pid)
    // Own daemon alive with a frozen heartbeat: restart is due, but the label is not ours.
    const hb = path.join(soporte, '.daemon_heartbeat')
    fs.writeFileSync(hb, '{}\n')
    const old = new Date(Date.now() - 3600 * 1000)
    fs.utimesSync(hb, old, old)
    const wd = runWatchdog(soporte, env(fx))
    assert.equal(wd.status, 0, wd.stderr)
    assert.deepEqual(actions(fx), [], calls(fx))
    // Not SIGTERMed (a killed child of this runner would linger as a zombie, so check the state).
    const st = spawnSync('ps', ['-p', String(sp.pid), '-o', 'stat='], { encoding: 'utf8' }).stdout.trim()
    assert.ok(st && !st.startsWith('Z'), `support daemon state: '${st}'`)
    // lsof broken and launchd vouching for the personal daemon under the
    // default label: an install that does not own that label must not adopt it.
    const e = env(fx, { WA_LSOF_BIN: path.join(fx.stub, 'lsof-broken'), STUB_LIST_LABEL: DEFAULT_LABEL, STUB_LIST_PID: String(pp.pid) })
    const w = watchdog(soporte, e)
    assert.notEqual(w.pid, String(pp.pid))
    assert.equal(daemonPid(soporte, e) === String(pp.pid), false)
  } finally {
    cleanup(fx, [sp, pp])
  }
})

// ── R10 P1-1: shared files under ~/.claude belong to one install ─────────────
// One temporary HOME, two installs: the personal one owns the MCP launcher,
// the recovery skill and the 'whatsapp' MCP entry; the support install (the
// fixture, with its own labels) is installed or updated next to it.
const LAUNCHER_FORMS = {
  '3.x': (dir) => `#!/bin/bash\nexport WA_SENDER_NAME="Personal"\nSCRIPTS_DIR="${dir}"\nMCP_DIR="$SCRIPTS_DIR/mcp"\ncd "$SCRIPTS_DIR" && exec node mcp/mcp-server.mjs\n`,
  '2.12': (dir) => `#!/bin/bash\nexport WA_SENDER_NAME="Personal"\ncd "${dir}" && exec node mcp-server.mjs\n`,
}

function personalShared(f, form, vault = 'personal vault ⚙️') {
  const personal = path.join(f.home, vault, 'connectors', 'whatsapp')
  fs.mkdirSync(personal, { recursive: true })
  const files = {
    launcher: path.join(f.home, '.claude', 'whatsapp-mcp.sh'),
    skill: path.join(f.home, '.claude', 'skills', 'whatsapp-recovery', 'SKILL.md'),
    mcpJson: path.join(f.home, '.mcp.json'),
  }
  fs.mkdirSync(path.dirname(files.skill), { recursive: true })
  fs.writeFileSync(files.launcher, LAUNCHER_FORMS[form](personal), { mode: 0o755 })
  fs.writeFileSync(files.skill, `---\nname: whatsapp-recovery\n---\nRun \`python3 "${personal}/wa-fix.py" doctor --json\`.\n`)
  fs.writeFileSync(files.mcpJson, `${JSON.stringify({ mcpServers: { other: { command: 'keep-me' }, whatsapp: { command: 'bash', args: [files.launcher] } } }, null, 2)}\n`)
  return files
}
const sharedBytes = (files) => Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f, 'utf8')]))

for (const form of Object.keys(LAUNCHER_FORMS)) {
  test(`R10 P1-1: updating a second install never replaces the first one's MCP launcher or skill (${form} launcher)`, async () => {
    const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
    const f = createUpdateFixture({ mcp: 'true' })
    try {
      const files = personalShared(f, form)
      const before = sharedBytes(files)
      const r = runUpdate(f, ['--source', f.source])
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.match(r.stderr, /whatsapp-mcp\.sh belongs to the install at .*personal vault.*If that install is no longer used, delete the file/)
      assert.deepEqual(sharedBytes(files), before)
      // Meanwhile the personal install updates its launcher; the support
      // install's rollback must not bring back the old one.
      fs.appendFileSync(files.launcher, '# personal install updated later\n')
      const later = sharedBytes(files)
      const rb = runUpdate(f, ['--rollback'])
      assert.equal(rb.status, 0, rb.stdout + rb.stderr)
      assert.deepEqual(sharedBytes(files), later)
    } finally {
      cleanupFixture(f)
    }
  })
}

test('R10 P1-1: installing a second install never replaces the first one\'s launcher, skill or MCP entry', async () => {
  const { createUpdateFixture, cleanupFixture, assertIsolatedDoubles } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const files = personalShared(f, '3.x')
    const before = sharedBytes(files)
    f.env.WA_MCP = 'true'
    f.env.REAL_NODE = process.execPath
    fs.writeFileSync(path.join(f.stubBin, 'node'), '#!/bin/sh\nif [ "${1:-}" = sync.mjs ]; then printf "sync double\\n" >> "$STUB_LOG"; exit 0; fi\nexec "$REAL_NODE" "$@"\n', { mode: 0o755 })
    assertIsolatedDoubles(f)
    const r = spawnSync('/bin/bash', [path.join(SCRIPTS, '..', 'install.sh')], {
      env: f.env, encoding: 'utf8', timeout: 60000,
      input: [path.join(f.home, 'vault'), '', '', '', '', '', '', 'Y', '', '', ''].join('\n'),
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const out = r.stdout + r.stderr
    assert.match(out, /whatsapp-mcp\.sh belongs to the install at .*personal vault/)
    assert.match(out, /Skipped MCP registration/)
    assert.deepEqual(sharedBytes(files), before)
    assert.ok(!fs.existsSync(path.join(f.home, 'vault', '.mcp.json')))
    // The install itself went through: its own plist and scripts are in place.
    assert.ok(fs.existsSync(path.join(f.scriptsDir, 'wa-fix.py')))
  } finally {
    cleanupFixture(f)
  }
})

test('R10 P1-1: the install that owns the shared files still refreshes them', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    fs.writeFileSync(launcher, LAUNCHER_FORMS['2.12'](f.scriptsDir))
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(fs.readFileSync(launcher, 'utf8'), new RegExp(`SCRIPTS_DIR="${f.scriptsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`))
    assert.ok(fs.existsSync(path.join(f.home, '.claude', 'skills', 'whatsapp-recovery', 'SKILL.md')))
  } finally {
    cleanupFixture(f)
  }
})

test('R10 P3-4: install.sh refuses when only the watchdog plist is foreign, and names an unreadable plist', async () => {
  const { createUpdateFixture, cleanupFixture, assertIsolatedDoubles } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const other = path.join(f.home, 'personal', 'connectors', 'whatsapp')
    fs.mkdirSync(other, { recursive: true })
    const files = foreignPlists(f.home, other)
    fs.rmSync(path.join(f.home, 'Library', 'LaunchAgents', `${DEFAULT_LABEL}.plist`))
    f.env.WA_MCP = 'false'
    const e = { ...f.env }
    delete e.WHATSAPP_DAEMON_LABEL
    delete e.WHATSAPP_WATCHDOG_LABEL
    assertIsolatedDoubles(f)
    const run = () => spawnSync('/bin/bash', [path.join(SCRIPTS, '..', 'install.sh')], {
      env: e, encoding: 'utf8', timeout: 30000,
      input: [path.join(f.home, 'vault'), '', '', '', '', '', '', 'Y', '', '', ''].join('\n'),
    })
    const watchdogOnly = run()
    assert.equal(watchdogOnly.status, 1, watchdogOnly.stdout + watchdogOnly.stderr)
    assert.match(watchdogOnly.stderr, /com\.whatsapp-connector\.watchdog belongs to another install/)
    const wdPlist = Object.keys(files).find((p) => p.endsWith('watchdog.plist'))
    fs.writeFileSync(wdPlist, 'not a plist\n')
    const unreadable = run()
    assert.equal(unreadable.status, 1, unreadable.stdout + unreadable.stderr)
    assert.match(unreadable.stderr, /cannot be read/)
    assert.doesNotMatch(fs.readFileSync(f.log, 'utf8').replace(/^npm --version\n/gm, ''), /launchctl|npm|tmutil/)
  } finally {
    cleanupFixture(f)
  }
})

// ── R11: hand-edited shared files and rollback by current owner ──────────────
const HAND_EDITED = {
  'exec with a node path': (dir) => `#!/bin/bash\ncd "${dir}" && exec /opt/homebrew/bin/node mcp-server.mjs\n`,
  'cd and exec on two lines': (dir) => `#!/bin/bash\ncd "${dir}"\nexec node mcp-server.mjs\n`,
  'variable path': () => `#!/bin/bash\nV="$HOME/personal vault ⚙️/connectors/whatsapp"\ncd "$V" && exec node mcp-server.mjs\n`,
}
for (const [name, form] of Object.entries(HAND_EDITED)) {
  test(`R11 P2-1: a hand-edited launcher of another install is left alone (${name})`, async () => {
    const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
    const f = createUpdateFixture({ mcp: 'true' })
    try {
      const files = personalShared(f, '3.x')
      const personal = path.join(f.home, 'personal vault ⚙️', 'connectors', 'whatsapp')
      fs.writeFileSync(files.launcher, form(personal))
      fs.writeFileSync(files.skill, '---\nname: whatsapp-recovery\n---\nRun the doctor of my personal account.\n')
      const before = sharedBytes(files)
      const r = runUpdate(f, ['--source', f.source])
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.match(r.stderr, /cannot tell which install .*whatsapp-mcp\.sh belongs to.*If it is this install's, move it aside.*leave it in place/)
      assert.deepEqual(sharedBytes(files), before)
    } finally {
      cleanupFixture(f)
    }
  })
}

test('R11 P2-1: this install\'s own hand-edited launcher is regenerated with a .bak copy', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const edited = `#!/bin/bash\ncd "${f.scriptsDir}"\nexec /opt/homebrew/bin/node mcp-server.mjs\n`
    fs.writeFileSync(launcher, edited)
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(fs.readFileSync(launcher, 'utf8'), /^SCRIPTS_DIR="/m)
    assert.equal(fs.readFileSync(`${launcher}.bak`, 'utf8'), edited)
  } finally {
    cleanupFixture(f)
  }
})

test('R11 P2-2: rollback never removes or rewinds a shared file another install created or owns afterwards', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture() // MCP off: the snapshot has no launcher and no plugin skill
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    assert.ok(!fs.existsSync(launcher))
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    // The personal install takes both shared files after the snapshot.
    const files = personalShared(f, '3.x')
    const later = sharedBytes(files)
    const rb = runUpdate(f, ['--rollback'])
    assert.equal(rb.status, 0, rb.stdout + rb.stderr)
    assert.deepEqual(sharedBytes(files), later)
  } finally {
    cleanupFixture(f)
  }
})

test('R11 P2-2: recovery of an interrupted update leaves a shared file another install owns now', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    // Kill the updater after it has written the new launcher (health wait).
    f.env.WA_UPDATE_HEALTH_SECONDS = '30'
    f.env.STUB_DAEMON_NEVER_START = '1'
    const { spawn } = await import('node:child_process')
    const child = spawn('/bin/bash', [f.installScript, '--source', f.source], { env: f.env, stdio: 'ignore', detached: true })
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    for (let i = 0; i < 200 && !/^SCRIPTS_DIR="/m.test(fs.existsSync(launcher) ? fs.readFileSync(launcher, 'utf8') : ''); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.match(fs.readFileSync(launcher, 'utf8'), /^SCRIPTS_DIR="/m, 'updater never wrote the launcher')
    process.kill(-child.pid, 'SIGKILL')
    await new Promise((resolve) => child.once('exit', resolve))
    // Meanwhile the personal install takes the shared files.
    const files = personalShared(f, '3.x')
    const later = sharedBytes(files)
    f.env.WA_UPDATE_HEALTH_SECONDS = '2'
    delete f.env.STUB_DAEMON_NEVER_START
    const next = runUpdate(f, ['--rollback'])
    assert.match(next.stdout + next.stderr, /interrupted transaction rolled back/)
    assert.deepEqual(sharedBytes(files), later)
  } finally {
    cleanupFixture(f)
  }
})

test('R11 P3-1: one shared file owned elsewhere protects the other, and an existing foreign MCP entry is kept', async () => {
  const { createUpdateFixture, cleanupFixture, assertIsolatedDoubles } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const files = personalShared(f, '3.x')
    fs.rmSync(files.launcher) // the personal install has the skill but MCP off
    delete files.launcher
    const before = sharedBytes(files)
    f.env.WA_MCP = 'true'
    f.env.REAL_NODE = process.execPath
    fs.writeFileSync(path.join(f.stubBin, 'node'), '#!/bin/sh\nif [ "${1:-}" = sync.mjs ]; then printf "sync double\\n" >> "$STUB_LOG"; exit 0; fi\nexec "$REAL_NODE" "$@"\n', { mode: 0o755 })
    assertIsolatedDoubles(f)
    const r = spawnSync('/bin/bash', [path.join(SCRIPTS, '..', 'install.sh')], {
      env: f.env, encoding: 'utf8', timeout: 60000,
      input: [path.join(f.home, 'vault'), '', '', '', '', '', '', 'Y', '', '', ''].join('\n'),
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.ok(!fs.existsSync(path.join(f.home, '.claude', 'whatsapp-mcp.sh')), 'launcher must not be created')
    assert.deepEqual(sharedBytes(files), before)
  } finally {
    cleanupFixture(f)
  }
})

test('R11 P2-2: a failed update\'s own rollback leaves a shared file another install took meanwhile', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    const personal = path.join(f.home, 'personal vault ⚙️', 'connectors', 'whatsapp')
    fs.mkdirSync(personal, { recursive: true })
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const takeover = LAUNCHER_FORMS['3.x'](personal)
    // The health wait never sees the daemon; while it sleeps, the personal
    // install rewrites the shared launcher. Then the update fails and rolls back.
    f.env.STUB_DAEMON_NEVER_START = '1'
    f.env.TAKEOVER_FILE = launcher
    f.env.TAKEOVER_TEXT = takeover
    fs.writeFileSync(path.join(f.stubBin, 'sleep'), '#!/bin/sh\nif grep -q "launchctl load" "$STUB_LOG" && grep -q "^SCRIPTS_DIR=" "$TAKEOVER_FILE" 2>/dev/null && ! grep -q "personal vault" "$TAKEOVER_FILE"; then printf "%s" "$TAKEOVER_TEXT" > "$TAKEOVER_FILE"; fi\nexit 0\n', { mode: 0o755 })
    const r = runUpdate(f, ['--source', f.source])
    assert.notEqual(r.status, 0, 'the update was meant to fail its health check')
    assert.match(r.stderr, /restored the previous programs/)
    assert.equal(fs.readFileSync(launcher, 'utf8'), takeover)
  } finally {
    cleanupFixture(f)
  }
})

async function installWithMcp(f) {
  const { assertIsolatedDoubles } = await import('./lib/update-harness.mjs')
  f.env.WA_MCP = 'true'
  f.env.REAL_NODE = process.execPath
  fs.writeFileSync(path.join(f.stubBin, 'node'), '#!/bin/sh\nif [ "${1:-}" = sync.mjs ]; then printf "sync double\\n" >> "$STUB_LOG"; exit 0; fi\nexec "$REAL_NODE" "$@"\n', { mode: 0o755 })
  assertIsolatedDoubles(f)
  return spawnSync('/bin/bash', [path.join(SCRIPTS, '..', 'install.sh')], {
    env: f.env, encoding: 'utf8', timeout: 60000,
    input: [path.join(f.home, 'vault'), '', '', '', '', '', '', 'Y', '', '', ''].join('\n'),
  })
}

test('R11 P2-1: install.sh leaves a hand-edited launcher of another install alone', async () => {
  const { createUpdateFixture, cleanupFixture } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const files = personalShared(f, '3.x')
    const personal = path.join(f.home, 'personal vault ⚙️', 'connectors', 'whatsapp')
    fs.writeFileSync(files.launcher, HAND_EDITED['cd and exec on two lines'](personal))
    fs.writeFileSync(files.skill, '---\nname: whatsapp-recovery\n---\nhand written\n')
    const before = sharedBytes(files)
    const r = await installWithMcp(f)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, /cannot tell which install/)
    assert.deepEqual(sharedBytes(files), before)
  } finally {
    cleanupFixture(f)
  }
})

test('R11 P3-1: install.sh keeps an existing whatsapp MCP entry that runs something else', async () => {
  const { createUpdateFixture, cleanupFixture } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const mcpJson = path.join(f.home, '.mcp.json')
    const entry = `${JSON.stringify({ mcpServers: { whatsapp: { command: 'node', args: ['/somewhere/else/server.mjs'] } } }, null, 2)}\n`
    fs.writeFileSync(mcpJson, entry)
    const r = await installWithMcp(f)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, /left the existing 'whatsapp' MCP entry/i)
    assert.equal(fs.readFileSync(mcpJson, 'utf8'), entry)
  } finally {
    cleanupFixture(f)
  }
})

test('R11 P3-1: update.sh with MCP on creates no launcher when another install owns the skill', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    const files = personalShared(f, '3.x')
    fs.rmSync(files.launcher)
    delete files.launcher
    const before = sharedBytes(files)
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.ok(!fs.existsSync(path.join(f.home, '.claude', 'whatsapp-mcp.sh')), 'launcher must not be created')
    assert.deepEqual(sharedBytes(files), before)
  } finally {
    cleanupFixture(f)
  }
})

test('R11 P2-2: rollback leaves a hand-edited launcher another install wrote after the snapshot', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const personal = path.join(f.home, 'personal vault ⚙️', 'connectors', 'whatsapp')
    fs.mkdirSync(personal, { recursive: true })
    const edited = HAND_EDITED['variable path']()
    fs.writeFileSync(launcher, edited)
    const rb = runUpdate(f, ['--rollback'])
    assert.equal(rb.status, 0, rb.stdout + rb.stderr)
    assert.equal(fs.readFileSync(launcher, 'utf8'), edited)
  } finally {
    cleanupFixture(f)
  }
})

// ── R12: the owning install keeps a working MCP ──────────────────────────────
test('R12 P2-1: own 2.x launcher + hand-edited skill: the launcher is renewed and MCP stays on', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    fs.rmSync(path.join(f.scriptsDir, '.mcp-enabled')) // every 2.x install
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const skill = path.join(f.home, '.claude', 'skills', 'whatsapp-recovery', 'SKILL.md')
    fs.writeFileSync(launcher, LAUNCHER_FORMS['2.12'](f.scriptsDir))
    fs.mkdirSync(path.dirname(skill), { recursive: true })
    const editedSkill = '---\nname: whatsapp-recovery\n---\nRun `python3 "$HOME/vault/connectors/whatsapp/wa-fix.py" doctor`.\n'
    fs.writeFileSync(skill, editedSkill)
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(fs.readFileSync(launcher, 'utf8'), /^SCRIPTS_DIR="/m)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.mcp-enabled'), 'utf8'), 'true\n')
    assert.equal(fs.readFileSync(skill, 'utf8'), editedSkill)
    assert.doesNotMatch(r.stderr, /will not work/)
  } finally {
    cleanupFixture(f)
  }
})

test('R12 P2-1: an own launcher edited with $HOME keeps MCP on and ends with a plain warning', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    fs.rmSync(path.join(f.scriptsDir, '.mcp-enabled'))
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const edited = '#!/bin/bash\ncd "$HOME/vault/connectors/whatsapp" && exec node mcp-server.mjs\n'
    fs.writeFileSync(launcher, edited)
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.mcp-enabled'), 'utf8'), 'true\n')
    assert.equal(fs.readFileSync(launcher, 'utf8'), edited)
    const lines = r.stderr.trim().split('\n')
    assert.match(lines[lines.length - 1], /WARNING: WhatsApp MCP tools for this install may not work: .*whatsapp-mcp\.sh was edited by hand.*If another install on this Mac uses it, leave it in place/)
  } finally {
    cleanupFixture(f)
  }
})

test('R12 P3-1: a skill naming another folder through $HOME or ~ is not treated as abandoned', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  for (const ref of ['$HOME/personal/connectors/whatsapp', '~/personal/connectors/whatsapp']) {
    const f = createUpdateFixture({ mcp: 'true' })
    try {
      const skill = path.join(f.home, '.claude', 'skills', 'whatsapp-recovery', 'SKILL.md')
      fs.mkdirSync(path.dirname(skill), { recursive: true })
      const text = `---\nname: whatsapp-recovery\n---\nRun \`python3 "${ref}/wa-fix.py" doctor\`.\n`
      fs.writeFileSync(skill, text)
      fs.rmSync(path.join(f.home, '.claude', 'whatsapp-mcp.sh')) // nothing of this install's yet
      const r = runUpdate(f, ['--source', f.source])
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.equal(fs.readFileSync(skill, 'utf8'), text, ref)
      assert.ok(!fs.existsSync(path.join(f.home, '.claude', 'whatsapp-mcp.sh')), `launcher created next to ${ref}`)
    } finally {
      cleanupFixture(f)
    }
  }
})

test('R12 P3-2: a path only in a comment, or as the prefix of another folder, is not "mine"', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  for (const make of [
    (dir) => `#!/bin/bash\n# was: ${dir}\ncd "$HOME/elsewhere"\nexec node mcp-server.mjs\n`,
    (dir) => `#!/bin/bash\ncd "${dir}-soporte"\nexec node mcp-server.mjs\n`,
    // R13 P3-2: a longer path ending in mine, a folder with a space, a trailing comment.
    (dir) => `#!/bin/bash\ncd "/Volumes/backup${dir}"\nexec node mcp-server.mjs\n`,
    (dir) => `#!/bin/bash\ncd "${dir} viejo"\nexec node mcp-server.mjs\n`,
    (dir) => `#!/bin/bash\ncd "$HOME/elsewhere" && exec node mcp-server.mjs # moved from ${dir}\n`,
  ]) {
    const f = createUpdateFixture({ mcp: 'true' })
    try {
      fs.mkdirSync(`${f.scriptsDir}-soporte`, { recursive: true })
      const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
      const text = make(f.scriptsDir)
      fs.writeFileSync(launcher, text)
      const r = runUpdate(f, ['--source', f.source])
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.equal(fs.readFileSync(launcher, 'utf8'), text)
      assert.ok(!fs.existsSync(`${launcher}.bak`))
    } finally {
      cleanupFixture(f)
    }
  }
})

test('R12 P3-4: an own hand-edited launcher is not regenerated when its .bak cannot be written', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const edited = `#!/bin/bash\ncd "${f.scriptsDir}"\nexec /opt/homebrew/bin/node mcp-server.mjs\n`
    fs.writeFileSync(launcher, edited)
    fs.mkdirSync(`${launcher}.bak`, { mode: 0o500 }) // cp into it fails
    const r = runUpdate(f, ['--source', f.source])
    fs.chmodSync(`${launcher}.bak`, 0o700)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stderr, /could not back up/)
    assert.equal(fs.readFileSync(launcher, 'utf8'), edited)
    const lines = r.stderr.trim().split('\n')
    assert.match(lines[lines.length - 1], /still use the old launcher .*\.bak could not be written/)
  } finally {
    cleanupFixture(f)
  }
})

test('R12 P3-4: install.sh keeps a non-object whatsapp MCP entry and does not announce a registration', async () => {
  const { createUpdateFixture, cleanupFixture } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const mcpJson = path.join(f.home, '.mcp.json')
    const entry = `${JSON.stringify({ mcpServers: { whatsapp: 'disabled-by-hand' } }, null, 2)}\n`
    fs.writeFileSync(mcpJson, entry)
    const r = await installWithMcp(f)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, /left the existing 'whatsapp' MCP entry/i)
    assert.doesNotMatch(r.stdout + r.stderr, /MCP server 'whatsapp' registered/)
    assert.equal(fs.readFileSync(mcpJson, 'utf8'), entry)
  } finally {
    cleanupFixture(f)
  }
})

test('R12 P3-3: shared files written by another install during npm ci are not overwritten', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    fs.rmSync(launcher, { force: true })
    const personal = path.join(f.home, 'personal vault ⚙️', 'connectors', 'whatsapp')
    fs.mkdirSync(personal, { recursive: true })
    const takeover = LAUNCHER_FORMS['3.x'](personal)
    // The other install writes the launcher while this update runs npm ci.
    const npm = path.join(f.stubBin, 'npm')
    fs.writeFileSync(npm, fs.readFileSync(npm, 'utf8').replace('#!/bin/sh\n', '#!/bin/sh\nif [ "${1:-}" = ci ] && [ ! -f "$TAKEOVER_FILE" ]; then mkdir -p "$(dirname "$TAKEOVER_FILE")"; printf "%s" "$TAKEOVER_TEXT" > "$TAKEOVER_FILE"; fi\n'))
    f.env.TAKEOVER_FILE = launcher
    f.env.TAKEOVER_TEXT = takeover
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(fs.readFileSync(launcher, 'utf8'), takeover)
  } finally {
    cleanupFixture(f)
  }
})

test('R12 P2-1: install.sh renews its own launcher and registers MCP even with a hand-edited skill', async () => {
  const { createUpdateFixture, cleanupFixture } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const skill = path.join(f.home, '.claude', 'skills', 'whatsapp-recovery', 'SKILL.md')
    fs.mkdirSync(path.dirname(skill), { recursive: true })
    fs.writeFileSync(launcher, LAUNCHER_FORMS['2.12'](f.scriptsDir))
    const editedSkill = '---\nname: whatsapp-recovery\n---\nmy own notes, no paths\n'
    fs.writeFileSync(skill, editedSkill)
    const r = await installWithMcp(f)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(fs.readFileSync(launcher, 'utf8'), /^SCRIPTS_DIR="/m)
    assert.match(r.stdout + r.stderr, /MCP server 'whatsapp' registered/)
    assert.equal(fs.readFileSync(skill, 'utf8'), editedSkill)
  } finally {
    cleanupFixture(f)
  }
})

// ── R13: the last line never tells a second install to delete the first's launcher
test('R13 P2-1: a second install with MCP on is told it has no MCP tools, never to delete the other launcher', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  for (const keep of ['launcher', 'skill']) {
    const f = createUpdateFixture({ mcp: 'true' })
    try {
      const files = personalShared(f, '3.x')
      if (keep === 'skill') { fs.rmSync(files.launcher); delete files.launcher } // blocked by the skill only
      const before = sharedBytes(files)
      const r = runUpdate(f, ['--source', f.source])
      assert.equal(r.status, 0, r.stdout + r.stderr)
      const lines = r.stderr.trim().split('\n')
      const last = lines[lines.length - 1]
      assert.match(last, /NOTE: this install has no WhatsApp MCP tools\. .*belongs to the install at .*personal vault.*do not delete it while that install is in use/, keep)
      assert.match(last, keep === 'skill' ? /whatsapp-recovery\/SKILL\.md belongs/ : /whatsapp-mcp\.sh belongs/)
      assert.doesNotMatch(r.stderr, /move or delete|move it aside/, keep)
      assert.deepEqual(sharedBytes(files), before)
    } finally {
      cleanupFixture(f)
    }
  }
})

test('R13 P3-1: a daemon.mjs whose folder was removed is not "maybe mine": the own daemon is reported down', async () => {
  const fx = fixture()
  const soporte = makeInstall(fx, 'soporte')
  const gone = makeInstall(fx, 'removed')
  writePlists(fx, SOPORTE_LABEL, soporte)
  const gp = startDaemon(gone)
  try {
    await waitAlive(gp.pid)
    await new Promise((resolve) => setTimeout(resolve, 500)) // let node finish loading daemon.mjs
    fs.rmSync(path.join(fx.root, 'removed'), { recursive: true, force: true })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const still = spawnSync('ps', ['-p', String(gp.pid), '-o', 'stat='], { encoding: 'utf8' }).stdout.trim()
    assert.ok(still && !still.startsWith('Z'), 'the removed install\'s daemon must still be running for this test')
    const e = env(fx)
    const [pid, unknown] = JSON.parse(pyEval(soporte, e, '__import__("json").dumps(wa._daemon_scan())'))
    assert.equal(pid, null)
    assert.ok(!unknown.includes(gp.pid), `removed install's daemon counted as unknown: ${unknown}`)
    const w = watchdog(soporte, e)
    assert.equal(w.pid, '')
    assert.ok(!w.unknown.split(' ').includes(String(gp.pid)), w.unknown)
    assert.equal(doctor(soporte, e)['daemon-process'].status, 'FAIL')
  } finally {
    cleanup(fx, [gp])
  }
})

// ── R14: a folder name with " #" ─────────────────────────────────────────────
test('R14 P2-1: the owner in «José # Meta» renews its shared files on its own update', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true', vaultName: 'José # Meta' })
  try {
    fs.rmSync(path.join(f.scriptsDir, '.mcp-enabled'))
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    fs.writeFileSync(launcher, LAUNCHER_FORMS['2.12'](f.scriptsDir))
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const text = fs.readFileSync(launcher, 'utf8')
    assert.ok(text.includes(`SCRIPTS_DIR="${f.scriptsDir}"`), text)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.mcp-enabled'), 'utf8'), 'true\n')
    assert.doesNotMatch(r.stderr, /edited by hand|no WhatsApp MCP tools|may not work/)
    // A second update of the owner still recognizes the 3.x launcher it just wrote.
    const again = runUpdate(f, ['--source', f.source])
    assert.equal(again.status, 0, again.stdout + again.stderr)
    assert.doesNotMatch(again.stderr, /edited by hand|no WhatsApp MCP tools|may not work/)
  } finally {
    cleanupFixture(f)
  }
})

test('R14 P2-1: a second install never takes the shared files of an owner in «José # Meta»', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  for (const form of Object.keys(LAUNCHER_FORMS)) {
    const f = createUpdateFixture({ mcp: 'true' })
    try {
      const files = personalShared(f, form, 'José # Meta')
      const before = sharedBytes(files)
      const r = runUpdate(f, ['--source', f.source])
      assert.equal(r.status, 0, r.stdout + r.stderr)
      const lines = r.stderr.trim().split('\n')
      assert.match(lines[lines.length - 1], /NOTE: this install has no WhatsApp MCP tools\. .*belongs to the install at .*José # Meta/, form)
      assert.deepEqual(sharedBytes(files), before)
      const rb = runUpdate(f, ['--rollback'])
      assert.equal(rb.status, 0, rb.stdout + rb.stderr)
      assert.deepEqual(sharedBytes(files), before)
    } finally {
      cleanupFixture(f)
    }
  }
})

test('R14 P3-2: launchd vouching for our label wins over an odd cwd from lsof', async () => {
  const fx = fixture()
  const personal = makeInstall(fx, 'personal')
  writePlists(fx, DEFAULT_LABEL, personal)
  // lsof prints a path that does not exist (as with an escaped backslash or tab).
  const oddLsof = path.join(fx.stub, 'lsof-odd')
  fs.writeFileSync(oddLsof, '#!/bin/sh\nprintf "p1\\nfcwd\\nn/does/not/exist\\\\011here\\n"\n', { mode: 0o755 })
  const pp = startDaemon(personal)
  try {
    await waitAlive(pp.pid)
    const e = env(fx, { WA_LSOF_BIN: oddLsof, STUB_LIST_LABEL: DEFAULT_LABEL, STUB_LIST_PID: String(pp.pid) })
    assert.equal(daemonPid(personal, e), String(pp.pid))
    assert.equal(watchdog(personal, e).pid, String(pp.pid))
  } finally {
    cleanup(fx, [pp])
  }
})

test('R14 P3-3: an own launcher edited without quotes is still recognized as this install\'s', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const edited = `#!/bin/bash\ncd ${f.scriptsDir} && exec /opt/homebrew/bin/node mcp-server.mjs\n`
    fs.writeFileSync(launcher, edited)
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(fs.readFileSync(launcher, 'utf8'), /^SCRIPTS_DIR="/m)
    assert.equal(fs.readFileSync(`${launcher}.bak`, 'utf8'), edited)
  } finally {
    cleanupFixture(f)
  }
})

test('R14 P2-1: rollback leaves shared files an owner in «José # Meta» created after the snapshot', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture() // MCP off: snapshot records the launcher as absent
  try {
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const files = personalShared(f, '3.x', 'José # Meta')
    const later = sharedBytes(files)
    const rb = runUpdate(f, ['--rollback'])
    assert.equal(rb.status, 0, rb.stdout + rb.stderr)
    assert.deepEqual(sharedBytes(files), later)
  } finally {
    cleanupFixture(f)
  }
})

test('R14 P2-1: recovery of an interrupted update leaves an owner in «José # Meta» alone', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture({ mcp: 'true' })
  try {
    f.env.WA_UPDATE_HEALTH_SECONDS = '30'
    f.env.STUB_DAEMON_NEVER_START = '1'
    const { spawn } = await import('node:child_process')
    const child = spawn('/bin/bash', [f.installScript, '--source', f.source], { env: f.env, stdio: 'ignore', detached: true })
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    for (let i = 0; i < 200 && !/^SCRIPTS_DIR="/m.test(fs.existsSync(launcher) ? fs.readFileSync(launcher, 'utf8') : ''); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.match(fs.readFileSync(launcher, 'utf8'), /^SCRIPTS_DIR="/m, 'updater never wrote the launcher')
    process.kill(-child.pid, 'SIGKILL')
    await new Promise((resolve) => child.once('exit', resolve))
    const files = personalShared(f, '3.x', 'José # Meta')
    const later = sharedBytes(files)
    f.env.WA_UPDATE_HEALTH_SECONDS = '2'
    delete f.env.STUB_DAEMON_NEVER_START
    const next = runUpdate(f, ['--rollback'])
    assert.match(next.stdout + next.stderr, /interrupted transaction rolled back/)
    assert.deepEqual(sharedBytes(files), later)
  } finally {
    cleanupFixture(f)
  }
})

test('R14 P2-1: install.sh of a second install leaves an owner in «José # Meta» alone', async () => {
  const { createUpdateFixture, cleanupFixture } = await import('./lib/update-harness.mjs')
  const f = createUpdateFixture()
  try {
    const files = personalShared(f, '3.x', 'José # Meta')
    const before = sharedBytes(files)
    const r = await installWithMcp(f)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout + r.stderr, /belongs to the install at .*José # Meta/)
    assert.deepEqual(sharedBytes(files), before)
  } finally {
    cleanupFixture(f)
  }
})

test('R14 P2-1: the owner in «José # Meta» gets its own launcher back on --rollback and on interrupted recovery', async () => {
  const { createUpdateFixture, cleanupFixture, runUpdate } = await import('./lib/update-harness.mjs')
  // --rollback
  let f = createUpdateFixture({ mcp: 'true', vaultName: 'José # Meta' })
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const old = LAUNCHER_FORMS['2.12'](f.scriptsDir)
    fs.writeFileSync(launcher, old)
    const r = runUpdate(f, ['--source', f.source])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.notEqual(fs.readFileSync(launcher, 'utf8'), old)
    const rb = runUpdate(f, ['--rollback'])
    assert.equal(rb.status, 0, rb.stdout + rb.stderr)
    assert.equal(fs.readFileSync(launcher, 'utf8'), old, 'rollback')
  } finally {
    cleanupFixture(f)
  }
  // recovery after SIGKILL
  f = createUpdateFixture({ mcp: 'true', vaultName: 'José # Meta' })
  try {
    const launcher = path.join(f.home, '.claude', 'whatsapp-mcp.sh')
    const old = LAUNCHER_FORMS['2.12'](f.scriptsDir)
    fs.writeFileSync(launcher, old)
    f.env.WA_UPDATE_HEALTH_SECONDS = '30'
    f.env.STUB_DAEMON_NEVER_START = '1'
    const { spawn } = await import('node:child_process')
    const child = spawn('/bin/bash', [f.installScript, '--source', f.source], { env: f.env, stdio: 'ignore', detached: true })
    for (let i = 0; i < 200 && !/^SCRIPTS_DIR="/m.test(fs.readFileSync(launcher, 'utf8')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.match(fs.readFileSync(launcher, 'utf8'), /^SCRIPTS_DIR="/m, 'updater never wrote the launcher')
    process.kill(-child.pid, 'SIGKILL')
    await new Promise((resolve) => child.once('exit', resolve))
    f.env.WA_UPDATE_HEALTH_SECONDS = '2'
    delete f.env.STUB_DAEMON_NEVER_START
    const next = runUpdate(f, ['--rollback'])
    assert.match(next.stdout + next.stderr, /interrupted transaction rolled back/)
    assert.equal(fs.readFileSync(launcher, 'utf8'), old, 'recovery')
  } finally {
    cleanupFixture(f)
  }
})
