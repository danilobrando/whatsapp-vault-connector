import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

test('acta ac: la celda debe documentar lectura antes de responder y presencia de escritura', () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/wa-usuario-normal/mac.json')
  const acta = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.notEqual(acta.status, 'pending', 'acta de celda Mac pendiente')
  assert.ok(acta.cases.includes('leído antes de responder'))
  assert.ok(acta.cases.includes('escribiendo visible'))
})
