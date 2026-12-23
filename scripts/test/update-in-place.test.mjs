import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  ROOT, createUpdateFixture, assertIsolatedDoubles, runUpdate, snapshotFiles, cleanupFixture,
} from './lib/update-harness.mjs'

test('in-place update preserves auth bytes, atomically replaces its updater and loads the real daemon with a registered session', () => {
  const f = createUpdateFixture()
  try {
    const beforeAuth = snapshotFiles(f.auth)
    const distinctUpdater = `${fs.readFileSync(path.join(f.source, 'update.sh'), 'utf8')}\n# source updater differs from the installed file\n`
    fs.writeFileSync(path.join(f.source, 'update.sh'), distinctUpdater)
    const update = runUpdate(f, ['--source', f.source])
    assert.equal(update.status, 0, `${update.stdout}\n${update.stderr}`)
    assert.deepEqual(snapshotFiles(f.auth), beforeAuth)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, 'atomic-auth-state.mjs'), 'utf8'), fs.readFileSync(path.join(f.source, 'scripts/atomic-auth-state.mjs'), 'utf8'))
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, 'update.sh'), 'utf8'), distinctUpdater)
    assert.ok(fs.existsSync(path.join(f.scriptsDir, 'node_modules.prev', 'old-module.txt')))
    const ignoreEntries = [
      'node_modules.prev/', 'mcp/node_modules.prev/', '.update-txn.*/', '.update-prev/',
      '.wa-paused*', '.wa-logged-out', '.wa-logged-out-alerted', '.daemon_heartbeat.tmp-*',
      '.daemon_heartbeat.logout-*', '.wa-watchdog-reachable', '.update-lock*/', 'logs/',
    ]
    for (const entry of ignoreEntries) assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.gitignore'), 'utf8').split(/\r?\n/).filter((line) => line === entry).length, 1)
    const repeatedUpdate = runUpdate(f, ['--source', f.source])
    assert.equal(repeatedUpdate.status, 0, `${repeatedUpdate.stdout}\n${repeatedUpdate.stderr}`)
    for (const entry of ignoreEntries) assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.gitignore'), 'utf8').split(/\r?\n/).filter((line) => line === entry).length, 1)

    const generatedSkill = fs.readFileSync(path.join(f.home, '.claude/skills/whatsapp-recovery/SKILL.md'), 'utf8')
    assert.ok(generatedSkill.includes(`bash "${f.scriptsDir}/update.sh"`))
    assert.ok(generatedSkill.includes(`bash "${f.source}/update.sh"`))
    assert.doesNotMatch(generatedSkill, /__[A-Z][A-Z_]+__/)
    assert.doesNotMatch(generatedSkill, /rm -rf/)
    const installedReadme = fs.readFileSync(path.join(f.scriptsDir, 'README.md'), 'utf8')
    assert.match(installedReadme, /connectors\/whatsapp\/update\.sh/)
    assert.ok(fs.readFileSync(f.log, 'utf8').includes('launchctl load'))
    assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /launchctl .*\.plist.*\/Users\//)

    // Run the production daemon with a synthetic Baileys implementation. The
    // auth state is read by atomic-auth-state.mjs; the double records whether
    // the real daemon supplied a registered session to socket creation.
    const actualModules = path.join(ROOT, 'scripts/node_modules')
    fs.rmSync(path.join(f.scriptsDir, 'node_modules'), { recursive: true, force: true })
    fs.symlinkSync(actualModules, path.join(f.scriptsDir, 'node_modules'), 'dir')
    fs.mkdirSync(path.join(f.scriptsDir, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(f.auth, '.baileys-version'), '6.17.16\n')
    const authBeforeDaemon = snapshotFiles(f.auth)
    const loader = path.join(f.temp, 'baileys-loader.mjs')
    const capture = path.join(f.temp, 'daemon-capture.json')
    fs.writeFileSync(loader, `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@whiskeysockets/baileys') {
    const source = \`
      import fs from 'node:fs';
      export const useMultiFileAuthState = async () => ({ state: { creds: {} }, saveCreds: async () => {} });
      export const fetchLatestBaileysVersion = async () => ({ version: [2, 3000, 1015901307] });
      export const DisconnectReason = { loggedOut: 401 };
      export const isJidGroup = () => false;
      export const isJidStatusBroadcast = () => false;
      export const isJidNewsletter = () => false;
      export const initAuthCreds = () => ({ registered: false });
      export const BufferJSON = { replacer: (_k, v) => v, reviver: (_k, v) => v };
      export const proto = { Message: { AppStateSyncKeyData: { fromObject: x => x } } };
      export function makeWASocket(options) {
        const registered = options.auth.creds.registered === true;
        fs.writeFileSync(process.env.WA_TEST_CAPTURE, JSON.stringify({ registered, qrRequested: !registered }));
        setTimeout(() => process.kill(process.pid, 'SIGTERM'), 40);
        return { user: { id: 'synthetic@s.whatsapp.net' }, end() {}, ev: { on() {}, removeAllListeners() {} } };
      }
      export default { makeWASocket };
    \`;
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`)
    const daemonEnv = {
      ...f.env,
      WA_TEST_CAPTURE: capture,
      WA_INBOX_PATH: path.join(f.temp, 'inbox'),
      VAULT_ROOT: path.join(f.temp, 'vault'),
      WA_SOCKET_PATH: path.join(f.temp, 'daemon.sock'),
      WA_AUDIT_ROTATE_MS: '3600000',
    }
    const runDaemon = () => spawnSync(process.execPath, ['--experimental-loader', loader, path.join(f.scriptsDir, 'daemon.mjs')], {
      cwd: f.scriptsDir, env: daemonEnv, encoding: 'utf8', timeout: 10000,
    })
    const daemon = runDaemon()
    assert.equal(daemon.status, 0, `${daemon.stdout}\n${daemon.stderr}`)
    const firstHeartbeat = JSON.parse(fs.readFileSync(path.join(f.scriptsDir, '.daemon_heartbeat'), 'utf8'))
    assert.equal(firstHeartbeat.connected, false)
    assert.equal(firstHeartbeat.starts24h, 1, 'beginProcessRun is published before the first connection attempt')
    const session = JSON.parse(fs.readFileSync(capture, 'utf8'))
    assert.equal(session.registered, true)
    assert.equal(session.qrRequested, false)

    const backups = fs.readdirSync(f.scriptsDir).filter((name) => name.startsWith('baileys_auth_backup_6.17.16_'))
    assert.equal(backups.length, 1)
    const authBackup = path.join(f.scriptsDir, backups[0])
    assert.equal(fs.statSync(authBackup).mode & 0o777, 0o700)
    assert.deepEqual(snapshotFiles(authBackup), authBeforeDaemon)
    assert.equal(fs.readFileSync(path.join(f.auth, '.baileys-version'), 'utf8'), '6.7.24\n')

    const secondDaemon = runDaemon()
    assert.equal(secondDaemon.status, 0, `${secondDaemon.stdout}\n${secondDaemon.stderr}`)
    assert.deepEqual(fs.readdirSync(f.scriptsDir).filter((name) => name.startsWith('baileys_auth_backup_6.17.16_')), backups)

    // Mutant check: omitting the pre-socket backup call must make the backup
    // assertion fail. The mutation affects only this temporary install.
    const installedDaemon = path.join(f.scriptsDir, 'daemon.mjs')
    const daemonSource = fs.readFileSync(installedDaemon, 'utf8')
    assert.ok(daemonSource.includes('  ensureAuthVersionBackup()\n'))
    fs.rmSync(authBackup, { recursive: true, force: true })
    fs.writeFileSync(path.join(f.auth, '.baileys-version'), '6.17.16\n')
    fs.writeFileSync(installedDaemon, daemonSource.replace('  ensureAuthVersionBackup()\n', ''))
    const mutantDaemon = runDaemon()
    assert.equal(mutantDaemon.status, 0, `${mutantDaemon.stdout}\n${mutantDaemon.stderr}`)
    assert.throws(() => {
      const mutantBackups = fs.readdirSync(f.scriptsDir).filter((name) => name.startsWith('baileys_auth_backup_'))
      assert.ok(mutantBackups.length > 0, 'auth backup missing')
    }, /auth backup missing/)

    fs.rmSync(path.join(f.scriptsDir, '.connector-source'), { force: true })
    const beforeFailure = snapshotFiles(f.scriptsDir)
    const missingSource = runUpdate(f)
    assert.notEqual(missingSource.status, 0)
    assert.match(`${missingSource.stdout}\n${missingSource.stderr}`, /source unavailable|recovery/i)
    assert.deepEqual(snapshotFiles(f.scriptsDir), beforeFailure)
  } finally {
    cleanupFixture(f)
  }
})

test('npm ci failure leaves the installed programs, lock and modules untouched', () => {
  const f = createUpdateFixture()
  try {
    f.env.STUB_NPM_FAIL = '1'
    const before = snapshotFiles(f.scriptsDir)
    const result = runUpdate(f, ['--source', f.source])
    assert.notEqual(result.status, 0)
    assert.deepEqual(snapshotFiles(f.scriptsDir), before)
    assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /launchctl unload/)
  } finally {
    cleanupFixture(f)
  }
})

test('a cp failure after npm staging restores modules and programs and reloads both jobs', () => {
  const f = createUpdateFixture()
  try {
    f.env.STUB_CP_FAIL_MATCH = '/.connector-source.update-tmp.'
    const before = snapshotFiles(f.scriptsDir)
    const result = runUpdate(f, ['--source', f.source])
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.deepEqual(snapshotFiles(f.scriptsDir), before)
    const log = fs.readFileSync(f.log, 'utf8')
    assert.match(log, /cp injected failure/)
    assert.match(log, /launchctl load .*daemon\.plist/)
    assert.match(log, /launchctl load .*watchdog\.plist/)
  } finally {
    cleanupFixture(f)
  }
})

test('F2: Baileys 6.17.x -> 6.7.24 is the supported migration: no flag, session backed up byte for byte first', () => {
  const f = createUpdateFixture()
  try {
    fs.writeFileSync(path.join(f.scriptsDir, 'node_modules/@whiskeysockets/baileys/package.json'), '{"version":"6.17.16"}\n')
    const beforeAuth = snapshotFiles(f.auth)
    const result = runUpdate(f, ['--source', f.source])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(`${result.stdout}\n${result.stderr}`, /6\.17\.16 -> 6\.7\.24 is the supported migration/)
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /newer than package Baileys/)
    const backup = fs.readdirSync(f.scriptsDir).find((name) => name.startsWith('baileys_auth_backup_6.17.16_'))
    assert.ok(backup)
    assert.equal(fs.statSync(path.join(f.scriptsDir, backup)).mode & 0o777, 0o700)
    assert.deepEqual(snapshotFiles(path.join(f.scriptsDir, backup)), beforeAuth)
  } finally {
    cleanupFixture(f)
  }
})

test('Baileys downgrade stops before touching the install unless explicitly allowed and backed up', () => {
  const blocked = createUpdateFixture()
  try {
    fs.writeFileSync(path.join(blocked.scriptsDir, 'node_modules/@whiskeysockets/baileys/package.json'), '{"version":"6.8.0"}\n')
    const before = snapshotFiles(blocked.scriptsDir)
    const result = runUpdate(blocked, ['--source', blocked.source])
    assert.equal(result.status, 3, `${result.stdout}\n${result.stderr}`)
    assert.match(`${result.stdout}\n${result.stderr}`, /newer than package Baileys.*allow-baileys-downgrade/i)
    assert.deepEqual(snapshotFiles(blocked.scriptsDir), before)
    assert.doesNotMatch(fs.readFileSync(blocked.log, 'utf8'), /launchctl unload/)
    assert.equal(fs.readdirSync(blocked.scriptsDir).some((name) => name.startsWith('baileys_auth_backup_')), false)
  } finally {
    cleanupFixture(blocked)
  }

  const allowed = createUpdateFixture()
  try {
    fs.writeFileSync(path.join(allowed.scriptsDir, 'node_modules/@whiskeysockets/baileys/package.json'), '{"version":"6.17.16"}\n')
    const beforeAuth = snapshotFiles(allowed.auth)
    const result = runUpdate(allowed, ['--source', allowed.source, '--allow-baileys-downgrade'])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.deepEqual(snapshotFiles(allowed.auth), beforeAuth)
    const backup = fs.readdirSync(allowed.scriptsDir).find((name) => name.startsWith('baileys_auth_backup_'))
    assert.ok(backup)
    assert.equal(fs.statSync(path.join(allowed.scriptsDir, backup)).mode & 0o777, 0o700)
    assert.deepEqual(snapshotFiles(path.join(allowed.scriptsDir, backup)), beforeAuth)
  } finally {
    cleanupFixture(allowed)
  }
})

test('wa-fix repair backup pruning always preserves version-transition auth backups', () => {
  const f = createUpdateFixture()
  try {
    const repairOld = path.join(f.scriptsDir, 'baileys_auth_pre_repair_old')
    const repairNew = path.join(f.scriptsDir, 'baileys_auth_pre_repair_new')
    const versionBackup = path.join(f.scriptsDir, 'baileys_auth_backup_6.17.16_20261130')
    for (const dir of [repairOld, repairNew, versionBackup]) fs.mkdirSync(dir)
    fs.utimesSync(repairOld, new Date(1), new Date(1))
    const code = "import importlib.util,pathlib,sys\nspec=importlib.util.spec_from_file_location('wa_fix',sys.argv[1])\nwa=importlib.util.module_from_spec(spec);spec.loader.exec_module(wa)\nwa.SCRIPT_DIR=pathlib.Path(sys.argv[2])\nwa._prune_repair_backups(keep=1)\n"
    const result = spawnSync('python3', ['-c', code, path.join(ROOT, 'scripts/wa-fix.py'), f.scriptsDir], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.equal(fs.existsSync(repairOld), false)
    assert.equal(fs.existsSync(repairNew), true)
    assert.equal(fs.existsSync(versionBackup), true)
  } finally {
    cleanupFixture(f)
  }
})

test('one-off --source does not replace a registered checkout and warns when versions do not advance', () => {
  const f = createUpdateFixture()
  try {
    const registered = path.join(f.temp, 'registered-checkout')
    fs.mkdirSync(path.join(registered, '.git'), { recursive: true })
    fs.writeFileSync(path.join(f.scriptsDir, '.connector-source'), `${registered}\n`)
    fs.writeFileSync(path.join(f.scriptsDir, 'package.json'), '{"name":"whatsapp-vault-connector","version":"3.1.0"}\n')
    const result = runUpdate(f, ['--source', f.source])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /source version 3\.1\.0 does not advance installed version 3\.1\.0/)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.connector-source'), 'utf8'), `${registered}\n`)
    const skill = fs.readFileSync(path.join(f.home, '.claude/skills/whatsapp-recovery/SKILL.md'), 'utf8')
    assert.ok(skill.includes(`bash "${registered}/update.sh"`))
    assert.ok(!skill.includes(`bash "${f.source}/update.sh"`))
  } finally {
    cleanupFixture(f)
  }
})

test('a new ZIP replaces an older registered ZIP, so a later plain update does not go back', () => {
  const f = createUpdateFixture()
  try {
    const old = path.join(f.temp, 'old-zip')
    fs.cpSync(f.source, old, { recursive: true })
    fs.appendFileSync(path.join(old, 'scripts', 'daemon.mjs'), '\n// OLD RELEASE\n')
    fs.writeFileSync(path.join(f.scriptsDir, '.connector-source'), `${old}\n`)
    const first = runUpdate(f, ['--source', f.source])
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.connector-source'), 'utf8'), `${f.source}\n`)
    const second = runUpdate(f)
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`)
    assert.doesNotMatch(fs.readFileSync(path.join(f.scriptsDir, 'daemon.mjs'), 'utf8'), /OLD RELEASE/)
  } finally {
    cleanupFixture(f)
  }
})

test('running a package updater uses that package instead of a different registered checkout', () => {
  const f = createUpdateFixture()
  try {
    const registered = path.join(f.temp, 'registered-checkout')
    fs.mkdirSync(path.join(registered, '.git'), { recursive: true })
    fs.writeFileSync(path.join(f.scriptsDir, '.connector-source'), `${registered}\n`)
    fs.writeFileSync(path.join(f.scriptsDir, 'package.json'), '{"name":"whatsapp-vault-connector","version":"3.1.0"}\n')
    assertIsolatedDoubles(f)
    const result = spawnSync('/bin/bash', [path.join(f.source, 'update.sh')], { env: f.env, encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.ok(result.stdout.includes(`complete from ${f.source}`))
    assert.match(result.stdout, /source version 3\.1\.0 does not advance installed version 3\.1\.0/)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.connector-source'), 'utf8'), `${registered}\n`)
    const skill = fs.readFileSync(path.join(f.home, '.claude/skills/whatsapp-recovery/SKILL.md'), 'utf8')
    assert.ok(skill.includes(`bash "${registered}/update.sh"`))
    assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /git pull/)
  } finally {
    cleanupFixture(f)
  }
})

test('a pulled updater re-executes once and validates the pulled source', () => {
  const f = createUpdateFixture()
  try {
    fs.mkdirSync(path.join(f.source, '.git'))
    fs.writeFileSync(path.join(f.scriptsDir, '.connector-source'), `${f.source}\n`)
    const marker = path.join(f.temp, 'reexecuted.txt')
    f.env.REEXEC_MARKER = marker
    fs.appendFileSync(path.join(f.source, 'update.sh'), '\nprintf "reexecuted\\n" >> "$REEXEC_MARKER"\n')
    const result = runUpdate(f)
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.equal(fs.readFileSync(marker, 'utf8'), 'reexecuted\n')
    assert.match(fs.readFileSync(f.log, 'utf8'), /git -C .* pull --ff-only origin main/)
  } finally {
    cleanupFixture(f)
  }
})

test('a daemon that does not publish a live heartbeat rolls the update back and reloads both jobs', () => {
  const f = createUpdateFixture()
  try {
    f.env.STUB_DAEMON_NEVER_START = '1'
    const before = snapshotFiles(f.scriptsDir)
    const result = runUpdate(f, ['--source', f.source])
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}\n${result.stderr}`, /daemon did not produce a live heartbeat/i)
    assert.deepEqual(snapshotFiles(f.scriptsDir), before)
    const log = fs.readFileSync(f.log, 'utf8')
    assert.match(log, /launchctl unload .*daemon\.plist/)
    assert.match(log, /launchctl load .*daemon\.plist/)
    assert.match(log, /launchctl load .*watchdog\.plist/)
  } finally {
    cleanupFixture(f)
  }
})

test('update removes old transaction directories and traps HUP', () => {
  const f = createUpdateFixture()
  try {
    const stale = path.join(f.scriptsDir, '.update-txn.abandoned')
    fs.mkdirSync(stale)
    fs.writeFileSync(path.join(stale, 'old-backup'), 'stale transaction\n')
    fs.utimesSync(stale, new Date(1), new Date(1))
    const result = runUpdate(f, ['--source', f.source])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.equal(fs.existsSync(stale), false)
    assert.match(fs.readFileSync(path.join(f.scriptsDir, 'update.sh'), 'utf8'), /trap 'exit 129' HUP/)
  } finally {
    cleanupFixture(f)
  }
})

test('a plist backup cp failure before UPDATE_STARTED leaves every live file byte-identical', () => {
  const f = createUpdateFixture()
  try {
    const daemonPlist = path.join(f.home, 'Library/LaunchAgents', `${f.daemonLabel}.plist`)
    const watchdogPlist = path.join(f.home, 'Library/LaunchAgents', `${f.watchdogLabel}.plist`)
    const daemonBefore = fs.readFileSync(daemonPlist)
    const watchdogBefore = fs.readFileSync(watchdogPlist)
    const filesBefore = snapshotFiles(f.scriptsDir)
    f.env.STUB_CP_FAIL_MATCH = daemonPlist
    f.env.STUB_CP_FAIL_ALWAYS = '1'
    const result = runUpdate(f, ['--source', f.source])
    assert.notEqual(result.status, 0)
    assert.deepEqual(snapshotFiles(f.scriptsDir), filesBefore)
    assert.deepEqual(fs.readFileSync(daemonPlist), daemonBefore)
    assert.deepEqual(fs.readFileSync(watchdogPlist), watchdogBefore)
    assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /launchctl (?:unload|load)/)
  } finally {
    cleanupFixture(f)
  }
})

test('--rollback restores the last successful snapshot and uses node_modules.prev', () => {
  const f = createUpdateFixture()
  try {
    const before = snapshotFiles(f.scriptsDir)
    const daemonPlist = path.join(f.home, 'Library/LaunchAgents', `${f.daemonLabel}.plist`)
    const watchdogPlist = path.join(f.home, 'Library/LaunchAgents', `${f.watchdogLabel}.plist`)
    const daemonPlistBefore = fs.readFileSync(daemonPlist)
    const watchdogPlistBefore = fs.readFileSync(watchdogPlist)
    const update = runUpdate(f, ['--source', f.source])
    assert.equal(update.status, 0, `${update.stdout}\n${update.stderr}`)
    assert.ok(fs.readdirSync(path.join(f.scriptsDir, '.update-prev')).some((name) => !name.startsWith('.')))
    assert.ok(fs.existsSync(path.join(f.scriptsDir, 'node_modules.prev')))

    const rollback = runUpdate(f, ['--rollback'])
    assert.equal(rollback.status, 0, `${rollback.stdout}\n${rollback.stderr}`)
    for (const [relative, expected] of before) {
      assert.deepEqual(fs.readFileSync(path.join(f.scriptsDir, relative)), expected, relative)
    }
    assert.deepEqual(fs.readFileSync(daemonPlist), daemonPlistBefore)
    assert.deepEqual(fs.readFileSync(watchdogPlist), watchdogPlistBefore)
    assert.equal(fs.existsSync(path.join(f.home, '.claude/skills/whatsapp-recovery/SKILL.md')), false)
    assert.match(fs.readFileSync(f.log, 'utf8'), /launchctl load .*daemon\.plist/)
  } finally {
    cleanupFixture(f)
  }
})

test('--rollback prints an exact npm ci command when the prior dependency tree is missing', () => {
  const f = createUpdateFixture()
  try {
    const update = runUpdate(f, ['--source', f.source])
    assert.equal(update.status, 0, `${update.stdout}\n${update.stderr}`)
    fs.rmSync(path.join(f.scriptsDir, 'node_modules.prev'), { recursive: true, force: true })
    fs.rmSync(path.join(f.scriptsDir, 'node_modules'), { recursive: true, force: true })
    const rollback = runUpdate(f, ['--rollback'])
    assert.equal(rollback.status, 0, `${rollback.stdout}\n${rollback.stderr}`)
    assert.ok(rollback.stdout.includes(`run: cd ${f.scriptsDir} && npm ci --omit=dev`), rollback.stdout)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, 'package-lock.json'), 'utf8'), '{"old-lock":true}\n')
  } finally {
    cleanupFixture(f)
  }
})

test('missing launchctl double trips the harness preflight before updater execution', () => {
  const f = createUpdateFixture()
  try {
    const poison = path.join(f.temp, 'poison')
    fs.mkdirSync(poison)
    fs.writeFileSync(path.join(poison, 'launchctl'), '#!/bin/sh\nprintf "POISON launchctl %s\\n" "$*" >> "$STUB_LOG"\nexit 99\n', { mode: 0o755 })
    fs.rmSync(path.join(f.stubBin, 'launchctl'))
    f.env.PATH = `${poison}:${f.stubBin}:${process.env.PATH}`
    assert.throws(() => runUpdate(f, ['--source', f.source]), /isolation preflight: launchctl double missing/)
    assert.equal(fs.readFileSync(f.log, 'utf8'), '')
    assert.match(fs.readFileSync(f.installScript, 'utf8'), /source unavailable/)
  } finally {
    cleanupFixture(f)
  }
})
