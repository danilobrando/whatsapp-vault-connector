// The Windows reader carries the daemon's retry guard, byte for byte, and wires it.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8')
const daemon = read('../../daemon.mjs'), adapter = read('../lib/adapter.mjs'), cli = read('../cli.mjs'), sync = read('../../sync.mjs')
const block = (s) => {
  const a = s.indexOf('// >>> retry-crash-guard'), b = s.indexOf('// <<< retry-crash-guard')
  assert.ok(a >= 0 && b > a, 'retry-crash-guard block missing')
  return s.slice(a, b)
}

test('the guard is identical in the daemon, sync and Windows adapter', () => {
  assert.equal(block(adapter), block(daemon))
  assert.equal(block(sync), block(daemon))
})

test('the socket uses it and the CLI survives a failed Baileys request', () => {
  assert.match(adapter.slice(adapter.indexOf('const sock = makeWASocket({')).slice(0, 900), /placeholderResendCache: createPlaceholderResendCache\(/)
  assert.ok(cli.indexOf("process.on('unhandledRejection'") > 0)
  assert.match(cli, /Number\.isInteger\(err\) && err >= 1000 && err <= 4999/)
  const a = block(daemon)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-win-guard-'))
  try {
    const mod = path.join(temp, 'guard.mjs')
    fs.writeFileSync(mod, `${a}\nexport { isBaileysRequestRejection }\n`)
    return import(pathToFileURL(mod).href).then(({ isBaileysRequestRejection }) => {
      assert.equal(isBaileysRequestRejection(1000), true)
      assert.equal(isBaileysRequestRejection(4999), true)
      assert.equal(isBaileysRequestRejection(999), false)
      assert.equal(isBaileysRequestRejection(5000), false)
    }).finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  } catch (err) {
    fs.rmSync(temp, { recursive: true, force: true })
    throw err
  }
})
