import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import {
  ROOT, createUpdateFixture, runUpdate, snapshotFiles, cleanupFixture,
} from './lib/update-harness.mjs'

test('synthetic in-place update preserves auth bytes and verifies packaged source without real launchctl', () => {
  const f = createUpdateFixture()
  try {
    const beforeAuth = snapshotFiles(f.auth)
    const update = runUpdate(f, ['--source', f.source])
    assert.equal(update.status, 0, `${update.stdout}\n${update.stderr}`)
    assert.deepEqual(snapshotFiles(f.auth), beforeAuth)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, 'atomic-auth-state.mjs'), 'utf8'), fs.readFileSync(path.join(f.source, 'scripts/atomic-auth-state.mjs'), 'utf8'))

    const generatedSkill = fs.readFileSync(path.join(f.home, '.claude/skills/whatsapp-recovery/SKILL.md'), 'utf8')
    assert.ok(generatedSkill.includes(`bash "${f.scriptsDir}/update.sh"`))
    assert.doesNotMatch(generatedSkill, /__CLONE_DIR__|__SCRIPTS_DIR__|missing-update\.sh|rm -rf/)
    const installedReadme = fs.readFileSync(path.join(f.scriptsDir, 'README.md'), 'utf8')
    assert.match(installedReadme, /connectors\/whatsapp\/update\.sh/)
    assert.ok(fs.readFileSync(f.log, 'utf8').includes('launchctl'))
    assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /launchctl .*\.plist.*\/Users\//)

    const loader = path.join(f.temp, 'baileys-double.mjs')
    const simulation = path.join(f.temp, 'session-simulation.mjs')
    fs.writeFileSync(loader, `import fs from 'node:fs';\nimport { resolveBaileys } from ${JSON.stringify(`file://${path.join(f.scriptsDir, 'lib/baileys-compat.mjs')}`)};\nconst api={useMultiFileAuthState:async d=>{const p=d+'/creds.json';const exists=fs.existsSync(p);globalThis.qrRequests=(globalThis.qrRequests||0)+(!exists?1:0);return {state:{creds:exists?JSON.parse(fs.readFileSync(p,'utf8')):null}}},fetchLatestBaileysVersion:async()=>({}),DisconnectReason:{loggedOut:401},isJidGroup:()=>false};\nglobalThis.testBaileys=resolveBaileys({...api,makeWASocket:()=>{throw new Error('network forbidden')}});\n`)
    fs.writeFileSync(simulation, `const {state}=await globalThis.testBaileys.useMultiFileAuthState(process.env.TEST_AUTH);if(!state.creds?.synthetic)throw new Error('existing synthetic session not loaded');if(globalThis.qrRequests!==0)throw new Error('QR branch requested');console.log('synthetic session reused; QR requests: 0');\n`)
    const sim = spawnSync(process.execPath, ['--import', loader, simulation], { env: { ...f.env, TEST_AUTH: f.auth }, encoding: 'utf8' })
    assert.equal(sim.status, 0, `${sim.stdout}\n${sim.stderr}`)
    assert.match(sim.stdout, /QR requests: 0/)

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
