import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveBaileys } from '../lib/baileys-compat.mjs'
import { validateAuditDossier } from '../audit-310.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const helpers = {
  useMultiFileAuthState: () => 'auth',
  fetchLatestBaileysVersion: () => 'version',
  DisconnectReason: { loggedOut: 401 },
  isJidGroup: () => true,
}

test('resolves 6.7 default factory and named helpers', () => {
  const factory = () => 'socket'
  const resolved = resolveBaileys({ ...helpers, default: factory })
  assert.equal(resolved.makeWASocket, factory)
  for (const name of ['useMultiFileAuthState', 'fetchLatestBaileysVersion', 'DisconnectReason', 'isJidGroup']) {
    assert.equal(resolved[name], helpers[name])
  }
})

test('resolves 6.17 named factory and nested namespace exports', () => {
  const factory = () => 'socket'
  const resolved = resolveBaileys({ makeWASocket: factory, default: { default: { default: () => 'namespace', ...helpers } } })
  assert.equal(resolved.makeWASocket, factory)
  for (const name of ['useMultiFileAuthState', 'fetchLatestBaileysVersion', 'DisconnectReason', 'isJidGroup']) {
    assert.equal(resolved[name], helpers[name])
  }
})

test('sync and daemon both use the shared resolver; sync has no default factory import', () => {
  const sync = fs.readFileSync(path.join(ROOT, 'scripts/sync.mjs'), 'utf8')
  const daemon = fs.readFileSync(path.join(ROOT, 'scripts/daemon.mjs'), 'utf8')
  assert.match(sync, /import \* as baileys from '@whiskeysockets\/baileys'/)
  assert.match(sync, /import \{ resolveBaileys \} from '\.\/lib\/baileys-compat\.mjs'/)
  assert.doesNotMatch(sync, /import\s+makeWASocket\s*,/)
  assert.match(daemon, /import \{ resolveBaileys \} from '\.\/lib\/baileys-compat\.mjs'/)
})

test('manifest and lock retain the exact Baileys pin', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/package-lock.json'), 'utf8'))
  assert.equal(pkg.dependencies['@whiskeysockets/baileys'], '6.7.24')
  assert.equal(lock.packages[''].dependencies['@whiskeysockets/baileys'], '6.7.24')
  assert.equal(lock.packages['node_modules/@whiskeysockets/baileys'].version, '6.7.24')
})

test('audit dossier validation catches omitted GHSA, false no-afecta, and false-clean claims', () => {
  const dossier = JSON.parse(fs.readFileSync(path.join(ROOT, 'release-notes/audit-3.1.0.json'), 'utf8'))
  assert.deepEqual(validateAuditDossier(dossier), [])
  assert.deepEqual(validateAuditDossier({ ...dossier, advisory: 'omitted' }).some((p) => p.includes('missing GHSA')), true)
  const falseNoAfecta = {
    ...dossier,
    decision: 'no afecta',
    audit: {
      ...dossier.audit,
      stdout: JSON.stringify({
        vulnerabilities: { '@whiskeysockets/baileys': {} },
        metadata: { vulnerabilities: { total: 1 } },
      }),
      jsonValid: true,
      treeVulnerabilityCount: 1,
    },
  }
  assert.ok(validateAuditDossier(falseNoAfecta).some((p) => p.includes('decision does not match valid npm JSON evidence')))
  const falseClean = {
    ...dossier,
    audit: { ...dossier.audit, exitCode: 1 },
    conclusion: 'sin hallazgos',
  }
  assert.ok(validateAuditDossier(falseClean).some((p) => p.includes('non-zero')))
})
