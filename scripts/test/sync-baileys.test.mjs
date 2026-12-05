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
  isJidStatusBroadcast: () => false,
  downloadMediaMessage: () => 'media',
}

test('resolves 6.7 default factory and named helpers', () => {
  const factory = () => 'socket'
  const resolved = resolveBaileys({ ...helpers, makeWASocket: factory, default: factory })
  assert.equal(resolved.makeWASocket, factory)
  for (const name of ['useMultiFileAuthState', 'fetchLatestBaileysVersion', 'DisconnectReason', 'isJidGroup', 'isJidStatusBroadcast', 'downloadMediaMessage']) {
    assert.equal(resolved[name], helpers[name])
  }
})

test('resolves 6.17 named factory and nested namespace exports', () => {
  const factory = () => 'socket'
  const resolved = resolveBaileys({ makeWASocket: factory, default: { default: { default: () => 'namespace', ...helpers } } })
  assert.equal(resolved.makeWASocket, factory)
  for (const name of ['useMultiFileAuthState', 'fetchLatestBaileysVersion', 'DisconnectReason', 'isJidGroup', 'isJidStatusBroadcast', 'downloadMediaMessage']) {
    assert.equal(resolved[name], helpers[name])
  }
})

test('rejects a Baileys shape without the status-broadcast helper the daemon calls', () => {
  const { isJidStatusBroadcast, ...missing } = helpers
  assert.throws(() => resolveBaileys({ ...missing, default: () => 'socket' }), /isJidStatusBroadcast export not found/)
})

const installedBaileysManifest = path.join(ROOT, 'scripts/node_modules/@whiskeysockets/baileys/package.json')
test('resolves the installed Baileys package when node_modules is present', { skip: !fs.existsSync(installedBaileysManifest) }, async () => {
  const real = await import('@whiskeysockets/baileys')
  const resolved = resolveBaileys(real)
  for (const name of ['makeWASocket', 'useMultiFileAuthState', 'fetchLatestBaileysVersion', 'DisconnectReason', 'isJidGroup', 'isJidStatusBroadcast', 'downloadMediaMessage']) {
    assert.ok(resolved[name], `${name} from installed Baileys`)
  }
})

test('sync and daemon both use the shared resolver; sync has no default factory import', () => {
  const sync = fs.readFileSync(path.join(ROOT, 'scripts/sync.mjs'), 'utf8')
  const daemon = fs.readFileSync(path.join(ROOT, 'scripts/daemon.mjs'), 'utf8')
  assert.match(sync, /await import\('@whiskeysockets\/baileys'\)/)
  assert.match(sync, /await import\('\.\/lib\/baileys-compat\.mjs'\)/)
  assert.doesNotMatch(sync, /import\s+makeWASocket\s*,/)
  assert.match(daemon, /await import\('@whiskeysockets\/baileys'\)/)
  assert.match(daemon, /await import\('\.\/lib\/baileys-compat\.mjs'\)/)
  const sendCli = fs.readFileSync(path.join(ROOT, 'scripts/send.mjs'), 'utf8')
  assert.match(sendCli, /await import\('\.\/lib\/baileys-compat\.mjs'\)/, 'send.mjs')
  assert.doesNotMatch(sendCli, /import makeWASocket\s*,/, 'send.mjs')
  const documentCli = fs.readFileSync(path.join(ROOT, 'scripts/send-document.mjs'), 'utf8')
  assert.match(documentCli, /Usa la conversación de System 3/)
  assert.doesNotMatch(documentCli, /sendToDaemon|net\.createConnection|@whiskeysockets\/baileys|baileys-compat|makeWASocket|useMultiFileAuthState/)
  const photoCli = fs.readFileSync(path.join(ROOT, 'scripts/download_wa_photo.mjs'), 'utf8')
  assert.match(photoCli, /Usa las herramientas MCP whatsapp_list_attachments y whatsapp_get_attachment/)
  assert.doesNotMatch(photoCli, /@whiskeysockets\/baileys|baileys-compat|makeWASocket|useMultiFileAuthState|baileys_auth|net\.createConnection/)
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
  assert.equal(dossier.consultedSource.consultedAt, 'consulta manual 29-nov-2026')
  assert.ok(validateAuditDossier({ ...dossier, consultedSource: { ...dossier.consultedSource, consultedAt: new Date().toISOString() } }).includes('advisory consultation date must be the recorded manual consultation'))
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
