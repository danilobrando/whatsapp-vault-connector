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

    const generatedSkill = fs.readFileSync(path.join(f.home, '.claude/skills/whatsapp-recovery/SKILL.md'), 'utf8')
    assert.ok(generatedSkill.includes(`bash "${f.scriptsDir}/update.sh"`))
    assert.ok(generatedSkill.includes(`bash "${f.source}/update.sh"`))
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
    const daemon = spawnSync(process.execPath, ['--experimental-loader', loader, path.join(f.scriptsDir, 'daemon.mjs')], {
      cwd: f.scriptsDir, env: daemonEnv, encoding: 'utf8', timeout: 10000,
    })
    assert.equal(daemon.status, 0, `${daemon.stdout}\n${daemon.stderr}`)
    const session = JSON.parse(fs.readFileSync(capture, 'utf8'))
    assert.equal(session.registered, true)
    assert.equal(session.qrRequested, false)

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

test('Baileys downgrade stops before touching the install unless explicitly allowed and backed up', () => {
  const blocked = createUpdateFixture()
  try {
    fs.writeFileSync(path.join(blocked.scriptsDir, 'node_modules/@whiskeysockets/baileys/package.json'), '{"version":"6.17.16"}\n')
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

test('one-off --source does not replace a registered checkout and warns when versions do not advance', () => {
  const f = createUpdateFixture()
  try {
    const registered = path.join(f.temp, 'registered-checkout')
    fs.mkdirSync(registered)
    fs.writeFileSync(path.join(f.scriptsDir, '.connector-source'), `${registered}\n`)
    fs.writeFileSync(path.join(f.scriptsDir, 'package.json'), '{"name":"whatsapp-vault-connector","version":"3.1.0"}\n')
    const result = runUpdate(f, ['--source', f.source])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /source version 3\.1\.0 does not advance installed version 3\.1\.0/)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.connector-source'), 'utf8'), `${registered}\n`)
  } finally {
    cleanupFixture(f)
  }
})

test('running a package updater uses that package instead of a different registered checkout', () => {
  const f = createUpdateFixture()
  try {
    const registered = path.join(f.temp, 'registered-checkout')
    fs.mkdirSync(registered)
    fs.writeFileSync(path.join(f.scriptsDir, '.connector-source'), `${registered}\n`)
    fs.writeFileSync(path.join(f.scriptsDir, 'package.json'), '{"name":"whatsapp-vault-connector","version":"3.1.0"}\n')
    assertIsolatedDoubles(f)
    const result = spawnSync('/bin/bash', [path.join(f.source, 'update.sh')], { env: f.env, encoding: 'utf8' })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.ok(result.stdout.includes(`complete from ${f.source}`))
    assert.match(result.stdout, /source version 3\.1\.0 does not advance installed version 3\.1\.0/)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.connector-source'), 'utf8'), `${registered}\n`)
    assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /git pull/)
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
