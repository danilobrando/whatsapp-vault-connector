// Mac launchd recovery, watchdog policy, and durable health regressions.
// All launchctl, process inspection, network, and alert calls are doubled here.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DAEMON_SOURCE = fs.readFileSync(path.join(SCRIPTS, 'daemon.mjs'), 'utf8')

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mac-recovery-'))
  const home = path.join(root, 'home')
  const dir = path.join(root, 'install', 'connectors', 'whatsapp')
  const bin = path.join(root, 'bin')
  const agents = path.join(home, 'Library', 'LaunchAgents')
  const loaded = path.join(root, 'loaded-jobs')
  const calls = path.join(root, 'launchctl.log')
  const alert = path.join(root, 'alert.log')
  fs.mkdirSync(agents, { recursive: true })
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(loaded, '')
  for (const name of ['wa-fix.py', 'wa-watchdog.sh']) fs.copyFileSync(path.join(SCRIPTS, name), path.join(dir, name))
  fs.writeFileSync(path.join(dir, 'run-daemon.sh'), '#!/bin/bash\n')
  fs.writeFileSync(path.join(dir, 'daemon.mjs'), 'setInterval(() => {}, 1 << 30)\n')
  fs.mkdirSync(path.join(dir, 'baileys_auth'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'baileys_auth', 'creds.json'), '{}\n')
  const daemonLabel = 'com.example.connector.daemon'
  const watchdogLabel = 'com.example.connector.watchdog'
  const xml = (label, args, working = '') => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(a => `<string>${a}</string>`).join('')}</array>
${working ? `<key>WorkingDirectory</key><string>${working}</string>` : ''}</dict></plist>`
  const daemonPlist = path.join(agents, `${daemonLabel}.plist`)
  const watchdogPlist = path.join(agents, `${watchdogLabel}.plist`)
  fs.writeFileSync(daemonPlist, xml(daemonLabel, ['/bin/bash', path.join(dir, 'run-daemon.sh')], dir))
  fs.writeFileSync(watchdogPlist, xml(watchdogLabel, ['/bin/bash', path.join(dir, 'wa-watchdog.sh')]))
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 })
  stub('launchctl', `#!/bin/bash
echo "$*" >> "$STUB_LAUNCHCTL_LOG"
case "$1" in
  print) label="\${2##*/}"; [ "$label" = "$STUB_DAEMON_LABEL" ] || [ "$label" = "$STUB_WATCHDOG_LABEL" ] || exit 113; [ "\${STUB_PRINT_UNKNOWN:-0}" = 1 ] && { echo 'launchctl operation failed' >&2; exit 113; }; while IFS= read -r line; do [ "$line" = "$label" ] && exit 0; done < "$STUB_LOADED"; echo 'Could not find service' >&2; exit 113 ;;
  bootstrap) [ "\${STUB_BOOTSTRAP_FAIL:-0}" = 1 ] && exit 113; basename "$3" .plist >> "$STUB_LOADED"; exit 0 ;;
  bootout) grep -vx "\${2##*/}" "$STUB_LOADED" > "$STUB_LOADED.t"; mv "$STUB_LOADED.t" "$STUB_LOADED"; exit 0 ;;
  kickstart) exit 0 ;;
  list) if [ -n "\${STUB_PID:-}" ]; then printf '{\n\t"Label" = "%s";\n\t"PID" = %s;\n};\n' "$2" "$STUB_PID"; exit 0; fi; exit 113 ;;
esac
exit 113
`)
  stub('ps', `#!/bin/bash
if [ "$1" = -p ] && kill -0 "$2" 2>/dev/null; then if [ "\${STUB_PROCESS_KIND:-daemon}" = sync ]; then printf 'node sync.mjs\n'; else printf 'node daemon.mjs\n'; fi; exit 0; fi
exit 1
`)
  stub('pgrep', `#!/bin/bash
case "$*" in *sync.mjs*) [ -n "\${STUB_SYNC_PID:-}" ] || exit 1; printf '%s\n' "$STUB_SYNC_PID" ;; *) [ -n "\${STUB_PID:-}" ] || exit 1; printf '%s\n' "$STUB_PID" ;; esac
`)
  stub('lsof', `#!/bin/bash
 [ "\${STUB_NO_CWD:-0}" != 1 ] || { printf 'p%s\n' "$2"; exit 0; }
printf 'p%s\nn%s\n' "$2" "$STUB_SCRIPT_DIR"
`)
  stub('curl', `#!/bin/bash
echo "$*" >> "$STUB_CURL_LOG"
printf '%s' "\${STUB_HTTP_CODE:-000}"
[ "\${STUB_HTTP_CODE:-000}" != 000 ]
`)
  stub('sleep', '#!/bin/sh\nexit 0\n')
  stub('osascript', '#!/bin/sh\n[ "${STUB_LOCAL_FAIL:-0}" != 1 ]\n')
  stub('capture-alert', `#!/bin/bash
 [ "\${STUB_ALERT_FAIL:-0}" != 1 ] || exit 1
printf '%s\\n' "$1" >> "$STUB_ALERT_LOG"
cat >> "$STUB_ALERT_LOG"
printf '\\n---\\n' >> "$STUB_ALERT_LOG"
`)
  const env = {
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    STUB_LAUNCHCTL_LOG: calls,
    STUB_LOADED: loaded,
    STUB_DAEMON_LABEL: daemonLabel,
    STUB_WATCHDOG_LABEL: watchdogLabel,
    STUB_TARGET: path.join(root, 'target'),
    STUB_SCRIPT_DIR: dir,
    STUB_CURL_LOG: path.join(root, 'curl.log'),
    STUB_ALERT_LOG: alert,
    WA_LSOF_BIN: path.join(bin, 'lsof'),
    WA_ALERT_COMMAND: path.join(bin, 'capture-alert'),
    WA_WATCHDOG_PLIST: watchdogPlist,
    ALERT_EMAIL: '',
    WA_MAIL_SENDER: '',
  }
  return { root, home, dir, bin, loaded, calls, alert, daemonLabel, watchdogLabel, daemonPlist, watchdogPlist, env }
}

function cleanup(f) { fs.rmSync(f.root, { recursive: true, force: true }) }
function call(f, cmd, args = [], extra = {}) {
  return spawnSync(cmd, args, { cwd: f.dir, env: { ...f.env, ...extra }, encoding: 'utf8', timeout: 60000 })
}
function calls(f) { return fs.existsSync(f.calls) ? fs.readFileSync(f.calls, 'utf8') : '' }
function writeLoaded(f, labels) { fs.writeFileSync(f.loaded, labels.join('\n') + (labels.length ? '\n' : '')) }
function writeHeartbeat(f, data) {
  const p = path.join(f.dir, '.daemon_heartbeat')
  fs.writeFileSync(p, JSON.stringify({ ts: new Date().toISOString(), ...data }))
  return p
}
function plistScript(f) {
  const source = JSON.stringify(path.join(f.dir, 'wa-fix.py'))
  return `import importlib.util\np=${source}\ns=importlib.util.spec_from_file_location('wa_fix',p)\nw=importlib.util.module_from_spec(s);s.loader.exec_module(w)\n`
}

test('A: wa-fix bootstraps unloaded verified jobs, pause unloads only the daemon and expires by itself, resume loads them, and a live update lock blocks fix actions', () => {
  const f = fixture()
  try {
    const doctor = call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'doctor', '--json'])
    assert.ok(doctor.stdout, `doctor status ${doctor.status}: ${doctor.stderr}`)
    assert.equal(doctor.status, 1, doctor.stderr)
    const checks = JSON.parse(doctor.stdout).checks
    assert.equal(checks.find(c => c.name === 'watchdog-job').status, 'FAIL')
    assert.equal(checks.find(c => c.name === 'daemon-job').status, 'FAIL')
    const code = `${plistScript(f)}
seen=[0]
def fake_pid():
 seen[0]+=1
 return None if seen[0]<2 else 123
w._daemon_pid=fake_pid
w.time.sleep=lambda _:None
def checks():
 out=[]
 for name,label,fix in [('daemon-job',w.DAEMON_LABEL,w._fix_kickstart_daemon),('watchdog-job',w.WATCHDOG_LABEL,w._fix_load_watchdog)]:
  status='PASS' if w._launchctl_loaded(label,True) else 'FAIL'
  out.append(w.CheckResult(status,name,'test fixture',fix_auto=None if status=='PASS' else fix))
 return out
w.run_checks=checks
from types import SimpleNamespace
raise SystemExit(w.cmd_fix(SimpleNamespace(quiet=True)))
`
    const recovered = call(f, 'python3', ['-c', code])
    assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout)
    assert.ok(calls(f).includes(`bootstrap gui/${process.getuid()} ${f.daemonPlist}`))
    assert.ok(calls(f).includes(`bootstrap gui/${process.getuid()} ${f.watchdogPlist}`))
    assert.doesNotMatch(calls(f), /kickstart/)

    writeLoaded(f, [f.daemonLabel, f.watchdogLabel])
    const pause = `${plistScript(f)}\nfrom types import SimpleNamespace\nraise SystemExit(w.cmd_pause(SimpleNamespace(hours=2)))\n`
    assert.equal(call(f, 'python3', ['-c', pause]).status, 0)
    const expiry = Number(fs.readFileSync(path.join(f.dir, '.wa-paused'), 'utf8').trim())
    assert.ok(expiry > Date.now() / 1000 + 7000 && expiry < Date.now() / 1000 + 7300)
    assert.equal(fs.readFileSync(f.loaded, 'utf8').trim(), f.watchdogLabel, 'the watchdog must survive a pause')
    const pausedDoctor = call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'doctor', '--json'])
    assert.equal(JSON.parse(pausedDoctor.stdout).checks.find(c => c.name === 'service-pause').status, 'WARN')
    const beforeWatchdog = calls(f)
    const pausedWatchdog = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')])
    assert.equal(pausedWatchdog.status, 0, pausedWatchdog.stderr)
    assert.doesNotMatch(calls(f).slice(beforeWatchdog.length), /bootstrap|kickstart|bootout/)
    const before = calls(f)
    const skipped = call(f, 'python3', ['-c', `${plistScript(f)}\nprint(w._fix_kickstart_daemon()[0])\nprint(w._fix_load_watchdog()[0])`])
    assert.equal(skipped.status, 0, skipped.stderr)
    assert.doesNotMatch(calls(f).slice(before.length), /bootstrap|kickstart|bootout/, 'valid pause must block launchctl actions')
    fs.writeFileSync(path.join(f.dir, '.wa-paused'), String(Math.floor(Date.now() / 1000) - 5))
    const afterExpiry = calls(f).length
    assert.equal(call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')]).status, 0)
    assert.ok(calls(f).slice(afterExpiry).includes(`bootstrap gui/${process.getuid()} ${f.daemonPlist}`), 'an expired pause must start the daemon again by itself')
    writeLoaded(f, [f.daemonLabel])
    assert.equal(call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'ensure-watchdog']).status, 0)
    assert.match(fs.readFileSync(f.loaded, 'utf8'), /watchdog/)
    writeLoaded(f, [])
    const invalidPause = `${plistScript(f)}
from pathlib import Path
Path(w.PAUSE_FILE).write_text('not-an-epoch')
assert w._pause_until() is None
Path(w.PAUSE_FILE).write_text(str(int(w.time.time())-1))
assert w._pause_until() is None
`
    assert.equal(call(f, 'python3', ['-c', invalidPause]).status, 0)
    fs.writeFileSync(path.join(f.dir, '.wa-paused'), String(expiry))
    const resume = `${plistScript(f)}\nw._daemon_pid=lambda:123\nw.time.sleep=lambda _:None\nfrom types import SimpleNamespace\nraise SystemExit(w.cmd_resume(SimpleNamespace()))\n`
    assert.equal(call(f, 'python3', ['-c', resume]).status, 0)
    assert.equal(fs.existsSync(path.join(f.dir, '.wa-paused')), false)
    assert.match(fs.readFileSync(f.loaded, 'utf8'), /com\.example\.connector\.(daemon|watchdog)/)

    const lock = path.join(f.dir, '.update-lock')
    fs.mkdirSync(lock)
    const lockCheck = `${plistScript(f)}\nfrom pathlib import Path\nPath(w.UPDATE_LOCK_DIR/'owner-pid').write_text(str(__import__('os').getpid()))\nPath(w.UPDATE_LOCK_DIR/'started-at').write_text(str(w.time.time()))\nprint(w._bootstrap_job(w.DAEMON_LABEL,w.LAUNCHD_PLIST,True))\nprint(w._fix_kickstart_daemon())\nprint(w._fix_load_watchdog())\n`
    const beforeLock = calls(f)
    assert.equal(call(f, 'python3', ['-c', lockCheck]).status, 0)
    assert.equal(calls(f), beforeLock, 'a live updater lock must block fix launchctl actions')
  } finally { cleanup(f) }
})

test('fix --quiet names each check that remains FAIL or UNKNOWN', () => {
  const f = fixture()
  try {
    const code = plistScript(f) + `
from types import SimpleNamespace
import contextlib,io
remaining=[w.CheckResult('FAIL','daemon-job','unloaded'),w.CheckResult('UNKNOWN','watchdog-job','unknown')]
w.run_checks=lambda: remaining
w._log_event=lambda *_a,**_k: None
err=io.StringIO()
with contextlib.redirect_stderr(err): result=w.cmd_fix(SimpleNamespace(quiet=True))
assert result==1
assert 'checks still daemon-job, watchdog-job' in err.getvalue()
`
    const result = call(f, 'python3', ['-c', code])
    assert.equal(result.status, 0, result.stderr || result.stdout)
  } finally { cleanup(f) }
})

test('repair owns the update lock, clears an active pause only after confirmation, and releases on return', () => {
  const f = fixture()
  try {
    const code = plistScript(f) + '\n' + [
      'from types import SimpleNamespace', 'import os,time',
      'w.PAUSE_FILE.write_text(str(int(time.time())+3600))',
      "import builtins; builtins.input=lambda _: 'n'",
      'assert w.cmd_repair(SimpleNamespace(yes=False))==1',
      'assert w.PAUSE_FILE.exists() and not w.UPDATE_LOCK_DIR.exists()',
      "builtins.input=lambda _: 'y'",
      'def finish(_args):',
      " assert w.UPDATE_LOCK_DIR.is_dir()",
      " assert int((w.UPDATE_LOCK_DIR/'owner-pid').read_text())==os.getpid()",
      ' assert not w.PAUSE_FILE.exists()', ' return 0',
      'w._cmd_repair_locked=finish',
      'assert w.cmd_repair(SimpleNamespace(yes=True))==0',
      'assert not w.UPDATE_LOCK_DIR.exists()',
      'w.UPDATE_LOCK_DIR.mkdir()',
      "(w.UPDATE_LOCK_DIR/'owner-pid').write_text(str(os.getpid()))",
      "(w.UPDATE_LOCK_DIR/'started-at').write_text(str(time.time()))",
      "w._cmd_repair_locked=lambda _: (_ for _ in ()).throw(AssertionError('must refuse live lock'))",
      'assert w.cmd_repair(SimpleNamespace(yes=True))==2',
      'assert w.UPDATE_LOCK_DIR.exists()',
    ].join('\n')
    const result = call(f, 'python3', ['-c', code])
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /Cleared the active pause/)
    assert.match(result.stderr, /another update, repair, or install holds/)
    const source = fs.readFileSync(path.join(f.dir, 'wa-fix.py'), 'utf8')
    assert.ok(source.lastIndexOf('_release_update_lock()\n    try:\n        subprocess.run(["launchctl", "load"') > source.indexOf('def _repair_steps'))
  } finally { cleanup(f) }
})

test('pause sends SIGTERM after bootout and fails when this install daemon ignores it', () => {
  const f = fixture()
  try {
    const run = (sequence) => call(f, 'python3', ['-c', plistScript(f) + `
from types import SimpleNamespace
seq=${JSON.stringify(sequence)}
sent=[]
w._launchctl_loaded=lambda *_: True
w.subprocess.run=lambda *_a,**_k: None
w._fix_load_watchdog=lambda: (True,'loaded')
w._daemon_pid=lambda: seq.pop(0) if len(seq)>1 else seq[0]
w.os.kill=lambda pid,sig: sent.append((pid,sig))
w.time.sleep=lambda _: None
result=w.cmd_pause(SimpleNamespace(hours=1))
assert sent==[(123,15)]
raise SystemExit(result)
`])
    const stopped = run([123, 0])
    assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout)
    const stuck = run([123])
    assert.equal(stuck.status, 1, stuck.stderr || stuck.stdout)
    assert.match(stuck.stderr, /did not stop after SIGTERM/)
  } finally { cleanup(f) }
})

test('wa-fix never bootstraps beside this install sync.mjs and distinguishes launchctl unknown from not loaded', () => {
  const f = fixture()
  const proc = spawn('/bin/sleep', ['60'], { stdio: 'ignore' })
  try {
    const code = plistScript(f) + '\nw._sync_process_running=lambda: True\nassert w._bootstrap_job(w.DAEMON_LABEL,w.LAUNCHD_PLIST,True)[0] is False\nassert w._fix_kickstart_daemon()[0] is False\n'
    const before = calls(f)
    const blocked = call(f, 'python3', ['-c', code])
    assert.equal(blocked.status, 0, blocked.stderr)
    assert.equal(calls(f), before)
    const unknownCwd = call(f, 'python3', ['-c', plistScript(f) + "\nw._runs_sync_mjs=lambda _pid: ['node','sync.mjs']\nw._pid_cwd=lambda _pid: None\nassert w._sync_identity(123)==w.NOT_OURS\n"])
    assert.equal(unknownCwd.status, 0, unknownCwd.stderr)

    writeHeartbeat(f, { pid: proc.pid, connected: true, state: 'CONNECTED' })
    const fresh = call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'doctor', '--json'], { STUB_PID: String(proc.pid) })
    assert.equal(fresh.status, 1, fresh.stderr)
    const daemonJob = JSON.parse(fresh.stdout).checks.find(c => c.name === 'daemon-job')
    assert.equal(daemonJob.status, 'WARN')
    assert.equal(daemonJob.remediation, null)

    const unknown = call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'doctor', '--json'], { STUB_PRINT_UNKNOWN: '1' })
    assert.equal(unknown.status, 1, unknown.stderr)
    assert.equal(JSON.parse(unknown.stdout).checks.find(c => c.name === 'daemon-job').status, 'UNKNOWN')
    assert.doesNotMatch(calls(f), /bootstrap|kickstart/)
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
})

test('B: the breaker backs off to one dead-daemon retry every 30 minutes instead of stopping forever', () => {
  const f = fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    fs.writeFileSync(path.join(f.dir, '.wa-health.jsonl'), Array.from({ length: 10 }, (_, i) => JSON.stringify({ epoch: now - 600 - i, kickstarted: true })).join('\n') + '\n')
    const first = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')])
    assert.equal(first.status, 0, first.stderr)
    assert.doesNotMatch(calls(f), /bootstrap|kickstart/)
    assert.match(fs.readFileSync(path.join(f.dir, 'logs/watchdog.log'), 'utf8'), /CIRCUIT BREAKER BACKOFF/)
    fs.writeFileSync(path.join(f.dir, '.wa-health.jsonl'), Array.from({ length: 10 }, (_, i) => JSON.stringify({ epoch: now - 1900 - i, kickstarted: true })).join('\n') + '\n')
    const second = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')])
    assert.equal(second.status, 0, second.stderr)
    assert.match(calls(f), /bootstrap gui\/\d+ .*com\.example\.connector\.daemon\.plist/)
  } finally { cleanup(f) }
})

function fakeDaemon(f) {
  const p = spawn('/bin/sleep', ['60'], { stdio: 'ignore' })
  writeLoaded(f, [f.daemonLabel])
  return p
}

test('C: a long connected=false state restarts only with a fresh heartbeat, reachable web endpoint, and awake machine', () => {
  const f = fixture()
  const proc = fakeDaemon(f)
  try {
    const list = call(f, path.join(f.bin, 'launchctl'), ['list', f.daemonLabel], { STUB_PID: String(proc.pid) })
    assert.match(list.stdout, /"PID" = \d+/)
    const print = call(f, path.join(f.bin, 'launchctl'), ['print', `gui/${process.getuid()}/${f.daemonLabel}`], { STUB_PID: String(proc.pid) })
    assert.equal(print.status, 0, fs.readFileSync(f.loaded, 'utf8'))
    writeHeartbeat(f, { connected: false, state: 'RECONNECTING', disconnectedSince: new Date(Date.now() - 16 * 60 * 1000).toISOString() })
    const noNetwork = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid), STUB_HTTP_CODE: '000' })
    assert.equal(noNetwork.status, 0, noNetwork.stderr)
    assert.doesNotMatch(calls(f), /kickstart/)
    fs.writeFileSync(path.join(f.dir, '.wa-watchdog-last-run'), String(Math.floor(Date.now() / 1000) - 1901))
    const justSlept = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid), STUB_HTTP_CODE: '200' })
    assert.equal(justSlept.status, 0, justSlept.stderr)
    assert.doesNotMatch(calls(f), /kickstart/)
    const offline = fs.readFileSync(f.calls, 'utf8')
    const reachable = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid), STUB_HTTP_CODE: '200' })
    assert.equal(reachable.status, 0, reachable.stderr)
    assert.doesNotMatch(calls(f).slice(offline.length), /kickstart/, 'one reachable probe does not satisfy five continuous minutes')
    const reachState = path.join(f.dir, '.wa-watchdog-reachable')
    const unreachable = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid), STUB_HTTP_CODE: '000' })
    assert.equal(unreachable.status, 0, unreachable.stderr)
    assert.equal(fs.existsSync(reachState), false, 'unreachable clears the continuous-reachability timer')
    fs.writeFileSync(reachState, String(Math.floor(Date.now() / 1000) - 301))
    const waited = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid), STUB_HTTP_CODE: '200' })
    assert.equal(waited.status, 0, waited.stderr)
    assert.match(calls(f).slice(offline.length), /kickstart -k gui\/\d+\/com\.example\.connector\.daemon/)
    assert.match(fs.readFileSync(f.env.STUB_CURL_LOG, 'utf8'), /--max-time 5/)
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
})

test('D: LOGGED_OUT is visible and sends one phone re-pair alert without restarting or deleting credentials', () => {
  assert.match(DAEMON_SOURCE, /loggedOutDormant = matchingLoggedOutMarker\(\)/)
  assert.match(DAEMON_SOURCE, /if \(!servicePaused && !loggedOutDormant\) await connect\(\)/)
  const plist = fs.readFileSync(path.join(SCRIPTS, '..', 'templates', 'whatsapp-daemon.plist.template'), 'utf8')
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/)
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/)
  const f = fixture()
  const proc = fakeDaemon(f)
  try {
    writeHeartbeat(f, { connected: false, state: 'LOGGED_OUT', disconnectedSince: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
    const first = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid) })
    assert.equal(first.status, 0, first.stderr)
    const alert1 = fs.readFileSync(f.alert, 'utf8')
    assert.match(alert1, /re-pairing needs your phone/i)
    assert.match(alert1, /wa-fix\.py.*repair/)
    assert.doesNotMatch(calls(f), /kickstart/)
    assert.equal(fs.existsSync(path.join(f.dir, 'baileys_auth', 'creds.json')), true)
    const doctor = call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'doctor', '--json'], { STUB_PID: String(proc.pid) })
    assert.ok(doctor.stdout, doctor.stderr)
    const checked = JSON.parse(doctor.stdout).checks
    assert.match(checked.find(c => c.name === 'wa-connection').detail, /Re-pairing needs the phone/)
    const state = checked.find(c => c.name === 'daemon-state')
    assert.equal(state.status, 'FAIL')
    assert.match(state.remediation, /wa-fix\.py repair/)
    assert.equal(JSON.parse(doctor.stdout).escalate, 'repair')
    assert.equal(doctor.status, 2)
    const second = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid) })
    assert.equal(second.status, 0, second.stderr)
    assert.equal(fs.readFileSync(f.alert, 'utf8'), alert1, 'logged-out alert is sent once until credentials change')
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
})

test('logout dormancy persists through missing, invalid, and unregistered credentials until a registered credential changes', () => {
  const a = DAEMON_SOURCE.indexOf('// >>> runtime-recovery-state')
  const b = DAEMON_SOURCE.indexOf('// <<< runtime-recovery-state', a)
  assert.ok(a >= 0 && b > a)
  const f = fixture()
  try {
    const auth = path.join(f.root, 'dormant-auth')
    const marker = path.join(f.root, '.wa-logged-out')
    fs.writeFileSync(marker, JSON.stringify({ fingerprint: 'prior-credential' }))
    const recovery = new Function('fs', 'path', 'crypto', '__dir', 'AUTH_DIR', 'LOGGED_OUT_FILE', 'HEARTBEAT_FILE', 'logger', 'process', 'inboundHealth', `
      const decryptFingerprintKey = Buffer.alloc(32, 9)
      ${DAEMON_SOURCE.slice(a, b)}
      return { authCredentialFingerprint, matchingLoggedOutMarker }
    `)(fs, path, cryptoModule, f.root, auth, marker, path.join(f.root, '.daemon_heartbeat'), { warn() {} }, process, () => ({}))
    assert.equal(recovery.matchingLoggedOutMarker(), true, 'missing auth after logout stays dormant')
    fs.mkdirSync(auth)
    assert.equal(recovery.matchingLoggedOutMarker(), true, 'missing creds stays dormant')
    fs.writeFileSync(path.join(auth, 'creds.json'), '{broken')
    assert.equal(recovery.matchingLoggedOutMarker(), true, 'invalid creds stays dormant')
    fs.writeFileSync(path.join(auth, 'creds.json'), JSON.stringify({ me: {} }))
    assert.equal(recovery.matchingLoggedOutMarker(), true, 'unregistered creds stays dormant')
    const creds = JSON.stringify({ me: { id: 'registered-id@s.whatsapp.net' }, changed: false })
    fs.writeFileSync(path.join(auth, 'creds.json'), creds)
    fs.writeFileSync(marker, JSON.stringify({ fingerprint: recovery.authCredentialFingerprint() }))
    assert.equal(recovery.matchingLoggedOutMarker(), true)
    fs.writeFileSync(path.join(auth, 'creds.json'), JSON.stringify({ me: { id: 'registered-id@s.whatsapp.net' }, changed: true }))
    assert.equal(recovery.matchingLoggedOutMarker(), false)
    assert.equal(fs.existsSync(marker), false)
  } finally { cleanup(f) }
})

test('logged-out alerts retry a failed configured channel, stay a notice after delivery, and skip restart-budget noise', () => {
  const f = fixture()
  const proc = fakeDaemon(f)
  try {
    writeHeartbeat(f, { connected: false, state: 'LOGGED_OUT', crashes1h: 9, disconnectedSince: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
    fs.writeFileSync(path.join(f.dir, '.wa-health.jsonl'), Array.from({ length: 6 }, (_, i) => JSON.stringify({ epoch: Math.floor(Date.now() / 1000) - 100 - i, kickstarted: true })).join('\n') + '\n')
    const failed = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid), STUB_ALERT_FAIL: '1' })
    assert.equal(failed.status, 0, failed.stderr)
    const alerted = path.join(f.dir, '.wa-logged-out-alerted')
    assert.equal(fs.existsSync(alerted), false, 'a failed configured channel does not suppress the retry')
    const first = JSON.parse(fs.readFileSync(path.join(f.dir, '.wa-health.jsonl'), 'utf8').trim().split('\n').at(-1))
    assert.match(first.failKeys, /logged-out/)
    assert.doesNotMatch(first.failKeys, /reinicios-altos/)

    fs.writeFileSync(path.join(f.dir, '.wa-alert-state'), `${Math.floor(Date.now() / 1000) - 21601}\nlogged-out\n`)
    const delivered = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid) })
    assert.equal(delivered.status, 0, delivered.stderr)
    assert.equal(fs.existsSync(alerted), true)
    const quiet = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid) })
    assert.equal(quiet.status, 0, quiet.stderr)
    const latest = JSON.parse(fs.readFileSync(path.join(f.dir, '.wa-health.jsonl'), 'utf8').trim().split('\n').at(-1))
    assert.equal(latest.verdict, 'QUIET')
    assert.match(latest.noticeKeys, /logged-out/)
    assert.equal(latest.failKeys, null)
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
})

test('without a durable channel, logout is marked alerted only after local notification succeeds', () => {
  const f = fixture()
  const proc = fakeDaemon(f)
  try {
    writeHeartbeat(f, { connected: false, state: 'LOGGED_OUT' })
    const marker = path.join(f.dir, '.wa-logged-out-alerted')
    const failed = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], {
      STUB_PID: String(proc.pid), WA_ALERT_COMMAND: '', ALERT_EMAIL: '', STUB_LOCAL_FAIL: '1',
    })
    assert.equal(failed.status, 0, failed.stderr)
    assert.equal(fs.existsSync(marker), false)
    fs.rmSync(path.join(f.dir, '.wa-alert-state'), { force: true })
    const delivered = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], {
      STUB_PID: String(proc.pid), WA_ALERT_COMMAND: '', ALERT_EMAIL: '',
    })
    assert.equal(delivered.status, 0, delivered.stderr)
    assert.equal(fs.existsSync(marker), true)
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
})

test('install refuses a live update lock before any launchd unload', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-install-lock-'))
  try {
    const installSource = fs.readFileSync(path.join(SCRIPTS, '..', 'install.sh'), 'utf8')
    for (const entry of ['.wa-paused*', '.wa-logged-out', '.wa-logged-out-alerted', '.daemon_heartbeat.tmp-*', '.daemon_heartbeat.logout-*', '.wa-watchdog-reachable', '.update-lock*/', 'logs/']) {
      assert.match(installSource, new RegExp(entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    }
    const home = path.join(root, 'home')
    const vault = path.join(root, 'vault')
    const scripts = path.join(vault, 'connectors', 'whatsapp')
    const bin = path.join(root, 'bin')
    const log = path.join(root, 'launchctl.log')
    fs.mkdirSync(scripts, { recursive: true })
    fs.mkdirSync(bin, { recursive: true })
    const lock = path.join(scripts, '.update-lock')
    fs.mkdirSync(lock)
    fs.writeFileSync(path.join(lock, 'owner-pid'), `${process.pid}\n`)
    fs.writeFileSync(path.join(lock, 'started-at'), `${Date.now() / 1000}\n`)
    fs.writeFileSync(path.join(bin, 'launchctl'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$INSTALL_LAUNCHCTL_LOG"\n', { mode: 0o755 })
    const result = spawnSync('/bin/bash', [path.join(SCRIPTS, '..', 'install.sh')], {
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, INSTALL_LAUNCHCTL_LOG: log },
      input: `${vault}\n\n\n\n\n\n\nY\n`, encoding: 'utf8', timeout: 30000,
    })
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}\n${result.stderr}`, /another update, repair, or install holds/)
    assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', '')
    assert.equal(fs.existsSync(lock), true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('failed bootstrap counts as an attempt and reports service-no-carga with repair guidance', () => {
  const f = fixture()
  try {
    const first = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], {
      STUB_BOOTSTRAP_FAIL: '1', WA_KICKSTART_BUDGET: '1', WA_KICKSTART_BREAKER: '1',
    })
    assert.equal(first.status, 0, first.stderr)
    const alert = fs.readFileSync(f.alert, 'utf8')
    assert.match(alert, /DAEMON DID NOT START/)
    assert.match(alert, /System Settings > General > Login Items & Extensions/)
    assert.match(alert, /wa-fix\.py' fix/)
    const health = path.join(f.dir, '.wa-health.jsonl')
    const rows = fs.readFileSync(health, 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(rows.at(-1).kickstarted, true)
    assert.match(rows.at(-1).failKeys, /servicio-no-carga/)

    const callCount = (calls(f).match(/bootstrap/g) || []).length
    const second = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], {
      STUB_BOOTSTRAP_FAIL: '1', WA_KICKSTART_BUDGET: '1', WA_KICKSTART_BREAKER: '1',
    })
    assert.equal(second.status, 0, second.stderr)
    assert.equal((calls(f).match(/bootstrap/g) || []).length, callCount, 'the failed attempt enters breaker backoff')
    const last = fs.readFileSync(health, 'utf8').trim().split('\n').map(JSON.parse).at(-1)
    assert.match(last.failKeys, /reinicios-altos/)
  } finally { cleanup(f) }
})

test('watchdog leaves a pairing sync alone and does not claim health when no restart succeeds', () => {
  const f = fixture()
  const proc = spawn('/bin/sleep', ['60'], { stdio: 'ignore' })
  try {
    const run = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_SYNC_PID: String(proc.pid), STUB_PROCESS_KIND: 'sync' })
    assert.equal(run.status, 0, run.stderr)
    assert.doesNotMatch(calls(f), /bootstrap|kickstart/)
    const health = JSON.parse(fs.readFileSync(path.join(f.dir, '.wa-health.jsonl'), 'utf8').trim())
    assert.equal(health.reason, 'pairing')
    assert.equal(health.verdict, 'QUIET')
    assert.match(health.noticeKeys, /servicio-en-mantenimiento/)
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
})

test('watchdog respects a live update lock and records maintenance instead of healthy or no-load failure', () => {
  const f = fixture()
  try {
    const lock = path.join(f.dir, '.update-lock')
    fs.mkdirSync(lock)
    fs.writeFileSync(path.join(lock, 'owner-pid'), `${process.pid}\n`)
    fs.writeFileSync(path.join(lock, 'started-at'), `${Date.now() / 1000}\n`)
    const run = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')])
    assert.equal(run.status, 0, run.stderr)
    assert.doesNotMatch(calls(f), /bootstrap|kickstart/)
    const health = JSON.parse(fs.readFileSync(path.join(f.dir, '.wa-health.jsonl'), 'utf8').trim())
    assert.equal(health.verdict, 'QUIET')
    assert.match(health.noticeKeys, /servicio-en-mantenimiento/)
    assert.doesNotMatch(health.failKeys || '', /servicio-no-carga/)
  } finally { cleanup(f) }
})

test('E: decrypt retries deduplicate by secret HMAC, then recover once after the vault append path', () => {
  const a = DAEMON_SOURCE.indexOf('// >>> message-failure-accounting')
  const b = DAEMON_SOURCE.indexOf('// <<< message-failure-accounting', a)
  assert.ok(a >= 0 && b > a)
  const helpers = DAEMON_SOURCE.slice(a, b)
  const accounting = new Function('crypto', `
    let decryptFingerprintKey = Buffer.alloc(32, 7)
    const decryptFailRing = [], decryptRecoveredRing = []
    const startedAt = new Date(Date.now() - 600000).toISOString()
    const DECRYPT_GRACE_MS = 180000
    const jidBare = jid => String(jid || '').split('@')[0].split(':')[0]
    ${helpers}
    return { decryptFailRing, decryptRecoveredRing, pushDecryptFail, recoverDecryptFail }
  `)(cryptoModule)
  assert.equal(accounting.pushDecryptFail('group@g.us', 'synthetic-message-id', 'Invalid PreKey ID'), true)
  assert.equal(accounting.pushDecryptFail('group@g.us', 'synthetic-message-id', 'Invalid PreKey ID'), false)
  assert.equal(accounting.decryptFailRing.length, 1)
  assert.doesNotMatch(JSON.stringify(accounting.decryptFailRing), /synthetic-message-id/)
  assert.equal(accounting.recoverDecryptFail('group@g.us', 'synthetic-message-id'), true)
  assert.equal(accounting.recoverDecryptFail('group@g.us', 'synthetic-message-id'), false)
  assert.equal(accounting.decryptFailRing.length, 0)
  assert.equal(accounting.decryptRecoveredRing.length, 1)
  const append = DAEMON_SOURCE.slice(DAEMON_SOURCE.indexOf('const append = (messageText) => {'), DAEMON_SOURCE.indexOf('      try {\n        const info = attachmentInfo(msg)', DAEMON_SOURCE.indexOf('const append = (messageText) => {')))
  assert.ok(append.indexOf('appendMessage(') < append.indexOf('markProcessed('))
  assert.ok(append.indexOf('markProcessed(') < append.indexOf('recoverDecryptFail('))
  assert.match(DAEMON_SOURCE, /decryptRecovered24h: decryptRecoveredRing\.length/)
  const waFix = fs.readFileSync(path.join(SCRIPTS, 'wa-fix.py'), 'utf8')
  const checks = waFix.slice(waFix.indexOf('def run_checks()'), waFix.indexOf('# Commands'))
  assert.doesNotMatch(checks, /_count_recent_decrypt_failures/)
})

import cryptoModule from 'node:crypto'

test('F: process history exposes starts/crashes and six crashes produce a stable crash-only alert', () => {
  const a = DAEMON_SOURCE.indexOf('// >>> process-history-health')
  const b = DAEMON_SOURCE.indexOf('// <<< process-history-health', a)
  assert.ok(a >= 0 && b > a)
  const health = new Function('processRuns', `${DAEMON_SOURCE.slice(a, b)}\nreturn processHistoryHealth`) // marker block contains function declaration
  const calc = health([{ startedAt: new Date(Date.now() - 10000).toISOString(), endedAt: new Date(Date.now() - 5000).toISOString(), clean: false, reason: 'unobserved_exit' },
    { startedAt: new Date(Date.now() - 20000).toISOString(), endedAt: new Date(Date.now() - 15000).toISOString(), clean: true, reason: 'SIGTERM' },
    { startedAt: new Date(Date.now() - 30000).toISOString(), endedAt: new Date(Date.now() - 25000).toISOString(), clean: false, reason: 'logged_out' }])()
  assert.equal(calc.starts24h, 3)
  assert.equal(calc.crashes1h, 1)

  const runStart = DAEMON_SOURCE.indexOf('// >>> process-run-lifecycle')
  const runEnd = DAEMON_SOURCE.indexOf('// <<< process-run-lifecycle', runStart)
  const lifecycle = new Function(`let processRuns=[];let currentProcessRun=null;const PROCESS_HISTORY_MS=604800000;const saveState=()=>{};const logger={warn(){}};${DAEMON_SOURCE.slice(runStart, runEnd)};return {processRuns,get current(){return currentProcessRun},beginProcessRun,finishProcessRun}`)()
  lifecycle.beginProcessRun()
  assert.equal(lifecycle.processRuns.length, 1)
  lifecycle.finishProcessRun(true, 'pause')
  assert.equal(lifecycle.current.clean, true)
  assert.equal(lifecycle.current.reason, 'pause')

  const f = fixture()
  const proc = fakeDaemon(f)
  try {
    writeHeartbeat(f, { connected: true, state: 'CONNECTED', crashes1h: 6, crashes24h: 7, starts24h: 9 })
    const run = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid) })
    assert.equal(run.status, 0, run.stderr)
    const alert = fs.readFileSync(f.alert, 'utf8')
    assert.match(alert, /DAEMON CRASH LOOP/)
    assert.match(alert, /6 in the last hour/)
    assert.doesNotMatch(alert, /repair|re-pair/i)
    assert.match(fs.readFileSync(path.join(f.dir, '.wa-health.jsonl'), 'utf8'), /caidas-seguidas/)
    const doctor = call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'doctor', '--json'])
    assert.ok(doctor.stdout, doctor.stderr)
    assert.equal(JSON.parse(doctor.stdout).checks.find(c => c.name === 'crash-loop').status, 'WARN')
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
})

test('watchdog and doctor ignore crashes1h from a heartbeat older than an hour', () => {
  const f = fixture()
  const proc = fakeDaemon(f)
  try {
    const heartbeat = writeHeartbeat(f, { connected: true, state: 'CONNECTED', crashes1h: 9, crashes24h: 12, starts24h: 20 })
    const old = new Date(Date.now() - 61 * 60 * 1000)
    fs.utimesSync(heartbeat, old, old)
    const watchdog = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid) })
    assert.equal(watchdog.status, 0, watchdog.stderr)
    const row = JSON.parse(fs.readFileSync(path.join(f.dir, '.wa-health.jsonl'), 'utf8').trim())
    assert.equal(row.crashes1h, 0)
    assert.equal(fs.existsSync(f.alert), false)
    const doctor = call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'doctor', '--json'], { STUB_PID: String(proc.pid) })
    assert.ok(doctor.stdout, doctor.stderr)
    assert.doesNotMatch(JSON.parse(doctor.stdout).checks.find(c => c.name === 'crash-loop').detail, /9 unexpected daemon exits/)
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
})

test('G: descriptor logs rotate by copy-truncate, dead heartbeat temps are removed, and runtime logs stay bounded', () => {
  const f = fixture()
  try {
    const a = DAEMON_SOURCE.indexOf('// >>> bounded-log-rotation')
    const b = DAEMON_SOURCE.indexOf('// <<< bounded-log-rotation', a)
    assert.ok(a >= 0 && b > a)
    const dir = path.join(f.root, 'logs-fixture')
    fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
    const stdout = path.join(dir, 'logs', 'daemon-stdout.log')
    const stderr = path.join(dir, 'logs', 'daemon-stderr.log')
    fs.writeFileSync(stdout, Buffer.alloc(10 * 1024 * 1024 + 123, 65))
    fs.writeFileSync(stderr, Buffer.alloc(10 * 1024 * 1024 + 456, 66))
    const held = fs.openSync(stdout, 'a')
    const rotate = new Function('fs', 'path', '__dir', `${DAEMON_SOURCE.slice(a, b)}\nreturn rotateLaunchdLogs`)(fs, path, dir)
    rotate()
    assert.equal(fs.statSync(stdout).size, 0)
    assert.equal(fs.statSync(`${stdout}.1`).size, 10 * 1024 * 1024)
    fs.writeSync(held, 'after-truncate')
    fs.closeSync(held)
    assert.equal(fs.readFileSync(stdout, 'utf8'), 'after-truncate')
    assert.equal(fs.statSync(`${stderr}.1`).size, 10 * 1024 * 1024)

    const fullDiskLog = stdout
    fs.writeFileSync(fullDiskLog, Buffer.alloc(10 * 1024 * 1024 + 1, 67))
    const archiveFailureFs = new Proxy(fs, { get(target, property) {
      if (property === 'writeFileSync') return (file, ...args) => {
        if (String(file).endsWith('.1')) throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' })
        return fs.writeFileSync(file, ...args)
      }
      return Reflect.get(target, property, target)
    } })
    const rotateAfterArchiveFailure = new Function('fs', 'path', '__dir', `${DAEMON_SOURCE.slice(a, b)}\nreturn rotateLaunchdLogs`)(archiveFailureFs, path, dir)
    rotateAfterArchiveFailure()
    assert.equal(fs.statSync(fullDiskLog).size, 0, 'archive failure must not prevent copy-truncate')

    const orphanBlockA = DAEMON_SOURCE.indexOf('function cleanupOrphanHeartbeatTemps()')
    const orphanBlockB = DAEMON_SOURCE.indexOf('\nfunction authCredentialFingerprint()', orphanBlockA)
    const tempDir = path.join(f.root, 'temps')
    fs.mkdirSync(tempDir)
    const deadTemp = path.join(tempDir, '.daemon_heartbeat.tmp-999999999')
    fs.writeFileSync(deadTemp, 'orphan')
    new Function('fs', 'path', 'process', '__dir', `${DAEMON_SOURCE.slice(orphanBlockA, orphanBlockB)}\ncleanupOrphanHeartbeatTemps()`)(fs, path, process, tempDir)
    assert.equal(fs.existsSync(deadTemp), false)

    const now = Math.floor(Date.now() / 1000)
    fs.writeFileSync(path.join(f.dir, '.wa-health.jsonl'), [
      JSON.stringify({ epoch: now - 9 * 86400, kickstarted: true }),
      JSON.stringify({ epoch: now - 60, kickstarted: false }),
    ].join('\n') + '\n')
    const watchdogLog = path.join(f.dir, 'logs', 'watchdog.log')
    fs.writeFileSync(watchdogLog, Buffer.alloc(5 * 1024 * 1024 + 100, 67))
    const w = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')])
    assert.equal(w.status, 0, w.stderr)
    assert.doesNotMatch(fs.readFileSync(path.join(f.dir, '.wa-health.jsonl'), 'utf8'), new RegExp(String(now - 9 * 86400)))
    assert.ok(fs.statSync(watchdogLog).size < 5 * 1024 * 1024)
    assert.ok(fs.statSync(`${watchdogLog}.1`).size <= 5 * 1024 * 1024)

    const fixLog = path.join(f.dir, 'wa-fix.log.jsonl')
    fs.writeFileSync(fixLog, Buffer.alloc(5 * 1024 * 1024 + 100, 68))
    const capCode = `${plistScript(f)}\nw._log_event('test','success')\n`
    assert.equal(call(f, 'python3', ['-c', capCode]).status, 0)
    assert.ok(fs.statSync(fixLog).size <= 5 * 1024 * 1024)
  } finally { cleanup(f) }
})

test('watchdog prunes only after the oldest health line is eight days old and keeps file mode', () => {
  const f = fixture()
  try {
    const file = path.join(f.dir, '.wa-health.jsonl')
    const now = Math.floor(Date.now() / 1000)
    fs.writeFileSync(file, [
      JSON.stringify({ epoch: now - 7 * 86400 - 60, kickstarted: true }),
      JSON.stringify({ epoch: now - 60, kickstarted: false }),
    ].join('\n') + '\n', { mode: 0o640 })
    const before = fs.statSync(file)
    const noPrune = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')])
    assert.equal(noPrune.status, 0, noPrune.stderr)
    assert.equal(fs.statSync(file).ino, before.ino, 'a seven-day-old first line must not trigger a rewrite')

    fs.writeFileSync(file, [
      JSON.stringify({ epoch: now - 9 * 86400, kickstarted: true }),
      JSON.stringify({ epoch: now - 60, kickstarted: false }),
    ].join('\n') + '\n', { mode: 0o640 })
    const prune = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')])
    assert.equal(prune.status, 0, prune.stderr)
    assert.equal(fs.statSync(file).mode & 0o777, 0o640)
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(lines.length, 2, 'the retained recent row and this watchdog run remain')
    assert.ok(lines.every(row => row.epoch >= now - 7 * 86400))
    assert.equal(fs.readdirSync(f.dir).some(name => name.startsWith('.wa-health.jsonl.tmp-')), false)
  } finally { cleanup(f) }
})

test('watchdog truncates an oversized log even when its archive path cannot be written', () => {
  const f = fixture()
  try {
    const file = path.join(f.dir, 'logs/watchdog.log')
    fs.writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1, 65))
    fs.mkdirSync(`${file}.1`)
    const run = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')])
    assert.equal(run.status, 0, run.stderr)
    assert.ok(fs.statSync(file).size < 4096, 'archive failure leaves only fresh watchdog log entries')
  } finally { cleanup(f) }
})

test('a restart needs lasting evidence and never kills a live or starting daemon', () => {
  const f = fixture()
  try {
    writeLoaded(f, [f.daemonLabel, f.watchdogLabel])
    const run = (body) => {
      const r = call(f, 'python3', ['-c', `${plistScript(f)}\nimport os,time\nw.time.sleep=lambda _:None\n${body}`])
      assert.equal(r.status, 0, r.stderr); return r.stdout
    }
    writeHeartbeat(f, { pid: process.pid, connected: true, state: 'CONNECTED' })
    // A probe that misses the PID must not restart a daemon with a fresh heartbeat.
    run('w._daemon_pid=lambda: None\nassert w._fix_kickstart_daemon()[0] is False')
    assert.doesNotMatch(calls(f), /kickstart/)
    // One failed IPC probe is a warning; three minutes of them is a failure.
    run('p=os.getppid(); n=time.time(); f=w.IPC_FAILING_FILE\nassert w._note_ipc_probe(p,False) is False\n' +
      'f.write_text(f"{p} {n-7200} {n-7200} 5")\nassert w._note_ipc_probe(p,False) is False, "failures hours apart are not one incident"\n' +
      'f.write_text(f"{p} {n-200} {n-60} 2")\nassert w._note_ipc_probe(p,False) and w._ipc_stuck(p) and not w._ipc_stuck(p+1)\n' +
      'w._ipc_status=lambda: {"ok": True}\nassert "answers again" in w._fix_kickstart_daemon()[1] and not f.exists()')
    // Really stopped: start it without -k, once; the next runs give it time.
    fs.rmSync(path.join(f.dir, '.daemon_heartbeat'))
    run('w._daemon_pid=lambda: None\nw._fix_kickstart_daemon()\nassert w._fix_kickstart_daemon()[1].startswith("The daemon was started")')
    assert.equal((calls(f).match(/kickstart/g) || []).length, 1)
    assert.doesNotMatch(calls(f), /kickstart -k/)
    // Starting: its heartbeat file is still missing or old.
    run('w.RESTART_STAMP_FILE.unlink()\nw._daemon_pid=lambda: 4242\nw._daemon_start_time=lambda _: time.time()-20\nassert "still starting" in w._fix_kickstart_daemon()[1]')
    assert.doesNotMatch(calls(f), /kickstart -k/)
    // Hung for real: replace it.
    run('w._daemon_pid=lambda: 4242\nw._daemon_start_time=lambda _: time.time()-9000\nw._fix_kickstart_daemon()')
    assert.match(calls(f), /kickstart -k/)
  } finally { cleanup(f) }
})

test('simultaneous session-start repairs collapse into one', async () => {
  const f = fixture()
  try {
    writeLoaded(f, [f.daemonLabel, f.watchdogLabel])
    const body = `${plistScript(f)}\nimport time\nfrom types import SimpleNamespace\ndef go(a,q):\n open(${JSON.stringify(path.join(f.root, 'runs'))},'a').write('x')\n time.sleep(1.5)\n return 0\nw._cmd_fix=go\nraise SystemExit(w.cmd_fix(SimpleNamespace(quiet=True)))\n`
    const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise(resolve => {
      spawn('python3', ['-c', body], { cwd: f.dir, env: f.env, stdio: 'ignore' }).on('close', resolve)
    })))
    assert.deepEqual(codes, Array(8).fill(0))
    assert.ok(fs.readFileSync(path.join(f.root, 'runs'), 'utf8').length < 8)
    writeHeartbeat(f, { pid: process.pid, connected: true, state: 'CONNECTED' })
    const before = fs.readFileSync(path.join(f.root, 'runs'), 'utf8').length
    assert.equal(call(f, 'python3', ['-c', body]).status, 0)
    assert.equal(fs.readFileSync(path.join(f.root, 'runs'), 'utf8').length, before, 'a clean repair under a minute old is reused')
  } finally { cleanup(f) }
})

test('watchdog starts a missing daemon without -k and leaves a starting one alone', () => {
  const source = fs.readFileSync(path.join(SCRIPTS, 'wa-watchdog.sh'), 'utf8')
  const age = source.match(/process_age\(\) \{[\s\S]*?\n\}/)[0]
  const f = fixture()
  try {
    fs.writeFileSync(path.join(f.bin, 'ps'), '#!/bin/sh\necho "$FAKE"\n', { mode: 0o755 })
    for (const [text, want] of [['00:20', '20'], ['02:10', '130'], ['01:00:00', '3600'], ['1-02:03:04', '93784'], ['node daemon.mjs', '999999']]) {
      assert.equal(call(f, '/bin/bash', ['-c', `${age}\nprocess_age 1`], { FAKE: text }).stdout.trim(), want)
    }
    const g = fixture()
    try {
      writeLoaded(g, [g.daemonLabel, g.watchdogLabel])
      assert.equal(call(g, '/bin/bash', [path.join(g.dir, 'wa-watchdog.sh')]).status, 0)
      assert.match(calls(g), /kickstart gui/)
      assert.doesNotMatch(calls(g), /kickstart -k/)
    } finally { cleanup(g) }
  } finally { cleanup(f) }
})

// Runs the real repair with a double of `node sync.mjs`, launchctl and curl.
function repairFixture(syncBody) {
  const f = fixture()
  writeLoaded(f, [])
  const auth = path.join(f.dir, 'baileys_auth')
  fs.writeFileSync(path.join(auth, 'creds.json'), JSON.stringify({ me: { id: 'old@lid' } }))
  fs.writeFileSync(path.join(f.dir, '.wa-logged-out'), '')
  for (const name of ['open', 'tmutil']) fs.writeFileSync(path.join(f.bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(path.join(f.bin, 'node'), `#!/bin/bash\necho $$ > ${JSON.stringify(path.join(f.root, 'sync.pid'))}\nmkdir -p .pair baileys_auth\n${syncBody}\n`, { mode: 0o755 })
  const body = `${plistScript(f)}
from types import SimpleNamespace
wf,wm=w._wait_for_file_nonempty,w._wait_for_log_marker
w._wait_for_file_nonempty=lambda p,timeout_s: wf(p,timeout_s=3)
w._wait_for_log_marker=lambda p,m,timeout_s: wm(p,m,timeout_s=6)
w._render_qr_png=lambda _: None
w._ipc_status=lambda *a: {"ok":True,"connected":True}
w._daemon_pid=lambda: None
raise SystemExit(w.cmd_repair(SimpleNamespace(yes=True)))
`
  const creds = () => { try { return JSON.parse(fs.readFileSync(path.join(auth, 'creds.json'), 'utf8')).me?.id } catch { return null } }
  const syncAlive = () => { try { process.kill(Number(fs.readFileSync(path.join(f.root, 'sync.pid'), 'utf8')), 0); return true } catch { return false } }
  return { f, body, creds, syncAlive, marker: path.join(f.dir, '.wa-logged-out'), lock: path.join(f.dir, '.update-lock') }
}

test('repair touches nothing when WhatsApp is unreachable', () => {
  const r = repairFixture('exec sleep 60')
  try {
    const run = call(r.f, 'python3', ['-c', r.body], { STUB_HTTP_CODE: '000' })
    assert.equal(run.status, 2, run.stdout + run.stderr)
    assert.equal(r.creds(), 'old@lid')
    assert.doesNotMatch(calls(r.f), /unload/)
    assert.equal(fs.existsSync(r.lock), false)
  } finally { cleanup(r.f) }
})

test('repair without a QR or a scan puts the previous session back and starts the daemon', () => {
  for (const body of ['exec /bin/sleep 60', 'echo q > .pair/qr-raw.txt; echo "{}" > baileys_auth/creds.json; exec /bin/sleep 60']) {
    const r = repairFixture(body)
    try {
      const run = call(r.f, 'python3', ['-c', r.body], { STUB_HTTP_CODE: '200' })
      assert.equal(run.status, 2, run.stdout + run.stderr)
      assert.match(run.stdout, /previous session was put back/)
      assert.equal(r.creds(), 'old@lid')
      assert.equal(r.syncAlive(), false, 'no orphan sync.mjs')
      assert.match(calls(r.f), /^load .*daemon\.plist$/m)
      assert.equal(fs.existsSync(r.lock), false)
    } finally { cleanup(r.f) }
  }
})

test('an interrupted repair leaves no orphan and restores the session', async () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const r = repairFixture('echo q > .pair/qr-raw.txt; exec /bin/sleep 60')
    try {
      const child = spawn('python3', ['-c', r.body], { cwd: r.f.dir, env: { ...r.f.env, STUB_HTTP_CODE: '200' }, stdio: 'ignore' })
      const done = new Promise(resolve => child.on('close', resolve))
      for (let i = 0; i < 100 && !fs.existsSync(path.join(r.f.root, 'sync.pid')); i++) await new Promise(x => setTimeout(x, 100))
      await new Promise(x => setTimeout(x, 700))
      child.kill(signal)
      assert.equal(await done, 130, signal)
      assert.equal(r.syncAlive(), false, signal)
      assert.equal(r.creds(), 'old@lid', signal)
      assert.equal(fs.existsSync(r.lock), false, signal)
    } finally { cleanup(r.f) }
  }
})

test('a good pairing keeps the new session and clears the logged-out marker', () => {
  const r = repairFixture(`echo q > .pair/qr-raw.txt; echo '{"me":{"id":"new@lid"}}' > baileys_auth/creds.json; echo 'Connected. Receiving history...'; exec /bin/sleep 60`)
  try {
    const run = call(r.f, 'python3', ['-c', r.body], { STUB_HTTP_CODE: '200' })
    assert.match(run.stdout, /Paired successfully/, run.stdout + run.stderr)
    assert.equal(r.creds(), 'new@lid')
    assert.equal(fs.existsSync(r.marker), false)
    assert.equal(r.syncAlive(), false)
    assert.doesNotMatch(run.stdout, /put back/)
  } finally { cleanup(r.f) }
})

test('a cut-short logged-out marker does not outlive valid credentials', () => {
  const a = DAEMON_SOURCE.indexOf('// >>> runtime-recovery-state')
  const block = DAEMON_SOURCE.slice(a, DAEMON_SOURCE.indexOf('// <<< runtime-recovery-state', a))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-marker-'))
  try {
    const marker = path.join(root, '.wa-logged-out')
    const api = new Function('fs', 'path', 'crypto', 'AUTH_DIR', 'LOGGED_OUT_FILE', 'HEARTBEAT_FILE', 'PAUSE_FILE', '__dir', 'decryptFingerprintKey', 'logger', 'inboundHealth', 'spawnSync',
      `${block}\nreturn { matchingLoggedOutMarker, recordLoggedOut, pairingActive }`)(fs, path, crypto, root, marker, path.join(root, 'hb'), path.join(root, 'p'), root, Buffer.alloc(32), { warn() {} }, () => ({}), spawnSync)
    fs.writeFileSync(path.join(root, 'creds.json'), JSON.stringify({ me: { id: 'x@lid' } }))
    for (const bad of ['', '{"finger', '{"fingerprint":null}']) {
      fs.writeFileSync(marker, bad)
      assert.equal(api.matchingLoggedOutMarker(), false, bad)
      assert.equal(fs.existsSync(marker), false)
    }
    api.recordLoggedOut()
    assert.equal(api.matchingLoggedOutMarker(), true, 'the same closed session stays dormant')
    assert.deepEqual(fs.readdirSync(root).filter(n => /-\d+$/.test(n)), [])
    assert.equal(api.pairingActive(), false)
    fs.writeFileSync(path.join(root, '.pairing'), String(process.pid))
    assert.equal(api.pairingActive(), false, 'a reused PID is not a pairing')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a daemon lock is held only by this install\'s daemon', async () => {
  const a = DAEMON_SOURCE.indexOf('// >>> lock-owner')
  const block = DAEMON_SOURCE.slice(a, DAEMON_SOURCE.indexOf('// <<< lock-owner', a))
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-lock-')))
  const other = path.join(root, 'other'); fs.mkdirSync(other)
  for (const d of [root, other]) fs.writeFileSync(path.join(d, 'daemon.mjs'), 'setInterval(() => {}, 1000)\n')
  const children = [root, other].map(cwd => spawn(process.execPath, ['daemon.mjs'], { cwd, stdio: 'ignore' }))
  try {
    await new Promise(x => setTimeout(x, 600))
    const held = new Function('fs', 'path', 'process', 'spawnSync', '__dir', `${block}\nreturn lockHeldBy`)(fs, path, process, spawnSync, root)
    assert.equal(held(children[0].pid), true)
    assert.equal(held(children[1].pid), false, 'another install')
    assert.equal(held(process.ppid), false, 'a reused PID')
    assert.equal(held(process.pid), false)
    assert.equal(held(NaN), false)
  } finally { for (const c of children) c.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }) }
})

test('watchdog rereads the lock before loading and waits for a heartbeat that resumes', () => {
  const f = fixture()
  try {
    // The lock appears after the snapshot: pgrep, used to look for the PID, creates it.
    writeLoaded(f, [f.watchdogLabel])
    const lock = path.join(f.dir, '.update-lock')
    fs.writeFileSync(path.join(f.bin, 'pgrep'), `#!/bin/bash\nmkdir -p ${JSON.stringify(lock)}; echo ${process.pid} > ${JSON.stringify(path.join(lock, 'owner-pid'))}; date +%s > ${JSON.stringify(path.join(lock, 'started-at'))}\nexit 1\n`, { mode: 0o755 })
    assert.equal(call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')]).status, 0)
    assert.doesNotMatch(calls(f), /bootstrap|kickstart/)
  } finally { cleanup(f) }
  const g = fixture()
  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    writeLoaded(g, [g.daemonLabel, g.watchdogLabel])
    const hb = writeHeartbeat(g, { pid: proc.pid, connected: true, state: 'CONNECTED' })
    const old = Date.now() / 1000 - 600
    fs.utimesSync(hb, old, old)
    fs.writeFileSync(path.join(g.bin, 'sleep'), `#!/bin/sh\ntouch ${JSON.stringify(hb)}\n`, { mode: 0o755 })
    assert.equal(call(g, '/bin/bash', [path.join(g.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid) }).status, 0)
    assert.doesNotMatch(calls(g), /kickstart/)
    assert.equal(proc.exitCode, null)
    assert.equal(proc.signalCode, null)
  } finally { proc.kill('SIGKILL'); cleanup(g) }
})

test('interrupting repair before pairing starts gives back the whole session', () => {
  // The interruption lands right after the rename, and before it.
  for (const where of ['ch=w.os.chmod\nw.os.chmod=lambda p,*a,**k: (_ for _ in ()).throw(KeyboardInterrupt()) if "pre_repair" in str(p) else ch(p,*a,**k)', 'w._daemon_held_down=lambda: (_ for _ in ()).throw(KeyboardInterrupt())']) {
    const r = repairFixture('exec /bin/sleep 60')
    try {
      const auth = path.join(r.f.dir, 'baileys_auth')
      for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(auth, `session-${i}.json`), '{}')
      const run = call(r.f, 'python3', ['-c', r.body.replace('raise SystemExit', `${where}\nraise SystemExit`)], { STUB_HTTP_CODE: '200' })
      assert.equal(run.status, 130, run.stdout + run.stderr)
      assert.equal(fs.readdirSync(auth).length, 301)
      assert.equal(r.creds(), 'old@lid')
      assert.match(calls(r.f), /^load .*daemon\.plist$/m)
    } finally { cleanup(r.f) }
  }
})
