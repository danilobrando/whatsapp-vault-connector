// F3: two installs on one Mac (a personal account and a support account).
// Each install's wa-fix and watchdog must resolve ONLY its own daemon.mjs,
// identified by the process working directory, never by name alone.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeInstall(root, name) {
  const dir = path.join(root, name, 'connectors', 'whatsapp')
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  fs.copyFileSync(path.join(SCRIPTS, 'wa-fix.py'), path.join(dir, 'wa-fix.py'))
  fs.writeFileSync(path.join(dir, 'daemon.mjs'), 'setInterval(() => {}, 1 << 30)\n')
  return dir
}

function startDaemon(dir) {
  const child = spawn(process.execPath, ['daemon.mjs'], { cwd: dir, stdio: 'ignore' })
  return child
}

async function waitAlive(child) {
  for (let i = 0; i < 50; i++) {
    const r = spawnSync('ps', ['-p', String(child.pid), '-o', 'command='], { encoding: 'utf8' })
    if (r.stdout.includes('daemon.mjs')) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('fake daemon did not start')
}

function env(root, label) {
  const stubBin = path.join(root, 'stub-bin')
  fs.mkdirSync(stubBin, { recursive: true })
  // launchd knows nothing about these test labels: force the cwd path.
  fs.writeFileSync(path.join(stubBin, 'launchctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  return { ...process.env, PATH: `${stubBin}:${process.env.PATH}`, HOME: path.join(root, 'home'), WHATSAPP_DAEMON_LABEL: label }
}

function daemonPid(dir, e) {
  const code = "import importlib.util,sys\nspec=importlib.util.spec_from_file_location('wa_fix',sys.argv[1])\nwa=importlib.util.module_from_spec(spec);spec.loader.exec_module(wa)\nprint(wa._daemon_pid())\n"
  const r = spawnSync('python3', ['-c', code, path.join(dir, 'wa-fix.py')], { env: e, encoding: 'utf8', timeout: 30000 })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

function doctor(dir, e) {
  const r = spawnSync('python3', [path.join(dir, 'wa-fix.py'), 'doctor', '--json'], { cwd: dir, env: e, encoding: 'utf8', timeout: 60000 })
  const json = JSON.parse(r.stdout)
  return Object.fromEntries(json.checks.map((c) => [c.name, c]))
}

function watchdogPid(dir) {
  // Run the watchdog's own PID-resolution block, unchanged, against this install.
  const src = fs.readFileSync(path.join(SCRIPTS, 'wa-watchdog.sh'), 'utf8')
  const start = src.indexOf('SELF_DIR=')
  const end = src.indexOf('\n', src.indexOf('[ -z "$PID" ] && PID="$(pgrep'))
  assert.ok(start > 0 && end > start, 'watchdog PID block not found')
  const script = `SCRIPT_DIR=${JSON.stringify(dir)}\nLOCK_FILE="$SCRIPT_DIR/.daemon.lock"\n${src.slice(start, end)}\nprintf '%s' "$PID"\n`
  const r = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', timeout: 30000 })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

test('F3: with both installs alive, each resolves only its own daemon (wa-fix, doctor, watchdog)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-f3-'))
  // Support first, so pgrep lists its lower PID first: a name-only match picks it.
  const soporte = makeInstall(root, 'soporte')
  const personal = makeInstall(root, 'personal')
  const sp = startDaemon(soporte)
  const pp = startDaemon(personal)
  try {
    await waitAlive(sp); await waitAlive(pp)
    assert.ok(sp.pid < pp.pid)
    const eP = env(root, 'test.f3.personal.daemon')
    const eS = env(root, 'test.f3.soporte.daemon')
    assert.equal(daemonPid(personal, eP), String(pp.pid))
    assert.equal(daemonPid(soporte, eS), String(sp.pid))
    assert.equal(watchdogPid(personal), String(pp.pid))
    assert.equal(watchdogPid(soporte), String(sp.pid))
    // A lock that names the other install's PID is never accepted.
    fs.writeFileSync(path.join(personal, '.daemon.lock'), String(sp.pid))
    assert.equal(daemonPid(personal, eP), String(pp.pid))
    assert.equal(watchdogPid(personal), String(pp.pid))
    // Doctor is green on process and lock with both alive.
    fs.writeFileSync(path.join(personal, '.daemon.lock'), String(pp.pid))
    const checks = doctor(personal, eP)
    assert.equal(checks['daemon-process'].status, 'PASS', checks['daemon-process'].detail)
    assert.match(checks['daemon-process'].detail, new RegExp(`PID ${pp.pid}\\b`))
    assert.equal(checks['daemon-lock'].status, 'PASS', checks['daemon-lock'].detail)
  } finally {
    sp.kill('SIGKILL'); pp.kill('SIGKILL')
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('F3: with only the personal daemon alive, the support install sees no daemon', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-f3-'))
  const soporte = makeInstall(root, 'soporte')
  const personal = makeInstall(root, 'personal')
  const pp = startDaemon(personal)
  try {
    await waitAlive(pp)
    assert.equal(daemonPid(personal, env(root, 'test.f3.personal.daemon')), String(pp.pid))
    assert.equal(daemonPid(soporte, env(root, 'test.f3.soporte.daemon')), 'None')
    assert.equal(watchdogPid(soporte), '')
    const checks = doctor(soporte, env(root, 'test.f3.soporte.daemon'))
    assert.equal(checks['daemon-process'].status, 'FAIL')
  } finally {
    pp.kill('SIGKILL')
    fs.rmSync(root, { recursive: true, force: true })
  }
})
