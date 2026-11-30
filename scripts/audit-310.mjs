#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCK = path.join(ROOT, 'scripts', 'package-lock.json')
const OUTPUT = path.join(ROOT, 'release-notes', 'audit-3.1.0.json')
const GHSA = 'GHSA-qvv5-jq5g-4cgg'
const COMMAND = 'npm audit --omit=dev --package-lock-only --json'
const GHSA_URL = 'https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-qvv5-jq5g-4cgg'

function validate(record) {
  const problems = []
  if (record.advisory !== GHSA) problems.push(`missing ${GHSA}`)
  if (!['afecta', 'no afecta', 'sin determinar'].includes(record.decision)) problems.push('invalid decision')
  if (!Number.isInteger(record.audit?.exitCode)) problems.push('missing npm audit exit code')
  if (record.audit?.command !== COMMAND) problems.push('audit command mismatch')
  if (typeof record.audit?.stdout !== 'string' || typeof record.audit?.stderr !== 'string') problems.push('missing raw npm output')
  if (!record.affectedRange || !record.consultedSource?.url || !record.mitigation) problems.push('incomplete advisory evidence')
  const output = `${record.audit?.stdout || ''}\n${record.audit?.stderr || ''}`
  if (record.decision === 'no afecta' && output.includes('@whiskeysockets/baileys@6.7.24')) {
    problems.push('cannot mark no afecta when npm output lists the pinned Baileys package')
  }
  if (record.audit?.exitCode !== 0 && /sin hallazgos|no vulnerabilities found/i.test(record.conclusion || '')) {
    problems.push('cannot report no findings after npm audit exited non-zero')
  }
  if (record.decision === 'afecta' && !output.includes(GHSA)) problems.push('afecta requires GHSA evidence in npm output')
  return problems
}

function main() {
  const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'))
  const version = lock.packages?.['node_modules/@whiskeysockets/baileys']?.version
  const pin = lock.packages?.['']?.dependencies?.['@whiskeysockets/baileys']
  const npm = spawnSync('npm', ['audit', '--omit=dev', '--package-lock-only', '--json'], {
    cwd: path.join(ROOT, 'scripts'), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  })
  const stdout = npm.stdout ?? ''
  const stderr = npm.stderr ?? ''
  const exitCode = npm.status ?? 1
  const raw = `${stdout}${stderr ? `${stdout ? '\n' : ''}--- stderr ---\n${stderr}` : ''}`
  const containsGhsa = raw.includes(GHSA)
  let decision = 'sin determinar'
  let conclusion = 'npm audit no pudo confirmar el estado del advisory; se conserva como riesgo abierto.'
  if (containsGhsa) {
    decision = 'afecta'
    conclusion = 'npm audit incluye el GHSA en su salida; se conserva como hallazgo sin mitigación verificada.'
  } else if (exitCode === 0 && version === '6.7.24' && pin === '6.7.24') {
    decision = 'no afecta'
    conclusion = 'npm audit completó sin reportar este GHSA y el lock fija Baileys 6.7.24; la evidencia y el rango del advisory quedan registrados para revisión.'
  }

  const record = {
    schema: 1,
    version: '3.1.0',
    recordedAt: new Date().toISOString(),
    advisory: GHSA,
    cve: 'CVE-2026-48063',
    package: { name: '@whiskeysockets/baileys', manifestPin: pin, lockVersion: version },
    affectedRange: '<6.7.22 (v6); patched release stated by the upstream advisory: 6.7.22',
    consultedSource: {
      url: GHSA_URL,
      consultedAt: new Date().toISOString(),
      evidence: 'Upstream GitHub advisory lists affected versions below 6.7.22 and patched version 6.7.22.',
    },
    audit: { command: COMMAND, exitCode, stdout, stderr, rawOutput: raw },
    decision,
    conclusion,
    mitigation: {
      status: decision === 'no afecta' ? 'evidence-recorded; do not treat as a general resolution claim' : 'riesgo abierto',
      evidence: `Pinned version ${version ?? 'missing'}; npm audit exit ${exitCode}. No mitigation beyond recorded upstream release evidence was applied.`,
    },
  }
  const problems = validate(record)
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true })
  fs.writeFileSync(OUTPUT, `${JSON.stringify(record, null, 2)}\n`)
  process.stdout.write(`audit dossier: ${OUTPUT}\ndecision: ${decision}\nnpm audit exit: ${exitCode}\n`)
  if (problems.length) {
    process.stderr.write(`${problems.map((problem) => `audit dossier: ${problem}`).join('\n')}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main()

export { validate as validateAuditDossier }
