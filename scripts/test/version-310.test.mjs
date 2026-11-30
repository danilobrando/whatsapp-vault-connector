import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, name), 'utf8'))

test('3.1.0 is consistent across package, lock, plugin and changelogs without consulting Git', () => {
  const pkg = readJson('scripts/package.json')
  const lock = readJson('scripts/package-lock.json')
  const plugin = readJson('.claude-plugin/plugin.json')
  const marketplace = readJson('.claude-plugin/marketplace.json')
  const winContract = fs.readFileSync(path.join(ROOT, 'scripts/win/lib/contract.mjs'), 'utf8')
  assert.equal(pkg.version, '3.1.0')
  assert.equal(lock.version, '3.1.0')
  assert.equal(lock.packages[''].version, '3.1.0')
  assert.equal(plugin.version, '3.1.0')
  assert.equal(marketplace.plugins.find((x) => x.name === plugin.name)?.version, '3.1.0')
  assert.match(winContract, /return '3\.1\.0'/)
  for (const file of ['CHANGELOG.md', 'CHANGELOG.es.md']) {
    const heading = fs.readFileSync(path.join(ROOT, file), 'utf8').split(/\r?\n/).find((line) => line.startsWith('## ['))
    assert.match(heading, /^## \[3\.1\.0\]/, `${file} header`)
  }
})
