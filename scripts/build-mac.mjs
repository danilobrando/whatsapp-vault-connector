#!/usr/bin/env node
/** Build the deterministic macOS distribution ZIP from a positive file list. */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { writeZip } from './lib/zip.mjs'
import { assertNoRuntimeState } from './lib/build-safety.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPTS = path.join(ROOT, 'scripts')
const SCRIPT_FILES = [
  'daemon.mjs', 'sync.mjs', 'lib/baileys-compat.mjs', 'lib/auth-version-backup.mjs', 'lib/media-store.mjs', 'lib/human-send.mjs', 'send.mjs', 'send-document.mjs',
  'mcp/mcp-server.mjs', 'mcp/package.json', 'mcp/package-lock.json',
  'download_wa_photo.mjs', 'atomic-auth-state.mjs', 'wa-fix.py',
  'wa-watchdog.sh', 'run-daemon.sh', 'package.json', 'package-lock.json',
]
const ROOT_FILES = ['install.sh', 'update.sh', 'LICENSE', 'THIRD-PARTY-LICENSES.md', 'README.md']

function outDir() {
  const index = process.argv.indexOf('--out')
  if (index >= 0 && process.argv[index + 1]) return path.resolve(process.argv[index + 1])
  return path.join(ROOT, 'out')
}

function addFile(entries, name, full) {
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error(`Required package file missing: ${full}`)
  entries.push({ name, data: fs.readFileSync(full) })
}

function main() {
  assertNoRuntimeState(SCRIPTS)
  const pkg = JSON.parse(fs.readFileSync(path.join(SCRIPTS, 'package.json'), 'utf8'))
  const entries = []
  for (const name of ROOT_FILES) addFile(entries, name, path.join(ROOT, name))
  for (const name of SCRIPT_FILES) addFile(entries, `scripts/${name}`, path.join(SCRIPTS, name))
  for (const name of fs.readdirSync(path.join(ROOT, 'templates')).sort()) {
    const full = path.join(ROOT, 'templates', name)
    if (fs.statSync(full).isFile()) addFile(entries, `templates/${name}`, full)
  }

  const zip = writeZip(entries)
  const name = `whatsapp-vault-connector-v${pkg.version}-mac.zip`
  const file = path.join(outDir(), name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, zip)
  const digest = crypto.createHash('sha256').update(zip).digest('hex')
  fs.writeFileSync(`${file}.sha256`, `${digest}  ${name}\n`)
  process.stdout.write(`built ${name}\n  files: ${entries.length}\n  bytes: ${zip.length}\n  sha256: ${digest}\n  out: ${file}\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main()
