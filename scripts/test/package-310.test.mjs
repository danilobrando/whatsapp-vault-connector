import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { listZip, readZip } from '../lib/zip.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const OUT = process.env.OUT
assert.ok(OUT, 'OUT is required for package inventory and reproducibility checks')
const MAC = 'whatsapp-vault-connector-v3.1.0-mac.zip'
const WIN = 'whatsapp-vault-connector-v3.1.0-win-x64.zip'
const exec = (command, args, options = {}) => spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', ...options })
const digest = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function verifySidecar(archivePath) {
  const bytes = fs.readFileSync(archivePath)
  const sidecarPath = `${archivePath}.sha256`
  const expected = fs.readFileSync(sidecarPath, 'utf8')
  assert.equal(expected, `${digest(bytes)}  ${path.basename(archivePath)}\n`)
}

test('both real ZIPs match the positive inventories, hashes, privacy and repeat-build bytes', () => {
  const macPath = path.join(OUT, MAC)
  const winPath = path.join(OUT, WIN)
  assert.ok(fs.existsSync(macPath), `missing ${macPath}`)
  const macBuf = fs.readFileSync(macPath)
  const mac = listZip(macBuf)
  const expectedMac = [
    'install.sh', 'update.sh', 'LICENSE', 'THIRD-PARTY-LICENSES.md', 'README.md',
    'scripts/daemon.mjs', 'scripts/sync.mjs', 'scripts/lib/baileys-compat.mjs', 'scripts/lib/auth-version-backup.mjs', 'scripts/lib/media-store.mjs', 'scripts/lib/human-send.mjs',
    'scripts/send.mjs', 'scripts/send-document.mjs',
    'scripts/mcp/mcp-server.mjs', 'scripts/mcp/package.json', 'scripts/mcp/package-lock.json',
    'scripts/download_wa_photo.mjs', 'scripts/atomic-auth-state.mjs',
    'scripts/wa-fix.py', 'scripts/wa-watchdog.sh', 'scripts/run-daemon.sh',
    'scripts/package.json', 'scripts/package-lock.json',
    ...fs.readdirSync(path.join(ROOT, 'templates')).filter((name) => fs.statSync(path.join(ROOT, 'templates', name)).isFile()).map((name) => `templates/${name}`),
  ].sort()
  assert.deepEqual(mac, expectedMac)
  assert.ok(mac.every((name) => !name.includes('node_modules') && !name.includes('/test/')))
  assert.ok(!mac.some((name) => name.endsWith('.mcp-enabled') || name.endsWith('.connector-source')))

  const macText = readZip(macBuf).map((entry) => entry.data.toString('utf8')).join('\n')
  assert.doesNotMatch(macText, /\/Users\/[^\s"']+/)
  assert.doesNotMatch(macText, /\b\d{7,15}@[a-z.]+\b/i)
  assert.doesNotMatch(macText, /(?:\+\d[\d .()-]{6,}\d|\b\d{10,15}\b|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b)/)
  verifySidecar(macPath)

  const mutantDir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-0963-sidecar-mutant-'))
  const mutantPath = path.join(mutantDir, MAC)
  const mutantBytes = Buffer.from(macBuf)
  mutantBytes[Math.floor(mutantBytes.length / 2)] ^= 1
  fs.writeFileSync(mutantPath, mutantBytes)
  fs.writeFileSync(`${mutantPath}.sha256`, `${digest(macBuf)}  ${path.basename(mutantPath)}\n`)
  try {
    assert.throws(() => verifySidecar(mutantPath))
  } finally {
    fs.rmSync(mutantDir, { recursive: true, force: true })
  }

  assert.ok(fs.existsSync(winPath), `missing ${winPath}`)
  const winBuf = fs.readFileSync(winPath)
  const winText = readZip(winBuf).filter((entry) => !entry.name.startsWith('node_modules/')).map((entry) => entry.data.toString('utf8')).join('\n')
  assert.doesNotMatch(winText, /\/Users\/[^\s"']+/)
  assert.doesNotMatch(winText, /\b\d{7,15}@[a-z.]+\b/i)
  assert.doesNotMatch(winText, /(?:\+\d[\d .()-]{6,}\d|\b\d{10,15}\b|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b)/)
  verifySidecar(winPath)

  const ownedWin = listZip(winBuf).filter((name) => !name.startsWith('node_modules/'))
  assert.ok(ownedWin.includes('win/cli.mjs'))
  assert.ok(ownedWin.includes('atomic-auth-state.mjs'))
  assert.ok(ownedWin.every((name) => !/(^|\/)(test|tests|fixtures|dobles)(\/|$)/i.test(name)))

  const repeatDir = path.join(OUT, 'repeat-build')
  fs.mkdirSync(repeatDir, { recursive: true })
  for (const [builder, filename] of [['build-mac.mjs', MAC], ['build-win-readonly.mjs', WIN]]) {
    const result = exec(process.execPath, [path.join(ROOT, 'scripts', builder), '--out', repeatDir])
    assert.equal(result.status, 0, `${builder}: ${result.stderr}`)
    assert.deepEqual(fs.readFileSync(path.join(repeatDir, filename)), fs.readFileSync(path.join(OUT, filename)), `${filename} bytes`)
    assert.deepEqual(fs.readFileSync(`${path.join(repeatDir, filename)}.sha256`), fs.readFileSync(`${path.join(OUT, filename)}.sha256`))
  }
})

test('preflight rejects runtime state before either packager can emit an artifact', () => {
  const mutant = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's3-0963-runtime-mutant-')))
  const mutantScripts = path.join(mutant, 'scripts')
  fs.mkdirSync(mutantScripts)
  for (const name of ['build-mac.mjs', 'build-win-readonly.mjs', 'check-readonly.mjs', 'lib']) {
    fs.cpSync(path.join(ROOT, 'scripts', name), path.join(mutantScripts, name), { recursive: true })
  }
  const state = path.join(mutantScripts, 'baileys_auth')
  const messageStore = path.join(mutantScripts, '.message_store.json')
  const output = path.join(mutant, 'output')
  fs.mkdirSync(state, { recursive: true })
  fs.writeFileSync(path.join(state, 'creds.json'), '{"synthetic":true}\n')
  fs.writeFileSync(messageStore, '{"synthetic":true}\n')
  try {
    for (const builder of ['build-mac.mjs', 'build-win-readonly.mjs']) {
      const result = exec(process.execPath, [path.join(mutantScripts, builder), '--out', output])
      assert.notEqual(result.status, 0, `${builder} accepted synthetic auth state`)
      assert.match(result.stderr, /runtime state/i)
    }
  } finally {
    fs.rmSync(mutant, { recursive: true, force: true })
  }
})

test('artifact names are ignored and no ZIP/hash was written into the repository', () => {
  for (const name of [MAC, WIN]) {
    const ignored = exec('git', ['check-ignore', '--no-index', '-q', name])
    assert.equal(ignored.status, 0, `${name} missing from .gitignore`)
  }
  const status = exec('git', ['status', '--porcelain'])
  assert.equal(status.status, 0)
  assert.doesNotMatch(status.stdout, /\.(?:zip|tar\.gz|sha256)(?:\s|$)/)
})
