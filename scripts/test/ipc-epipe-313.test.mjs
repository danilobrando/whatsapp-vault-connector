import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const source = readFileSync(new URL('../daemon.mjs', import.meta.url), 'utf8')

test('every IPC connection has an error handler before any reply is written', () => {
  const start = source.indexOf('const server = net.createServer((conn) => {')
  assert.ok(start > 0)
  const body = source.slice(start, source.indexOf('server.listen(SOCKET_PATH', start))
  const onError = body.indexOf("conn.on('error'")
  const onData = body.indexOf("conn.on('data'")
  assert.ok(onError > 0 && onError < onData, 'error handler must be attached before data handling')
})

test('a reply written after the client closed does not throw (the fixed shape)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ipc-epipe-'))
  const path = join(dir, 's.sock')
  const errors = []
  process.on('uncaughtException', (e) => errors.push(e))
  const server = net.createServer((conn) => {
    conn.on('error', () => {})
    conn.on('data', () => { setTimeout(() => { for (let i = 0; i < 50; i++) conn.write('x'.repeat(65536)) }, 50) })
  })
  await new Promise((r) => server.listen(path, r))
  const client = net.connect(path, () => { client.write('{"cmd":"status"}\n'); client.destroy() })
  await new Promise((r) => setTimeout(r, 400))
  server.close(); rmSync(dir, { recursive: true, force: true })
  assert.deepEqual(errors, [])
})
