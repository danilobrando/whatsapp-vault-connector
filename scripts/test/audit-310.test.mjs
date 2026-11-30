import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyAudit } from '../audit-310.mjs'

test('valid npm JSON with an unrelated advisory and exit 1 leaves Baileys unaffected and records the tree total', () => {
  const stdout = JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      'unrelated-package': {
        name: 'unrelated-package',
        severity: 'moderate',
        via: [{ source: 12345, name: 'unrelated-package', url: 'https://example.invalid/advisory' }],
      },
    },
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 } },
  })

  const result = classifyAudit({ stdout, exitCode: 1 })
  assert.deepEqual(result, {
    valid: true,
    decision: 'no afecta',
    treeVulnerabilityCount: 1,
    exitCode: 1,
  })
})

test('unreadable npm output remains undetermined with no invented tree total', () => {
  const result = classifyAudit({ stdout: '{ not valid JSON', exitCode: 1 })
  assert.deepEqual(result, {
    valid: false,
    decision: 'sin determinar',
    treeVulnerabilityCount: null,
    exitCode: 1,
  })
})

test('Baileys package or GHSA listed by a valid report is an affected result', () => {
  const cases = [
    { vulnerabilities: { '@whiskeysockets/baileys': {} } },
    { vulnerabilities: { 'other-package': { via: [{ url: 'GHSA-qvv5-jq5g-4cgg' }] } } },
  ]
  for (const partial of cases) {
    const report = {
      ...partial,
      metadata: { vulnerabilities: { total: 1 } },
    }
    assert.equal(classifyAudit({ stdout: JSON.stringify(report), exitCode: 1 }).decision, 'afecta')
  }
})
