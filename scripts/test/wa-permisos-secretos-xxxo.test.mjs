import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The contract must hold even when the shell or Node caller starts at 022.
process.umask(0o022)

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const scripts = path.join(repo, 'scripts')
const syncPath = path.join(scripts, 'sync.mjs')
const daemonPath = path.join(scripts, 'daemon.mjs')
const atomicPath = path.join(scripts, 'atomic-auth-state.mjs')
const waFixPath = path.join(scripts, 'wa-fix.py')

function replaceOnce(source, from, to, label) {
  assert.ok(source.includes(from), `${label} mutant target changed`)
  return source.replace(from, to)
}

function mutateSync(source) {
  if (process.env.WA_PERMISOS_MUTANTE === 'ac001-umask-022') {
    source = replaceOnce(source, 'process.umask(0o077)', 'process.umask(0o022)', 'ac001 umask')
  }
  return source
}

function mutateDaemon(source) {
  if (process.env.WA_PERMISOS_MUTANTE === 'ac002-fallback-without-umask') {
    source = replaceOnce(source, 'process.umask(0o077)', '// removed for mutant', 'ac002 fallback umask')
  }
  return source
}

function mutateUpdate(source) {
  if (process.env.WA_PERMISOS_MUTANTE === 'ac003-update-skips-normalizer') {
    source = source.replaceAll('python3 "$SCRIPTS_DIR/wa-fix.py" secure-secrets',
      'python3 "$SCRIPTS_DIR/wa-fix.py" secure-auth-only')
  }
  return source
}

function mutateWaFix(source) {
  if (process.env.WA_PERMISOS_MUTANTE === 'ac004-ignores-chmod-failure') {
    source = replaceOnce(source,
      'success = walk_failures == 0 and chmod_failures == 0 and remaining == 0',
      'success = True', 'ac004 chmod result')
  }
  if (process.env.WA_PERMISOS_MUTANTE === 'ac005-prints-secret-name') {
    source = replaceOnce(source,
      'print(f"Secret permissions: {\'PASS\' if success else \'FAIL\'} ({detail})")',
      'print(f"Secret permissions: {\'PASS\' if success else \'FAIL\'} ({detail}) baileys_auth/creds.json")',
      'ac005 private output')
  }
  if (process.env.WA_PERMISOS_MUTANTE === 'ac006-scan-fd-leak') {
    source = replaceOnce(source,
      'with os.scandir(child_fd) as children:',
      'scan_fd = os.dup(child_fd)\n                        with os.scandir(scan_fd) as children:',
      'ac006 scan descriptor leak')
  }
  return source
}

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function pyCopy(root, source = fs.readFileSync(waFixPath, 'utf8')) {
  const dir = path.join(root, 'scripts')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = path.join(dir, 'wa-fix.py')
  fs.writeFileSync(target, mutateWaFix(source), { mode: 0o700 })
  return { dir, target }
}

function runPy(target, args, options = {}) {
  return spawnSync('python3', [target, ...args], {
    encoding: 'utf8', timeout: 30000, ...options,
  })
}

function runPython(code, args = [], options = {}) {
  return spawnSync('python3', ['-c', code, ...args], {
    encoding: 'utf8', timeout: 30000, ...options,
  })
}

function installerFailureFixture(failAt) {
  const root = tempRoot('wa-permisos-install-')
  const home = path.join(root, 'home')
  const vault = path.join(root, 'vault')
  const bin = path.join(root, 'bin')
  const state = path.join(root, 'launchctl-state')
  const launchLog = path.join(root, 'launchctl.log')
  const secureCount = path.join(root, 'secure-count')
  const pythonPath = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim()
  assert.ok(pythonPath, 'python3 path required for installer simulation')
  fs.mkdirSync(bin, { recursive: true })
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true })
  fs.mkdirSync(vault, { recursive: true })
  fs.writeFileSync(state, 'com.whatsapp-connector.daemon\ncom.whatsapp-connector.watchdog\n')

  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o700 })
  stub('python3', String.raw`#!/bin/bash
last=""
for arg in "$@"; do last="$arg"; done
if [ "$last" = secure-secrets ]; then
  n=0
  if [ -f "$WA_INSTALL_SECURE_COUNT" ]; then n="$(cat "$WA_INSTALL_SECURE_COUNT")"; fi
  n=$((n + 1))
  printf '%s' "$n" > "$WA_INSTALL_SECURE_COUNT"
  if [ "$n" -eq "$WA_INSTALL_FAIL_AT" ]; then
    printf 'Secret permissions: FAIL (Reviewed 7 secret entries; corrected 0; 4 unresolved; 2 chmod failure(s)).\n'
    exit 1
  fi
  printf 'Secret permissions: PASS (Reviewed 7 secret entries; corrected 0; 0 unresolved; 0 chmod failure(s)).\n'
  exit 0
fi
exec "${pythonPath}" "$@"
`)
  stub('node', String.raw`#!/bin/bash
case "$1" in */sync.mjs|sync.mjs) exit 0 ;; esac
exec "${process.execPath}" "$@"
`)
  stub('npm', '#!/bin/bash\n[ "$1" = --version ] && { echo 10.0.0; exit 0; }\nexit 0\n')
  stub('pgrep', '#!/bin/bash\nexit 1\n')
  stub('sleep', '#!/bin/bash\nexit 0\n')
  stub('launchctl', String.raw`#!/bin/bash
cmd="$1"
plist="$2"
label="$(basename "$plist" .plist)"
printf '%s %s\n' "$cmd" "$label" >> "$WA_INSTALL_LAUNCH_LOG"
case "$cmd" in
  unload)
    awk -v label="$label" '$0 != label { print }' "$WA_INSTALL_LAUNCH_STATE" > "$WA_INSTALL_LAUNCH_STATE.tmp"
    mv "$WA_INSTALL_LAUNCH_STATE.tmp" "$WA_INSTALL_LAUNCH_STATE"
    ;;
  load)
    if ! grep -Fxq "$label" "$WA_INSTALL_LAUNCH_STATE"; then printf '%s\n' "$label" >> "$WA_INSTALL_LAUNCH_STATE"; fi
    ;;
esac
exit 0
`)

  const input = [vault, '', '', '', '', '', '', '', 'n', ''].join('\n') + '\n'
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    WA_MCP: 'false',
    WA_INSTALL_FAIL_AT: String(failAt),
    WA_INSTALL_SECURE_COUNT: secureCount,
    WA_INSTALL_LAUNCH_STATE: state,
    WA_INSTALL_LAUNCH_LOG: launchLog,
  }
  return {
    root, state, launchLog, secureCount,
    run() {
      return spawnSync('/bin/bash', [path.join(repo, 'install.sh')], {
        cwd: repo, env, input, encoding: 'utf8', timeout: 90000,
      })
    },
  }
}

function assertPrivateTree(scriptDir) {
  const expectedDirs = [
    'baileys_auth', 'baileys_auth/nested', 'baileys_auth_backup_old',
    'baileys_auth_pre_repair_old', 'baileys_auth_sessions_backup_old', '.run',
  ]
  for (const rel of expectedDirs) {
    assert.equal(fs.statSync(path.join(scriptDir, rel)).mode & 0o777, 0o700, rel)
  }
  const expectedFiles = [
    'baileys_auth/nested/pre-key-secret-fixture.json',
    'baileys_auth_backup_old/creds.json',
    'baileys_auth_pre_repair_old/creds.json',
    'baileys_auth_sessions_backup_old/session-fixture.json',
    '.run/daemon-state-fixture', '.message_store.json', 'baileys_store.json', '.daemon_state.json',
  ]
  for (const rel of expectedFiles) {
    assert.equal(fs.statSync(path.join(scriptDir, rel)).mode & 0o777, 0o600, rel)
  }
}

function createLooseTree(scriptDir) {
  const directories = [
    'baileys_auth', 'baileys_auth/nested', 'baileys_auth_backup_old',
    'baileys_auth_pre_repair_old', 'baileys_auth_sessions_backup_old', '.run',
  ]
  for (const rel of directories) {
    const dir = path.join(scriptDir, rel)
    fs.mkdirSync(dir, { recursive: true, mode: 0o777 })
    fs.chmodSync(dir, 0o755)
  }
  const files = [
    'baileys_auth/nested/pre-key-secret-fixture.json',
    'baileys_auth_backup_old/creds.json',
    'baileys_auth_pre_repair_old/creds.json',
    'baileys_auth_sessions_backup_old/session-fixture.json',
    '.run/daemon-state-fixture', '.message_store.json', 'baileys_store.json', '.daemon_state.json',
  ]
  for (const rel of files) {
    const file = path.join(scriptDir, rel)
    fs.writeFileSync(file, 'SYNTHETIC_SECRET_BYTES', { mode: 0o666 })
    fs.chmodSync(file, 0o644)
  }
}

test('ac001 sync fija permisos antes de cargar Baileys; el doctor verifica una instalación nueva', () => {
  const source = mutateSync(fs.readFileSync(syncPath, 'utf8'))
  const maskAt = source.indexOf('process.umask(0o077)')
  const prepareAt = source.lastIndexOf('preparePrivateAuthDirectory()')
  const baileysAt = source.indexOf("await import('@whiskeysockets/baileys')")
  assert.ok(maskAt >= 0 && prepareAt > maskAt, 'sync must set umask before preparing auth')
  assert.ok(baileysAt > prepareAt, 'auth directory must be ready before importing Baileys')

  const helperStart = source.indexOf('function preparePrivateAuthDirectory() {')
  const helperEnd = source.indexOf('\n}\n\n// The initial QR pairing', helperStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'auth-directory helper target changed')
  const helperSource = source.slice(helperStart, helperEnd + 2)

  const root = tempRoot('wa-permisos-ac001-')
  const scriptDir = path.join(root, 'scripts')
  fs.mkdirSync(scriptDir, { recursive: true, mode: 0o700 })
  const authDir = path.join(scriptDir, 'baileys_auth')
  const oldMask = process.umask(0o022)
  try {
    new Function(source.slice(maskAt, maskAt + 'process.umask(0o077)'.length))()
    const prepare = new Function('fs', 'AUTH_DIR', `${helperSource}\nreturn preparePrivateAuthDirectory`)(fs, authDir)
    prepare()
    assert.equal(fs.statSync(authDir).mode & 0o777, 0o700)

    // Baileys' standard writer requests 0666 and relies on process umask.
    const createdModes = []
    for (const name of ['creds.json', 'pre-key-1.json', 'app-state-sync-key-1.json']) {
      const file = path.join(authDir, name)
      fs.writeFileSync(file, 'synthetic', { mode: 0o666 })
      createdModes.push(fs.statSync(file).mode & 0o777)
    }
    const store = path.join(scriptDir, 'baileys_store.json')
    fs.writeFileSync(store, '{}', { mode: 0o666 })
    createdModes.push(fs.statSync(store).mode & 0o777)
    assert.deepEqual(createdModes, [0o600, 0o600, 0o600, 0o600],
      'modes must be private at creation, before the final defensive chmod')

    const { target: doctor } = pyCopy(root)
    fs.mkdirSync(path.join(scriptDir, 'logs'), { recursive: true, mode: 0o700 })
    const check = runPy(doctor, ['doctor', '--json'])
    assert.ok(check.stdout, check.stderr)
    const report = JSON.parse(check.stdout)
    const secretCheck = report.checks.find(item => item.name === 'secret-perms')
    assert.equal(secretCheck?.status, 'PASS', JSON.stringify(secretCheck))
    for (const forbidden of ['creds.json', 'pre-key-1.json', 'synthetic']) {
      assert.ok(!check.stdout.includes(forbidden), `doctor exposed ${forbidden}`)
    }
  } finally {
    process.umask(oldMask)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ac001 baileys_store heredado se protege antes de leer y se reemplaza con temporal privado', () => {
  const source = fs.readFileSync(syncPath, 'utf8')
  const connectAt = source.indexOf('async function connect() {')
  const protectAt = source.indexOf('protectStoreFile()', connectAt)
  const loadAt = source.indexOf('const store      = loadStore()', connectAt)
  assert.ok(connectAt >= 0 && protectAt > connectAt && protectAt < loadAt,
    'the store must be protected at connect start before loadStore')

  const privateStart = source.indexOf('function openPrivateStore() {')
  const privateEnd = source.indexOf('\nfunction protectStoreFile()', privateStart)
  const protectStoreStart = privateEnd + 1
  const protectStoreEnd = source.indexOf('\n// process.exit()', protectStoreStart)
  const loadStart = source.indexOf('function loadStore() {')
  const saveStart = source.indexOf('\nfunction saveStore(store)', loadStart)
  const storeEnd = source.indexOf('\n// ── Formatting', saveStart)
  assert.ok(privateStart >= 0 && privateEnd > privateStart && protectStoreEnd > protectStoreStart
    && loadStart > 0 && saveStart > loadStart && storeEnd > saveStart,
  'store helper extraction targets changed')
  const storeFunctions = [
    source.slice(privateStart, privateEnd),
    source.slice(protectStoreStart, protectStoreEnd),
    source.slice(loadStart, saveStart),
    source.slice(saveStart, storeEnd),
  ].join('\n')

  const root = tempRoot('wa-permisos-store-')
  try {
    const storePath = path.join(root, 'baileys_store.json')
    fs.writeFileSync(storePath, JSON.stringify({ contacts: { synthetic: { name: 'fixture' } }, messages: {} }), { mode: 0o644 })
    fs.chmodSync(storePath, 0o644)
    const readModes = []
    const tempModesAtOpen = []
    const tempModesAtWrite = []
    let tempFd = null
    let failTempWrite = false
    let tempSequence = 0
    const probeFs = new Proxy(fs, {
      get(target, key) {
        if (key === 'readFileSync') return (file, ...args) => {
          if (typeof file === 'number') readModes.push(fs.fstatSync(file).mode & 0o777)
          return fs.readFileSync(file, ...args)
        }
        if (key === 'openSync') return (file, ...args) => {
          const fd = fs.openSync(file, ...args)
          if (String(file).includes('.tmp-')) {
            tempFd = fd
            tempModesAtOpen.push(fs.fstatSync(fd).mode & 0o777)
          }
          return fd
        }
        if (key === 'writeFileSync') return (file, ...args) => {
          if (file === tempFd) {
            tempModesAtWrite.push(fs.fstatSync(file).mode & 0o777)
            if (failTempWrite) throw new Error('synthetic write failure')
          }
          return fs.writeFileSync(file, ...args)
        }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const runner = new Function('fs', 'STORE_FILE', 'randomUUID', `${storeFunctions}\nreturn { loadStore, saveStore, openPrivateStore, protectStoreFile }`)(
      probeFs, storePath, () => `fixture-${++tempSequence}`)

    const loaded = runner.loadStore()
    assert.equal(loaded.contacts.synthetic.name, 'fixture')
    assert.deepEqual(readModes, [0o600], 'mode must be 0600 at the instant the legacy store is read')
    assert.equal(fs.statSync(storePath).mode & 0o777, 0o600)

    runner.saveStore({ contacts: { synthetic: { name: 'updated' } }, messages: new Map() })
    assert.deepEqual(tempModesAtOpen, [0o600], 'the atomic temporary must be created as 0600')
    assert.deepEqual(tempModesAtWrite, [0o600], 'the temporary must be private before its first byte is written')
    assert.equal(JSON.parse(fs.readFileSync(storePath, 'utf8')).contacts.synthetic.name, 'updated')
    assert.equal(fs.statSync(storePath).mode & 0o777, 0o600)
    assert.equal(fs.readdirSync(root).filter(name => name.includes('.tmp-')).length, 0)

    fs.chmodSync(storePath, 0o644)
    failTempWrite = true
    assert.throws(() => runner.saveStore({ contacts: {}, messages: new Map() }), /synthetic write failure/)
    assert.equal(fs.statSync(storePath).mode & 0o777, 0o600,
      'the finally path must protect the existing destination after a write error')
    assert.equal(fs.readdirSync(root).filter(name => name.includes('.tmp-')).length, 0)

    const outside = path.join(root, 'outside.json')
    fs.writeFileSync(outside, 'outside', { mode: 0o644 })
    fs.chmodSync(outside, 0o644)
    fs.unlinkSync(storePath)
    fs.symlinkSync(outside, storePath)
    assert.throws(() => runner.openPrivateStore(), /regular file, not a link/)
    assert.equal(fs.statSync(outside).mode & 0o777, 0o644, 'the store protection must not follow a symlink')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }

  const finishStart = source.indexOf('function finishSync(store) {')
  const finishEnd = source.indexOf('\n}\n\n// ── Connection', finishStart)
  assert.ok(finishStart >= 0 && finishEnd > finishStart, 'finishSync wrapper target changed')
  let protectedOnError = false
  const finishSync = new Function('exportToVault', 'protectSensitiveFiles', 'process',
    `${source.slice(finishStart, finishEnd + 2)}\nreturn finishSync`)(
      () => { throw new Error('synthetic export error') },
      () => { protectedOnError = true },
      { exit() { throw new Error('unexpected exit') } },
    )
  assert.throws(() => finishSync({}), /synthetic export error/)
  assert.equal(protectedOnError, true, 'finishSync must run the protection finally on export errors')
})

test('ac002 daemon fallback and atomic writer create private directory, temp and destination', async () => {
  const daemon = mutateDaemon(fs.readFileSync(daemonPath, 'utf8'))
  const maskAt = daemon.indexOf('process.umask(0o077)')
  const fallbackAt = daemon.indexOf('useMultiFileAuthState(AUTH_DIR)')
  assert.ok(maskAt >= 0 && fallbackAt > maskAt,
    'daemon must set umask before its stock Baileys fallback')
  const daemonDirMode = daemon.indexOf('fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 })')
  assert.ok(daemonDirMode >= 0 && daemonDirMode < fallbackAt,
    'daemon must create the private auth directory before either writer starts')

  const root = tempRoot('wa-permisos-ac002-')
  try {
    const daemonCopy = path.join(root, 'daemon.mjs')
    fs.writeFileSync(daemonCopy, daemon)
    const setup = String.raw`
import fs from 'node:fs'
import { useMultiFileAuthState } from '@whiskeysockets/baileys'
const root = process.argv[1]
const daemon = fs.readFileSync(process.argv[2], 'utf8')
const statement = daemon.match(/^process\.umask\(0o077\)$/m)?.[0]
if (!statement) throw new Error('daemon umask statement missing')
process.umask(0o022)
new Function(statement)()
const freshDir = root + '/fallback'
const fresh = await useMultiFileAuthState(freshDir)
await fresh.saveCreds()
await fresh.state.keys.set({ 'pre-key': { '1': { synthetic: true } } })
const modes = dir => Object.fromEntries(fs.readdirSync(dir).map(name => [name, fs.statSync(dir + '/' + name).mode & 0o777]))
const legacyDir = root + '/fallback-legacy'
fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
fs.writeFileSync(legacyDir + '/creds.json', '{}', { mode: 0o644 })
fs.chmodSync(legacyDir + '/creds.json', 0o644)
fs.writeFileSync(legacyDir + '/pre-key-existing.json', '{}', { mode: 0o644 })
fs.chmodSync(legacyDir + '/pre-key-existing.json', 0o644)
const legacy = await useMultiFileAuthState(legacyDir)
await legacy.saveCreds()
await legacy.state.keys.set({ 'pre-key': { '1': { synthetic: true } } })
fs.writeFileSync(process.argv[3], JSON.stringify({
  fresh: { dirMode: fs.statSync(freshDir).mode & 0o777, modes: modes(freshDir) },
  legacy: { dirMode: fs.statSync(legacyDir).mode & 0o777, modes: modes(legacyDir) },
}))
`
    const fallbackEnv = { ...process.env }
    delete fallbackEnv.NODE_TEST_CONTEXT
    const fallbackResult = path.join(root, 'fallback-result.json')
    const fallbackRun = spawnSync(process.execPath, ['--input-type=module', '-e', setup, root, daemonCopy, fallbackResult], {
      cwd: scripts, env: fallbackEnv, encoding: 'utf8', timeout: 30000,
    })
    assert.equal(fallbackRun.status, 0, fallbackRun.stderr || fallbackRun.stdout)
    assert.ok(fs.existsSync(fallbackResult),
      `fallback writer did not save its result (signal=${fallbackRun.signal}; stderr=${fallbackRun.stderr})`)
    const fallback = JSON.parse(fs.readFileSync(fallbackResult, 'utf8'))
    assert.equal(fallback.fresh.dirMode, 0o700)
    assert.ok(Object.keys(fallback.fresh.modes).length >= 2)
    assert.ok(Object.values(fallback.fresh.modes).every(mode => mode === 0o600), JSON.stringify(fallback.fresh.modes))
    assert.equal(fallback.legacy.dirMode, 0o700)
    assert.equal(fallback.legacy.modes['creds.json'], 0o644,
      'a later fallback write does not repair an existing lax creds file')
    assert.equal(fallback.legacy.modes['pre-key-existing.json'], 0o644,
      'untouched legacy keys remain lax until the normalizer runs')
    assert.equal(fallback.legacy.modes['pre-key-1.json'], 0o600)

    const originalAtomic = fs.readFileSync(atomicPath, 'utf8')
    const instrumented = originalAtomic.replace(
      '      await writeFile(tmp, JSON.stringify(data, BufferJSON.replacer), { mode: 0o600 })',
      '      await writeFile(tmp, JSON.stringify(data, BufferJSON.replacer), { mode: 0o600 })\n'
        + '      globalThis.__waPermTempModes.push((await stat(tmp)).mode & 0o777)',
    )
    assert.notEqual(instrumented, originalAtomic, 'atomic writer probe target changed')
    const install = path.join(root, 'atomic-install')
    fs.mkdirSync(install, { mode: 0o700 })
    fs.symlinkSync(path.join(scripts, 'node_modules'), path.join(install, 'node_modules'), 'dir')
    const atomicCopy = path.join(install, 'atomic-auth-state.mjs')
    fs.writeFileSync(atomicCopy, instrumented, { mode: 0o600 })
    const runnerPath = path.join(install, 'runner.mjs')
    fs.writeFileSync(runnerPath, String.raw`
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
globalThis.__waPermTempModes = []
process.umask(0o022)
const root = process.argv[3]
const atomic = await import(pathToFileURL(process.argv[2]).href)
const dir = root + '/atomic-auth'
fs.mkdirSync(dir, { mode: 0o700 })
fs.writeFileSync(dir + '/pre-key-legacy.json', '{}', { mode: 0o644 })
fs.chmodSync(dir + '/pre-key-legacy.json', 0o644)
const auth = await atomic.useAtomicMultiFileAuthState(dir)
await auth.saveCreds()
await auth.state.keys.set({ 'pre-key': { '1': { synthetic: true } } })
fs.writeFileSync(root + '/atomic-result.json', JSON.stringify({
  dirMode: fs.statSync(dir).mode & 0o777,
  tempModes: globalThis.__waPermTempModes,
  modes: Object.fromEntries(fs.readdirSync(dir).map(name => [name, fs.statSync(dir + '/' + name).mode & 0o777])),
}))
`, { mode: 0o600 })
    const atomicRun = spawnSync(process.execPath, [runnerPath, atomicCopy, root], {
      cwd: install, encoding: 'utf8', timeout: 30000,
    })
    assert.equal(atomicRun.status, 0, atomicRun.stderr || atomicRun.stdout)
    const atomic = JSON.parse(fs.readFileSync(path.join(root, 'atomic-result.json'), 'utf8'))
    assert.equal(atomic.dirMode, 0o700)
    assert.deepEqual(atomic.tempModes, [0o600, 0o600])
    assert.ok(Object.keys(atomic.modes).length >= 2)
    assert.equal(atomic.modes['pre-key-legacy.json'], 0o644,
      'future atomic writes do not normalize an untouched legacy key')
    assert.equal(atomic.modes['creds.json'], 0o600)
    assert.equal(atomic.modes['pre-key-1.json'], 0o600)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('ac003 install y update normalizan secretos heredados antes de anunciar éxito', () => {
  const installSource = fs.readFileSync(path.join(repo, 'install.sh'), 'utf8')
  const updateSource = mutateUpdate(fs.readFileSync(path.join(repo, 'update.sh'), 'utf8'))
  const installPairDone = installSource.indexOf('ok "Pairing complete."')
  const installCalls = [...installSource.matchAll(/python3 "\$PKG_DIR\/scripts\/wa-fix\.py" secure-secrets|python3 "\$SCRIPTS_DIR\/wa-fix\.py" secure-secrets/g)]
    .map(match => match.index)
  const installUnload = installSource.indexOf('launchctl unload "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_DAEMON}.plist"')
  assert.equal(installCalls.length, 2, 'install must verify before unload and after pairing')
  assert.ok(installCalls[0] < installUnload,
    'the first permissions check must happen before unloading any launchd job')
  assert.ok(installCalls[1] < installPairDone,
    'fresh pairing must be normalized before it is declared complete')
  assert.match(installSource, /trap restore_install_launchd_jobs_on_exit EXIT/,
    'an exit after unload must restore the launchd jobs')
  assert.match(installSource, /restore_install_launchd_jobs\s+if \[ "\$RESTORE_JOB_FAILURES" -gt 0 \]/,
    'a failed post-pair check must restore and count launchd reload failures')

  const secureCommand = 'python3 "$SCRIPTS_DIR/wa-fix.py" secure-secrets'
  const updateCalls = [...updateSource.matchAll(/python3 "\$SCRIPTS_DIR\/wa-fix\.py" secure-secrets/g)]
    .map(match => match.index)
  const updateDone = updateSource.indexOf('echo "update: complete from $SOURCE_DIR')
  assert.ok(updateCalls.length >= 2, 'update must normalize before daemon start and before completion')
  assert.ok(updateCalls.at(-1) < updateDone, 'update must verify permissions before its success verdict')
  assert.ok(updateSource.includes(`if ! ${secureCommand}; then`),
    'update must roll back when permissions cannot be verified')

  for (const failAt of [1, 2]) {
    const install = installerFailureFixture(failAt)
    try {
      const run = install.run()
      const output = `${run.stdout}\n${run.stderr}`
      assert.equal(run.status, 1, output)
      assert.match(output, /Reviewed 7 secret entries; corrected 0; 4 unresolved; 2 chmod failure\(s\)/)
      assert.doesNotMatch(output, /Pairing complete\.|launchd jobs loaded\.|Done\./,
        'a failed permission check must not announce installation success')
      assert.equal(Number(fs.readFileSync(install.secureCount, 'utf8')), failAt)
      const actions = fs.existsSync(install.launchLog) ? fs.readFileSync(install.launchLog, 'utf8') : ''
      const state = fs.readFileSync(install.state, 'utf8')
      if (failAt === 1) {
        assert.equal(actions, '', 'first-check failure must happen before unloading jobs')
        assert.match(state, /com\.whatsapp-connector\.daemon/)
        assert.match(state, /com\.whatsapp-connector\.watchdog/)
        assert.equal(fs.existsSync(path.join(install.root, 'vault', 'connectors', 'whatsapp', 'daemon.mjs')), false,
          'first-check failure must happen before copying programs')
      } else {
        assert.match(actions, /unload com\.whatsapp-connector\.daemon/)
        assert.match(actions, /unload com\.whatsapp-connector\.watchdog/)
        assert.match(actions, /load com\.whatsapp-connector\.daemon/)
        assert.match(actions, /load com\.whatsapp-connector\.watchdog/)
        assert.match(state, /com\.whatsapp-connector\.daemon/)
        assert.match(state, /com\.whatsapp-connector\.watchdog/)
      }
    } finally { fs.rmSync(install.root, { recursive: true, force: true }) }
  }

  const root = tempRoot('wa-permisos-ac003-')
  try {
    const { dir, target } = pyCopy(root)
    createLooseTree(dir)
    const bytesBefore = fs.readFileSync(path.join(dir, 'baileys_store.json'))
    const run = runPy(target, ['secure-secrets'])
    assert.equal(run.status, 0, run.stderr || run.stdout)
    assert.match(run.stdout, /Secret permissions: PASS/)
    assert.match(run.stdout, /corrected \d+;/)
    assert.doesNotMatch(run.stdout, /baileys_auth|pre-key|creds\.json|SYNTHETIC_SECRET_BYTES/)
    assertPrivateTree(dir)
    assert.deepEqual(fs.readFileSync(path.join(dir, 'baileys_store.json')), bytesBefore,
      'permission repair must not rewrite secret bytes')

    const alreadyPrivate = runPy(target, ['secure-secrets'])
    assert.equal(alreadyPrivate.status, 0)
    assert.match(alreadyPrivate.stdout, /corrected 0;/)

    const outside = path.join(root, 'outside-secret')
    fs.writeFileSync(outside, 'OUTSIDE_SECRET_SENTINEL', { mode: 0o644 })
    fs.symlinkSync(outside, path.join(dir, 'baileys_auth', 'outside-link'))
    const linked = runPy(target, ['secure-secrets'])
    assert.equal(linked.status, 1, linked.stdout)
    assert.match(linked.stdout, /Secret permissions: FAIL/)
    assert.doesNotMatch(linked.stdout, /outside-link|outside-secret|OUTSIDE_SECRET_SENTINEL/)
    assert.equal(fs.statSync(outside).mode & 0o777, 0o644, 'normalizer must not chmod through a link')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('ac004 fix re-mide secret-perms y solo declara éxito cuando doctor da PASS', () => {
  const root = tempRoot('wa-permisos-ac004-')
  try {
    const { dir, target } = pyCopy(root)
    fs.mkdirSync(path.join(dir, 'baileys_auth'), { recursive: true, mode: 0o755 })
    fs.chmodSync(path.join(dir, 'baileys_auth'), 0o755)
    fs.writeFileSync(path.join(dir, 'baileys_auth', 'creds-fixture.json'), 'SYNTHETIC_SECRET_BYTES', { mode: 0o644 })
    fs.chmodSync(path.join(dir, 'baileys_auth', 'creds-fixture.json'), 0o644)

    const code = String.raw`
import contextlib, io, json, runpy, sys
from pathlib import Path
from types import SimpleNamespace
m = runpy.run_path(sys.argv[1])
g = m['_secret_permissions_check'].__globals__
script_dir = Path(sys.argv[2])
g['SCRIPT_DIR'] = script_dir
g['AUTH_DIR'] = script_dir / 'baileys_auth'
before = m['_secret_permissions_check']()
assert before.name == 'secret-perms' and before.status == 'FAIL'
original_chmod = g['_chmod_secret_path']
def denied(*args, **kwargs): raise PermissionError('private-path-and-secret-name-must-not-escape')
g['_chmod_secret_path'] = denied
success, detail = m['_fix_chmod_auth_dir']()
g['_chmod_secret_path'] = original_chmod
assert not success, 'chmod failure must fail the repair result'
assert 'PermissionError' not in detail and 'private-path' not in detail and 'creds-fixture' not in detail
fake_calls = [0]
def fake_run_checks():
    fake_calls[0] += 1
    if fake_calls[0] == 1:
        return [g['CheckResult']('FAIL', 'secret-perms', 'synthetic loose modes', fix_auto=m['_fix_chmod_auth_dir'])]
    return [m['_secret_permissions_check']()]
g['run_checks'] = fake_run_checks
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = m['cmd_fix'](SimpleNamespace(quiet=False))
assert code == 0 and fake_calls[0] == 2, out.getvalue()
assert m['_secret_permissions_check']().status == 'PASS'
for text in ('creds-fixture', 'private-path', 'SYNTHETIC_SECRET_BYTES'):
    assert text not in out.getvalue(), text
print(json.dumps({'code': code, 'result': m['_secret_permissions_check']().status, 'summary': out.getvalue()}))
`
    const run = runPython(code, [target, dir])
    assert.equal(run.status, 0, run.stderr || run.stdout)
    const result = JSON.parse(run.stdout)
    assert.equal(result.code, 0)
    assert.equal(result.result, 'PASS')

    const unknownCode = String.raw`
import contextlib, io, json, runpy, sys
from types import SimpleNamespace
m = runpy.run_path(sys.argv[1])
g = m['_secret_permissions_check'].__globals__
g['run_checks'] = lambda: [g['CheckResult']('UNKNOWN', 'key-inventory', 'synthetic unavailable evidence')]
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = m['cmd_fix'](SimpleNamespace(quiet=False))
assert code != 0, out.getvalue()
assert 'healthy' not in out.getvalue().lower(), out.getvalue()
assert '1 issue(s) still need attention' in out.getvalue(), out.getvalue()
print(json.dumps({'code': code, 'summary': out.getvalue()}))
`
    const unknownRun = runPython(unknownCode, [target])
    assert.equal(unknownRun.status, 0, unknownRun.stderr || unknownRun.stdout)
    assert.notEqual(JSON.parse(unknownRun.stdout).code, 0)

    const repairSource = mutateWaFix(fs.readFileSync(waFixPath, 'utf8'))
    assert.match(repairSource, /subprocess\.Popen\(\s*\["node", str\(SYNC_SCRIPT\)/)
    assert.match(repairSource, /sync_proc\.terminate\(\)[\s\S]*?_fix_chmod_auth_dir\(\)/,
      'repair must check permissions after sync has stopped')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('ac005 la muestra fresca queda clasificada por patrón y las salidas no revelan secretos', () => {
  // Literal observation recorded in the pairing cell; the counts describe this
  // sample only and are not a universal number of files in a session.
  const freshPairingSample = {
    source: 'scripts/sync.mjs pairing through useMultiFileAuthState; fresh cell sample',
    entries: [
      { pattern: 'baileys_auth/', kind: 'directory', mode: '0755' },
      { pattern: 'baileys_auth/pre-key-*.json', kind: 'file', count: 28, mode: '0644' },
      { pattern: 'baileys_auth/app-state-sync-*.json', kind: 'file', count: 3, mode: '0644' },
      { pattern: 'baileys_store.json', kind: 'file', count: 1, mode: '0644' },
      { pattern: 'baileys_auth/creds.json', kind: 'file', count: 1, mode: '0600' },
    ],
  }
  assert.match(freshPairingSample.source, /useMultiFileAuthState/)
  assert.deepEqual(freshPairingSample.entries.map(({ pattern, kind, count, mode }) => [pattern, kind, count, mode]), [
    ['baileys_auth/', 'directory', undefined, '0755'],
    ['baileys_auth/pre-key-*.json', 'file', 28, '0644'],
    ['baileys_auth/app-state-sync-*.json', 'file', 3, '0644'],
    ['baileys_store.json', 'file', 1, '0644'],
    ['baileys_auth/creds.json', 'file', 1, '0600'],
  ])
  const sync = fs.readFileSync(syncPath, 'utf8')
  assert.match(sync, /useMultiFileAuthState\(AUTH_DIR\)/)

  const root = tempRoot('wa-permisos-ac005-')
  try {
    const { dir, target } = pyCopy(root)
    createLooseTree(dir)
    const run = runPy(target, ['secure-secrets'])
    assert.equal(run.status, 0, run.stderr || run.stdout)
    const report = run.stdout
    for (const secret of [
      'creds.json', 'pre-key-secret-fixture.json', 'session-fixture.json',
      'SYNTHETIC_SECRET_BYTES', 'PRIVATE_SESSION_SENTINEL',
    ]) assert.ok(!report.includes(secret), `permission output exposed ${secret}`)
    assert.match(report, /Secret permissions: PASS \(Reviewed \d+ secret entr(?:y|ies); corrected \d+; 0 unresolved;/)

    const doctor = runPy(target, ['doctor', '--json'])
    assert.ok(doctor.stdout, doctor.stderr)
    for (const secret of ['creds.json', 'pre-key-secret-fixture.json', 'SYNTHETIC_SECRET_BYTES']) {
      assert.ok(!doctor.stdout.includes(secret), `doctor JSON exposed ${secret}`)
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('ac004 secure-secrets recorre cientos de directorios con pocos descriptores', () => {
  const root = tempRoot('wa-permisos-fd-ac004-')
  try {
    const { dir, target } = pyCopy(root)
    const auth = path.join(dir, 'baileys_auth')
    fs.mkdirSync(auth, { mode: 0o700 })
    for (let i = 0; i < 400; i++) {
      const child = path.join(auth, `session-${String(i).padStart(4, '0')}`)
      fs.mkdirSync(child, { mode: 0o755 })
      fs.chmodSync(child, 0o755)
    }
    const code = String.raw`
import resource, runpy, sys
from pathlib import Path
from types import SimpleNamespace
soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
limit = min(32, hard)
assert limit >= 16, limit
resource.setrlimit(resource.RLIMIT_NOFILE, (limit, limit))
m = runpy.run_path(sys.argv[1])
g = m['cmd_secure_secrets'].__globals__
script_dir = Path(sys.argv[2])
g['SCRIPT_DIR'] = script_dir
g['AUTH_DIR'] = script_dir / 'baileys_auth'
code = m['cmd_secure_secrets'](SimpleNamespace())
assert code == 0
entries = list((script_dir / 'baileys_auth').iterdir())
assert len(entries) == 400
assert all(p.stat().st_mode & 0o777 == 0o700 for p in entries)
print('bounded descriptor walk passed')
`
    const run = runPython(code, [target, dir], { timeout: 30000 })
    assert.equal(run.status, 0, run.stderr || run.stdout)
    assert.match(run.stdout, /Reviewed 401 secret entries;/)
    assert.match(run.stdout, /bounded descriptor walk passed/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
