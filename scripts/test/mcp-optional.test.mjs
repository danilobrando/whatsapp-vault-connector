import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { ROOT, createUpdateFixture, runUpdate, cleanupFixture } from './lib/update-harness.mjs'

test('MCP has its own install package and the default dependency tree keeps platform optionals', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/package-lock.json'), 'utf8'))
  const mcpPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/mcp/package.json'), 'utf8'))
  const mcpLock = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/mcp/package-lock.json'), 'utf8'))
  assert.equal(pkg.dependencies['@modelcontextprotocol/sdk'], undefined)
  assert.equal(pkg.optionalDependencies?.['@modelcontextprotocol/sdk'], undefined)
  assert.equal(lock.packages[''].dependencies['@modelcontextprotocol/sdk'], undefined)
  assert.equal(lock.packages[''].optionalDependencies?.['@modelcontextprotocol/sdk'], undefined)
  assert.equal(mcpPkg.dependencies['@modelcontextprotocol/sdk'], '^1.32.2')
  assert.equal(mcpLock.packages[''].dependencies['@modelcontextprotocol/sdk'], '^1.32.2')
  const server = fs.readFileSync(path.join(ROOT, 'scripts/mcp/mcp-server.mjs'), 'utf8')
  assert.match(server, /@modelcontextprotocol\/sdk/)
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'scripts/daemon.mjs'), 'utf8'), /@modelcontextprotocol\/sdk/)
  const installer = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8')
  assert.match(installer, /WA_MCP/)
  assert.match(installer, /npm ci --omit=dev\)/)
  assert.match(installer, /cd "\$SCRIPTS_DIR\/mcp" && npm ci --omit=dev/)
  assert.doesNotMatch(installer, /--omit=optional/)
  const updater = fs.readFileSync(path.join(ROOT, 'update.sh'), 'utf8')
  assert.match(updater, /npm ci --omit=dev/)
  assert.match(updater, /stage-mcp.*npm ci/s)
  assert.doesNotMatch(updater, /--omit=optional/)
})

test('an update keeps both saved choices and does not rewrite other MCP registrations', () => {
  for (const choice of ['false', 'true']) {
    const f = createUpdateFixture({ mcp: choice })
    try {
      let oldRegistry = null
      let oldVaultRegistry = null
      if (choice === 'true') {
        oldRegistry = '{\n  // intentionally malformed legacy configuration\n  "mcpServers": { "whatsapp": { "args": ["/original/launcher"] }, },\n}\n'
        oldVaultRegistry = '{ /* vault-local config with comments */ "mcpServers": {}, }\n'
        fs.writeFileSync(path.join(f.home, '.mcp.json'), oldRegistry)
        fs.writeFileSync(path.join(f.home, 'vault/.mcp.json'), oldVaultRegistry)
      }
      const result = runUpdate(f, ['--source', f.source])
      assert.equal(result.status, 0, `${choice}: ${result.stdout}\n${result.stderr}`)
      assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.mcp-enabled'), 'utf8'), `${choice}\n`)
      const loggedNpm = fs.readFileSync(f.log, 'utf8').split(/\r?\n/).filter((line) => line.startsWith('npm ci '))
      assert.ok(loggedNpm.includes('npm ci --omit=dev'))
      if (choice === 'false') {
        assert.equal(loggedNpm.length, 1)
        assert.equal(fs.existsSync(path.join(f.home, '.claude/whatsapp-mcp.sh')), false)
        assert.equal(fs.existsSync(path.join(f.home, '.mcp.json')), false)
        assert.equal(fs.existsSync(path.join(f.scriptsDir, 'mcp/node_modules')), false)
      } else {
        assert.equal(loggedNpm.length, 2)
        assert.equal(loggedNpm[1], 'npm ci --omit=dev')
        assert.ok(fs.existsSync(path.join(f.home, '.claude/whatsapp-mcp.sh')))
        assert.ok(fs.existsSync(path.join(f.scriptsDir, 'mcp/mcp-server.mjs')))
        assert.deepEqual(fs.readFileSync(path.join(f.home, '.mcp.json'), 'utf8'), oldRegistry)
        assert.deepEqual(fs.readFileSync(path.join(f.home, 'vault/.mcp.json'), 'utf8'), oldVaultRegistry)
        assert.ok(fs.existsSync(path.join(f.scriptsDir, 'mcp/node_modules/@modelcontextprotocol/sdk/package.json')))
      }
      assert.equal(fs.existsSync(path.join(f.scriptsDir, 'send.mjs')), true)
      assert.equal(fs.existsSync(path.join(f.scriptsDir, 'send-document.mjs')), true)
    } finally {
      cleanupFixture(f)
    }
  }
})

test('a pre-3.1.0 install with its old launcher keeps the former MCP choice', () => {
  const f = createUpdateFixture()
  try {
    fs.rmSync(path.join(f.scriptsDir, '.mcp-enabled'))
    fs.mkdirSync(path.join(f.home, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(f.home, '.claude/whatsapp-mcp.sh'), `# legacy MCP launcher (2.x form)\ncd "${f.scriptsDir}" && exec node mcp-server.mjs\n`)
    const result = runUpdate(f, ['--source', f.source])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.mcp-enabled'), 'utf8'), 'true\n')
    assert.match(fs.readFileSync(f.log, 'utf8'), /npm ci --omit=dev/)
    assert.match(fs.readFileSync(path.join(f.home, '.claude/whatsapp-mcp.sh'), 'utf8'), /mcp\/mcp-server\.mjs/)
  } finally {
    cleanupFixture(f)
  }
})

function installFixture(waMcp, { failNpm = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 's3-0963-install-'))
  const home = path.join(temp, 'home')
  const bin = path.join(temp, 'bin')
  const log = path.join(temp, 'stub.log')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(log, '')
  fs.writeFileSync(path.join(bin, 'launchctl'), '#!/bin/sh\nprintf "launchctl %s\\n" "$*" >> "$STUB_LOG"\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nprintf "npm %s\\n" "$*" >> "$STUB_LOG"\nif [ "${1:-}" = --version ]; then echo 10.9.7; exit 0; fi\nif [ "${1:-}" = ci ] && [ "${STUB_NPM_FAIL:-0}" = 1 ]; then exit 1; fi\nif [ "${1:-}" = ci ]; then mkdir -p node_modules; fi\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nprintf "node %s\\n" "$*" >> "$STUB_LOG"\nif [ "${1:-}" = --version ]; then echo v22.22.2; fi\nexit 0\n', { mode: 0o755 })
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    STUB_LOG: log,
    STUB_NPM_FAIL: failNpm ? '1' : '0',
  }
  if (waMcp !== undefined) env.WA_MCP = waMcp
  else delete env.WA_MCP
  const answers = '\n\n\n\n\n\n\nY\n\n\n'
  const result = spawnSync('/bin/bash', [path.join(ROOT, 'install.sh')], {
    cwd: ROOT, env, input: answers, encoding: 'utf8', timeout: 20000,
  })
  return { temp, home, log, result }
}

test('install.sh runs in isolated homes for WA_MCP true/false and a piped Continue=Y', () => {
  for (const choice of ['false', 'true']) {
    const f = installFixture(choice)
    try {
      assert.equal(f.result.status, 0, `${choice}: ${f.result.stdout}\n${f.result.stderr}`)
      const scripts = path.join(f.home, 'second-brain/connectors/whatsapp')
      assert.equal(fs.existsSync(path.join(scripts, '.update-lock')), false, 'install releases its runtime lock on success')
      const ignored = fs.readFileSync(path.join(scripts, '.gitignore'), 'utf8').split(/\r?\n/)
      for (const entry of ['.wa-paused*', '.wa-logged-out', '.wa-logged-out-alerted', '.daemon_heartbeat.tmp-*', '.daemon_heartbeat.logout-*', '.wa-watchdog-reachable', '.update-lock*/', 'logs/']) {
        assert.ok(ignored.includes(entry), `installer should ignore ${entry}`)
      }
      const calls = fs.readFileSync(f.log, 'utf8')
      assert.match(calls, /node sync\.mjs --groups/)
      assert.match(calls, /npm ci --omit=dev/)
      assert.doesNotMatch(calls, /--omit=optional/)
      if (choice === 'true') {
        assert.equal((calls.match(/npm ci --omit=dev/g) || []).length, 2)
        assert.ok(fs.existsSync(path.join(scripts, 'mcp/node_modules')))
        assert.ok(fs.existsSync(path.join(f.home, '.claude/whatsapp-mcp.sh')))
        const registry = JSON.parse(fs.readFileSync(path.join(f.home, '.mcp.json'), 'utf8'))
        assert.equal(registry.mcpServers.whatsapp.args[0], path.join(f.home, '.claude/whatsapp-mcp.sh'))
      } else {
        assert.equal((calls.match(/npm ci --omit=dev/g) || []).length, 1)
        assert.equal(fs.existsSync(path.join(scripts, 'mcp/node_modules')), false)
        assert.equal(fs.existsSync(path.join(f.home, '.claude/whatsapp-mcp.sh')), false)
        assert.equal(fs.existsSync(path.join(f.home, '.mcp.json')), false)
      }
    } finally {
      fs.rmSync(f.temp, { recursive: true, force: true })
    }
  }

  const failed = installFixture('false', { failNpm: true })
  try {
    assert.notEqual(failed.result.status, 0)
    const scripts = path.join(failed.home, 'second-brain/connectors/whatsapp')
    assert.equal(fs.existsSync(path.join(scripts, '.update-lock')), false, 'EXIT trap releases its lock after an install failure')
    assert.match(fs.readFileSync(failed.log, 'utf8'), /launchctl unload .*daemon\.plist/)
  } finally { fs.rmSync(failed.temp, { recursive: true, force: true }) }

  // Seven earlier prompts receive their defaults. The only explicit response
  // is Y for Continue; a non-TTY install defaults MCP to false and consumes Y
  // at the correct prompt.
  const piped = installFixture(undefined)
  try {
    assert.equal(piped.result.status, 0, `${piped.result.stdout}\n${piped.result.stderr}`)
    assert.match(piped.result.stdout, /Step 3\/12: Stopping any existing daemon/)
    assert.equal(fs.existsSync(path.join(piped.home, 'second-brain/connectors/whatsapp/.mcp-enabled')), true)
    assert.equal(fs.readFileSync(path.join(piped.home, 'second-brain/connectors/whatsapp/.mcp-enabled'), 'utf8'), 'false\n')
    assert.match(fs.readFileSync(piped.log, 'utf8'), /node sync\.mjs --groups/)
  } finally {
    fs.rmSync(piped.temp, { recursive: true, force: true })
  }
})
