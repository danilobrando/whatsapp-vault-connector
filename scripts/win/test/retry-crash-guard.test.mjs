// The Windows reader carries the daemon's retry guard, byte for byte, and wires it.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8')
const daemon = read('../../daemon.mjs'), adapter = read('../lib/adapter.mjs'), cli = read('../cli.mjs')
const block = (s) => {
  const a = s.indexOf('// >>> retry-crash-guard'), b = s.indexOf('// <<< retry-crash-guard')
  assert.ok(a >= 0 && b > a, 'retry-crash-guard block missing')
  return s.slice(a, b)
}

test('the guard is identical to the daemon copy', () => { assert.equal(block(adapter), block(daemon)) })

test('the socket uses it and the CLI survives a failed Baileys request', () => {
  assert.match(adapter.slice(adapter.indexOf('const sock = makeWASocket({')).slice(0, 900), /placeholderResendCache: createPlaceholderResendCache\(/)
  assert.ok(cli.indexOf("process.on('unhandledRejection'") > 0)
})
