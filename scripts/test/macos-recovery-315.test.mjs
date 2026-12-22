// Mac launchd recovery, watchdog policy, and durable health regressions.
// All launchctl, process inspection, network, and alert calls are doubled here.
import test from 'node:test'
import assert from 'node:assert/strict'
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
  print) label="\${2##*/}"; [ "$label" = "$STUB_DAEMON_LABEL" ] || [ "$label" = "$STUB_WATCHDOG_LABEL" ] || exit 113; while IFS= read -r line; do [ "$line" = "$label" ] && exit 0; done < "$STUB_LOADED"; exit 113 ;;
  bootstrap) basename "$3" .plist >> "$STUB_LOADED"; exit 0 ;;
  bootout) grep -vx "\${2##*/}" "$STUB_LOADED" > "$STUB_LOADED.t"; mv "$STUB_LOADED.t" "$STUB_LOADED"; exit 0 ;;
  kickstart) exit 0 ;;
  list) if [ -n "\${STUB_PID:-}" ]; then printf '{\n\t"Label" = "%s";\n\t"PID" = %s;\n};\n' "$2" "$STUB_PID"; exit 0; fi; exit 113 ;;
esac
exit 113
`)
  stub('ps', `#!/bin/bash
if [ "$1" = -p ] && kill -0 "$2" 2>/dev/null; then printf 'node daemon.mjs\n'; exit 0; fi
exit 1
`)
  stub('pgrep', `#!/bin/bash
[ -n "\${STUB_PID:-}" ] || exit 1
printf '%s\n' "$STUB_PID"
`)
  stub('lsof', `#!/bin/bash
printf 'p%s\nn%s\n' "$2" "$STUB_SCRIPT_DIR"
`)
  stub('curl', `#!/bin/bash
echo "$*" >> "$STUB_CURL_LOG"
printf '%s' "\${STUB_HTTP_CODE:-000}"
[ "\${STUB_HTTP_CODE:-000}" != 000 ]
`)
  stub('sleep', '#!/bin/sh\nexit 0\n')
  stub('osascript', '#!/bin/sh\nexit 0\n')
  stub('capture-alert', `#!/bin/bash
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
    const lockCheck = `${plistScript(f)}\nfrom pathlib import Path\nPath(w.UPDATE_LOCK_DIR/'owner-pid').write_text(str(__import__('os').getpid()))\nprint(w._fix_kickstart_daemon())\n`
    const beforeLock = calls(f)
    assert.equal(call(f, 'python3', ['-c', lockCheck]).status, 0)
    assert.equal(calls(f), beforeLock, 'a live updater lock must block fix launchctl actions')
  } finally { cleanup(f) }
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
    assert.doesNotMatch(calls(f), /kickstart/)
    assert.equal(fs.existsSync(path.join(f.dir, 'baileys_auth', 'creds.json')), true)
    const doctor = call(f, 'python3', [path.join(f.dir, 'wa-fix.py'), 'doctor', '--json'], { STUB_PID: String(proc.pid) })
    assert.ok(doctor.stdout, doctor.stderr)
    const checked = JSON.parse(doctor.stdout).checks
    assert.match(checked.find(c => c.name === 'wa-connection').detail, /Re-pairing needs the phone/)
    const second = call(f, '/bin/bash', [path.join(f.dir, 'wa-watchdog.sh')], { STUB_PID: String(proc.pid) })
    assert.equal(second.status, 0, second.stderr)
    assert.equal(fs.readFileSync(f.alert, 'utf8'), alert1, 'logged-out alert is sent once until credentials change')
  } finally {
    try { proc.kill('SIGKILL') } catch {}
    cleanup(f)
  }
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
    assert.equal(JSON.parse(doctor.stdout).checks.find(c => c.name === 'crash-loop').status, 'FAIL')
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
