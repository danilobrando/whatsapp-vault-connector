import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  ROOT, createUpdateFixture, assertIsolatedDoubles, cleanupFixture,
} from './lib/update-harness.mjs'

const legacyScripts = ['v3.0.1:update.sh', 'origin/main:update.sh']

test('v3.0.1 and origin/main updaters upgrade the production daemon without lib/ and retain the MCP path', () => {
  for (const legacyRef of legacyScripts) {
    const f = createUpdateFixture({ mcp: 'true' })
    try {
      const legacy = spawnSync('git', ['show', legacyRef], { cwd: ROOT, encoding: 'utf8' })
      assert.equal(legacy.status, 0, `${legacyRef}: ${legacy.stderr}`)
      fs.writeFileSync(path.join(f.source, 'update.sh'), legacy.stdout, { mode: 0o755 })
      fs.chmodSync(path.join(f.source, 'update.sh'), 0o755)
      fs.rmSync(path.join(f.scriptsDir, 'update.sh'), { force: true })

      assertIsolatedDoubles(f)
      const update = spawnSync('/bin/bash', [path.join(f.source, 'update.sh')], { env: f.env, encoding: 'utf8', timeout: 15000 })
      assert.equal(update.status, 0, `${legacyRef}: ${update.stdout}\n${update.stderr}`)
      assert.equal(fs.existsSync(path.join(f.scriptsDir, 'lib/baileys-compat.mjs')), false)
      assert.match(fs.readFileSync(path.join(f.scriptsDir, 'daemon.mjs'), 'utf8'), /await import\('\.\/lib\/baileys-compat\.mjs'\)/)

      const skill = fs.readFileSync(path.join(f.home, '.claude/skills/whatsapp-recovery/SKILL.md'), 'utf8')
      assert.ok(skill.includes(`bash "${f.scriptsDir}/update.sh"`))
      assert.ok(skill.includes(`bash "${f.source}/update.sh"`))

      // Prove the daemon module itself resolves without lib/. Its import-only
      // mode loads real installed dependencies but never connects to WhatsApp.
      fs.rmSync(path.join(f.scriptsDir, 'node_modules'), { recursive: true, force: true })
      fs.symlinkSync(path.join(ROOT, 'scripts/node_modules'), path.join(f.scriptsDir, 'node_modules'), 'dir')
      const daemonImport = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(`file://${path.join(f.scriptsDir, 'daemon.mjs')}`)})`], {
        cwd: f.scriptsDir,
        env: { ...f.env, WA_DAEMON_IMPORT_ONLY: '1', WA_INBOX_PATH: path.join(f.temp, 'inbox'), VAULT_ROOT: path.join(f.temp, 'vault') },
        encoding: 'utf8', timeout: 10000,
      })
      assert.equal(daemonImport.status, 0, `${legacyRef}: ${daemonImport.stdout}\n${daemonImport.stderr}`)

      // Old update scripts regenerate the MCP launcher but do not know the new
      // package layout. The generated launcher migrates it from the checkout.
      assert.equal(fs.existsSync(path.join(f.scriptsDir, 'mcp/mcp-server.mjs')), false)
      fs.writeFileSync(path.join(f.stubBin, 'node'), '#!/bin/sh\nprintf "node %s\\n" "$*" >> "$STUB_LOG"\nexit 0\n', { mode: 0o755 })
      const launcher = spawnSync('/bin/bash', [path.join(f.home, '.claude/whatsapp-mcp.sh')], { env: f.env, encoding: 'utf8', timeout: 10000 })
      assert.equal(launcher.status, 0, `${legacyRef}: ${launcher.stdout}\n${launcher.stderr}`)
      assert.ok(fs.existsSync(path.join(f.scriptsDir, 'mcp/mcp-server.mjs')))
      assert.ok(fs.existsSync(path.join(f.scriptsDir, 'mcp/package-lock.json')))
      assert.match(fs.readFileSync(f.log, 'utf8'), /npm ci --omit=dev/)

      // Replace the install stub's synthetic tree with the real isolated MCP
      // package and confirm the migrated entry point resolves and starts.
      fs.rmSync(path.join(f.scriptsDir, 'mcp/node_modules'), { recursive: true, force: true })
      fs.symlinkSync(path.join(ROOT, 'scripts/mcp/node_modules'), path.join(f.scriptsDir, 'mcp/node_modules'), 'dir')
      const mcpServer = spawnSync(process.execPath, ['mcp/mcp-server.mjs'], {
        cwd: f.scriptsDir,
        env: { ...f.env, WA_SOCKET_PATH: path.join(f.temp, 'missing-daemon.sock'), WA_INBOX_PATH: path.join(f.temp, 'inbox') },
        input: '', encoding: 'utf8', timeout: 5000,
      })
      assert.equal(mcpServer.status, 0, `${legacyRef}: ${mcpServer.stdout}\n${mcpServer.stderr}`)
    } finally {
      cleanupFixture(f)
    }
  }
})
