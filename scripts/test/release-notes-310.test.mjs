import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const OUT = process.env.OUT || ''
const files = {
  es: path.join(ROOT, 'release-notes/v3.1.0.es.md'),
  en: path.join(ROOT, 'release-notes/v3.1.0.en.md'),
  review: path.join(ROOT, 'release-notes/DANNY-REVISION.es.md'),
}
const packages = [
  'whatsapp-vault-connector-v3.1.0-mac.zip',
  'whatsapp-vault-connector-v3.1.0-win-x64.zip',
]
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex')

test('bilingual notes are drafts and match real packages, advisory evidence and review requirements', () => {
  assert.ok(OUT, 'OUT must be the same external directory used by AC-003')
  const es = fs.readFileSync(files.es, 'utf8')
  const en = fs.readFileSync(files.en, 'utf8')
  const review = fs.readFileSync(files.review, 'utf8')
  assert.match(es, /Estado: borrador, sin publicar/)
  assert.match(en, /Status: draft, unpublished/)
  assert.doesNotMatch(es, /Estado: publicado|release publicado/i)
  assert.doesNotMatch(en, /Status: published|release published/i)
  assert.match(es, /GHSA-qvv5-jq5g-4cgg/)
  assert.match(en, /GHSA-qvv5-jq5g-4cgg/)
  assert.match(es, /0 avisos/)
  assert.match(en, /0 tree advisories/)
  assert.match(es, /Baileys `6\.7\.24` queda fuera del rango afectado/)
  assert.match(en, /Baileys `6\.7\.24` is outside the affected range/)
  assert.match(es, /SDK MCP opcional sube de `1\.29\.0` a `1\.32\.2`/)
  assert.match(en, /optional MCP SDK moves from `1\.29\.0` to `1\.32\.2`/)
  assert.match(es, /6\.17\.x[\s\S]*6\.7\.24/)
  assert.match(en, /6\.17\.x[\s\S]*6\.7\.24/)
  assert.match(es, /14d2c33e814c133b664ce99bbfdec79bd0c7d7ba0beec38de368329606a19606/)
  assert.match(en, /14d2c33e814c133b664ce99bbfdec79bd0c7d7ba0beec38de368329606a19606/)
  assert.match(review, /Push a `main`[\s\S]*release de GitHub/)
  assert.match(review, /segundo sí/)
  assert.match(review, /migrate-jids\.py/)
  assert.match(review, /cuenta de prueba/)

  for (const note of [es, en, review]) {
    assert.doesNotMatch(note, /\/Users\/[^\s"']+/)
    assert.doesNotMatch(note, /\b\d{7,15}@[a-z.]+\b/i)
  }
  const audit = JSON.parse(fs.readFileSync(path.join(ROOT, 'release-notes/audit-3.1.0.json'), 'utf8'))
  assert.equal(audit.advisory, 'GHSA-qvv5-jq5g-4cgg')
  assert.equal(audit.decision, 'no afecta')
  assert.equal(audit.audit.jsonValid, true)
  assert.equal(audit.audit.treeVulnerabilityCount, 0)

  const hashes = []
  for (const name of packages) {
    const artifact = path.join(OUT, name)
    assert.ok(fs.existsSync(artifact), `missing package ${name}`)
    const bytes = fs.readFileSync(artifact)
    const digest = sha(bytes)
    const sidecar = fs.readFileSync(`${artifact}.sha256`, 'utf8')
    assert.equal(sidecar, `${digest}  ${name}\n`)
    hashes.push(digest)
    assert.ok(es.includes(digest), `Spanish notes missing hash for ${name}`)
    assert.ok(en.includes(digest), `English notes missing hash for ${name}`)
  }
  assert.notEqual(hashes[0], hashes[1])
})
