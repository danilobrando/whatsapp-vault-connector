import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ROOT, createUpdateFixture, runUpdate, cleanupFixture,
} from './lib/update-harness.mjs'

test('MCP is an optional dependency and the daemon does not load the optional SDK', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/package-lock.json'), 'utf8'))
  assert.equal(pkg.dependencies['@modelcontextprotocol/sdk'], undefined)
  assert.equal(pkg.optionalDependencies['@modelcontextprotocol/sdk'], '^1.32.2')
  assert.equal(lock.packages[''].dependencies['@modelcontextprotocol/sdk'], undefined)
  assert.equal(lock.packages[''].optionalDependencies['@modelcontextprotocol/sdk'], '^1.32.2')
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts/mcp-server.mjs'), 'utf8'), /@modelcontextprotocol\/sdk/)
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'scripts/daemon.mjs'), 'utf8'), /@modelcontextprotocol\/sdk/)
  const installer = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8')
  assert.match(installer, /Install MCP support\? \[y\/N\]/)
  assert.match(installer, /MCP_ENABLED=false/)
  assert.match(installer, /if \[ "\$MCP_ENABLED" = true \]; then[\s\S]*npm ci --omit=dev\)[\s\S]*else[\s\S]*npm ci --omit=dev --omit=optional\)/)
  const updater = fs.readFileSync(path.join(ROOT, 'update.sh'), 'utf8')
  assert.match(updater, /if \[ "\$MCP_ENABLED" = true \]; then[\s\S]*npm ci --omit=dev\)[\s\S]*else[\s\S]*npm ci --omit=dev --omit=optional\)/)
})

test('an update keeps both saved choices and only creates MCP files for opted-in installs', () => {
  for (const choice of ['false', 'true']) {
    const f = createUpdateFixture({ mcp: choice })
    try {
      const result = runUpdate(f, ['--source', f.source])
      assert.equal(result.status, 0, `${choice}: ${result.stdout}\n${result.stderr}`)
      assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.mcp-enabled'), 'utf8'), `${choice}\n`)
      const loggedNpm = fs.readFileSync(f.log, 'utf8').split(/\r?\n/).find((line) => line.startsWith('npm '))
      assert.ok(loggedNpm)
      if (choice === 'false') {
        assert.match(loggedNpm, /^npm ci --omit=dev --omit=optional$/)
        assert.equal(fs.existsSync(path.join(f.home, '.claude/whatsapp-mcp.sh')), false)
        assert.equal(fs.existsSync(path.join(f.home, '.mcp.json')), false)
      } else {
        assert.match(loggedNpm, /^npm ci --omit=dev$/)
        assert.ok(fs.existsSync(path.join(f.home, '.claude/whatsapp-mcp.sh')))
        const registration = JSON.parse(fs.readFileSync(path.join(f.home, '.mcp.json'), 'utf8'))
        assert.equal(registration.mcpServers.whatsapp.args[0], path.join(f.home, '.claude/whatsapp-mcp.sh'))
      }
      assert.equal(fs.existsSync(path.join(f.scriptsDir, 'send.mjs')), true)
      assert.equal(fs.existsSync(path.join(f.scriptsDir, 'send-document.mjs')), true)
    } finally {
      cleanupFixture(f)
    }
  }
})

test('a pre-3.1.0 install with its old launcher keeps its former MCP choice once', () => {
  const f = createUpdateFixture()
  try {
    fs.rmSync(path.join(f.scriptsDir, '.mcp-enabled'))
    fs.mkdirSync(path.join(f.home, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(f.home, '.claude/whatsapp-mcp.sh'), '# legacy MCP launcher\n')
    const result = runUpdate(f, ['--source', f.source])
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    assert.equal(fs.readFileSync(path.join(f.scriptsDir, '.mcp-enabled'), 'utf8'), 'true\n')
    assert.ok(fs.readFileSync(f.log, 'utf8').includes('npm ci --omit=dev\n'))
    assert.match(fs.readFileSync(path.join(f.home, '.claude/whatsapp-mcp.sh'), 'utf8'), /mcp-server\.mjs/)
  } finally {
    cleanupFixture(f)
  }
})
