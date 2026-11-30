#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCK = path.join(ROOT, 'scripts', 'package-lock.json')
const OUTPUT = path.join(ROOT, 'release-notes', 'audit-3.1.0.json')
const GHSA = 'GHSA-qvv5-jq5g-4cgg'
const BAILEYS = '@whiskeysockets/baileys'
const COMMAND = 'npm audit --omit=dev --package-lock-only --json'
const GHSA_URL = 'https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-qvv5-jq5g-4cgg'
const CONSULTED_AT = 'consulta manual 29-nov-2026'

function classifyAudit(audit) {
  const stdout = typeof audit === 'string' ? audit : audit?.stdout ?? ''
  const exitCode = typeof audit === 'string' ? null : audit?.exitCode ?? null
  const unknown = { valid: false, decision: 'sin determinar', treeVulnerabilityCount: null, exitCode }
  try {
    const report = JSON.parse(stdout)
    if (!report || typeof report !== 'object' || Array.isArray(report)
      || !report.vulnerabilities || typeof report.vulnerabilities !== 'object' || Array.isArray(report.vulnerabilities)) {
      return unknown
    }
    const total = report.metadata?.vulnerabilities?.total
    if (!Number.isInteger(total) || total < 0) {
      return unknown
    }

    const mentionsBaileys = Object.hasOwn(report.vulnerabilities, BAILEYS)
    const mentionsGhsa = JSON.stringify(report).includes(GHSA)
    return {
      valid: true,
      decision: mentionsBaileys || mentionsGhsa ? 'afecta' : 'no afecta',
      treeVulnerabilityCount: total,
      exitCode,
    }
  } catch {
    return unknown
  }
}

function validate(record) {
  const problems = []
  if (record.advisory !== GHSA) problems.push(`missing ${GHSA}`)
  if (!['afecta', 'no afecta', 'sin determinar'].includes(record.decision)) problems.push('invalid decision')
  if (!Number.isInteger(record.audit?.exitCode)) problems.push('missing npm audit exit code')
  if (record.audit?.command !== COMMAND) problems.push('audit command mismatch')
  if (typeof record.audit?.stdout !== 'string' || typeof record.audit?.stderr !== 'string') problems.push('missing raw npm output')
  if (typeof record.audit?.rawOutput !== 'string') problems.push('missing combined npm output')
  const classification = classifyAudit(record.audit ?? {})
  if (record.audit?.jsonValid !== classification.valid) problems.push('npm JSON validity mismatch')
  if (record.audit?.treeVulnerabilityCount !== classification.treeVulnerabilityCount) {
    problems.push('tree vulnerability total mismatch')
  }
  if (!record.affectedRange || !record.consultedSource?.url || !record.mitigation) problems.push('incomplete advisory evidence')
  if (record.consultedSource?.consultedAt !== CONSULTED_AT) problems.push('advisory consultation date must be the recorded manual consultation')
  if (record.decision !== classification.decision) problems.push('decision does not match valid npm JSON evidence')
  if (record.audit?.exitCode !== 0 && /sin hallazgos|no vulnerabilities found/i.test(record.conclusion || '')) {
    problems.push('cannot report no findings after npm audit exited non-zero')
  }
  if (record.audit?.rawOutput !== `${record.audit?.stdout || ''}${record.audit?.stderr ? `${record.audit?.stdout ? '\n' : ''}--- stderr ---\n${record.audit.stderr}` : ''}`) {
    problems.push('combined npm output must preserve stdout and stderr')
  }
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
  const classification = classifyAudit({ stdout, exitCode })
  const decision = classification.decision
  const conclusion = decision === 'sin determinar'
    ? 'npm audit no produjo un informe JSON válido; el estado del advisory queda sin determinar y se conserva como riesgo abierto.'
    : decision === 'afecta'
      ? `El informe JSON válido lista ${BAILEYS} o ${GHSA}; se conserva como hallazgo sin mitigación verificada.`
      : `El informe JSON válido no lista ${BAILEYS} ni ${GHSA}; registra ${classification.treeVulnerabilityCount} avisos en el árbol completo (npm audit exit ${exitCode}).`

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
      consultedAt: CONSULTED_AT,
      evidence: 'Manual consultation on 29-nov-2026: the upstream GitHub advisory lists affected versions below 6.7.22 and patched version 6.7.22.',
    },
    audit: {
      command: COMMAND,
      exitCode,
      stdout,
      stderr,
      rawOutput: raw,
      jsonValid: classification.valid,
      treeVulnerabilityCount: classification.treeVulnerabilityCount,
    },
    decision,
    conclusion,
    mitigation: {
      status: decision === 'no afecta' ? 'evidence-recorded; Baileys advisory absent from valid report' : 'riesgo abierto',
      evidence: `Pinned version ${version ?? 'missing'} (manifest ${pin ?? 'missing'}); npm audit JSON valid=${classification.valid}, tree vulnerability total=${classification.treeVulnerabilityCount ?? 'unknown'}, exit=${exitCode}. Upstream advisory states that 6.7.22 fixes versions below 6.7.22.`,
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

export { classifyAudit, validate as validateAuditDossier }
