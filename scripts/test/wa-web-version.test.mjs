// The WhatsApp web version a socket announces. On 2026-11-30 at 19:14 every
// install got code 405 on each reconnect: the version Baileys publishes had
// fallen behind web.whatsapp.com. The daemon, sync.mjs and the Windows adapter
// each carry the same resolver (they must run even when lib/ is missing); this
// file runs every copy, with no network: fetch is always a double.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COPIES = ['daemon.mjs', 'sync.mjs', 'win/lib/adapter.mjs']
const OLD = [2, 3000, 1043857760] // what Baileys published that day
const SW_JS = 'self.__swData=JSON.parse(/*BTDS*/"{\\"dynamic_data\\":{\\"SiteData\\":{\\"server_revision\\":1056616254,\\"client_revision\\":1056616254}}}");'

function block(file) {
  const src = fs.readFileSync(path.join(SCRIPTS, file), 'utf8')
  const a = src.indexOf('// >>> wa-web-version')
  const b = src.indexOf('// <<< wa-web-version')
  assert.ok(a >= 0 && b > a, `wa-web-version block missing in ${file}`)
  return src.slice(a, src.indexOf('\n', b) + 1)
}

async function load(file) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ver-'))
  const mod = path.join(dir, 'm.mjs')
  fs.writeFileSync(mod, `${block(file)}\nexport { resolveWaWebVersion }\n`)
  try { return (await import(pathToFileURL(mod).href)).resolveWaWebVersion } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

const fetchLatest = async () => ({ version: OLD })
const answer = (body, status = 200) => async () => ({ ok: status === 200, status, text: async () => body })

test('the three copies of the resolver are identical', () => {
  const [first, ...rest] = COPIES.map(block)
  for (const other of rest) assert.equal(other, first)
})

for (const file of COPIES) {
  test(`${file}: announces the revision web.whatsapp.com serves, not the stale Baileys one`, async () => {
    const resolve = await load(file)
    const r = await resolve({ env: {}, fetchImpl: answer(SW_JS), fetchLatest })
    assert.deepEqual(r.version, [2, 3000, 1056616254])
    assert.equal(r.source, 'web.whatsapp.com')
  })

  test(`${file}: asks for sw.js the way a browser does (a user agent alone gets 400)`, async () => {
    const resolve = await load(file)
    let seen
    const r = await resolve({ env: {}, fetchImpl: async (url, init) => { seen = { url, headers: init.headers }; return { ok: true, status: 200, text: async () => SW_JS } }, fetchLatest })
    assert.equal(r.source, 'web.whatsapp.com')
    assert.equal(seen.url, 'https://web.whatsapp.com/sw.js')
    for (const [k, v] of Object.entries({ accept: '*/*', 'sec-fetch-dest': 'serviceworker', 'sec-fetch-mode': 'same-origin', 'sec-fetch-site': 'same-origin', 'service-worker': 'script' })) {
      assert.equal(seen.headers[k], v, k)
    }
    assert.match(seen.headers['user-agent'], /Chrome\//)
  })

  test(`${file}: WA_WEB_VERSION wins and nothing is fetched`, async () => {
    const resolve = await load(file)
    let fetched = false
    for (const value of ['2.3000.1056616254', '2,3000,1056616254', ' 2.3000.1056616254 ']) {
      const r = await resolve({ env: { WA_WEB_VERSION: value }, fetchImpl: async () => { fetched = true }, fetchLatest })
      assert.deepEqual(r.version, [2, 3000, 1056616254], value)
      assert.equal(r.source, 'WA_WEB_VERSION')
    }
    assert.equal(fetched, false)
  })

  test(`${file}: a malformed WA_WEB_VERSION is reported and the live revision is used`, async () => {
    const resolve = await load(file)
    // R16 P2-1: Number('') is 0 and Number() takes hex and exponents.
    for (const bad of ['2.3000', '2.3000.', '..', ',,', '2..5', '0x2.0xbb8.1', '2.3000.1e3', '2.3000.99999999999', '2.3000.0', '-2.3000.1', '2.3000.1.4']) {
      const r = await resolve({ env: { WA_WEB_VERSION: bad }, fetchImpl: answer(SW_JS), fetchLatest })
      assert.equal(r.source, 'web.whatsapp.com', bad)
      assert.deepEqual(r.version, [2, 3000, 1056616254], bad)
      assert.match(r.note, /WA_WEB_VERSION ignored/, bad)
    }
    // ...and with web.whatsapp.com down too, Baileys' version, never the bad value.
    const r = await resolve({ env: { WA_WEB_VERSION: '2.3000.' }, fetchImpl: answer('', 503), fetchLatest })
    assert.deepEqual(r.version, OLD)
    assert.equal(r.source, 'baileys')
  })

  test(`${file}: an implausible or oversized client_revision is not trusted; redirects are refused`, async () => {
    const resolve = await load(file)
    for (const body of [
      SW_JS.replace('1056616254,\\"client', '0,\\"client').replace('client_revision\\":1056616254', 'client_revision\\":0'),
      SW_JS.replace('client_revision\\":1056616254', 'client_revision\\":1'),
      SW_JS.replace('client_revision\\":1056616254', 'client_revision\\":99999999999999999999999'),
      SW_JS + ' '.repeat(1000001),
    ]) {
      const r = await resolve({ env: {}, fetchImpl: answer(body), fetchLatest })
      assert.deepEqual(r.version, OLD, body.slice(0, 120))
      assert.equal(r.source, 'baileys')
    }
    let init
    await resolve({ env: {}, fetchImpl: async (url, i) => { init = i; return { ok: true, status: 200, text: async () => SW_JS } }, fetchLatest })
    assert.equal(init.redirect, 'error')
  })

  test(`${file}: a silent web.whatsapp.com is cut at the time limit and Baileys is used`, async () => {
    const resolve = await load(file)
    const hang = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e) }))
    const t0 = Date.now()
    const r = await resolve({ env: { WA_WEB_VERSION_TIMEOUT_MS: '150' }, fetchImpl: hang, fetchLatest })
    assert.ok(Date.now() - t0 < 2000, 'time limit not applied')
    assert.deepEqual(r.version, OLD)
    assert.equal(r.source, 'baileys')
    assert.match(r.note, /no answer in 150 ms/)
  })

  test(`${file}: errors, other statuses, a page without the revision or no fetch fall back to Baileys`, async () => {
    const resolve = await load(file)
    for (const [fetchImpl, expect] of [
      [answer('', 503), /answered 503/],
      [answer('<html>no revision here</html>'), /without a usable client_revision/],
      [async () => { throw new Error('ENOTFOUND') }, /unreachable: ENOTFOUND/],
      [null, /^$/], // no fetch available (undefined would mean the real one)
    ]) {
      const r = await resolve({ env: {}, fetchImpl, fetchLatest })
      assert.deepEqual(r.version, OLD)
      assert.equal(r.source, 'baileys')
      assert.match(r.note || '', expect)
    }
  })
}

test('daemon and sync announce the resolved version and log where it came from', () => {
  for (const [file, logged] of [['daemon.mjs', /'WhatsApp web version announced'/], ['sync.mjs', /WhatsApp web version \$\{version\.join\('\.'\)\} \(from \$\{waWeb\.source\}/]]) {
    const src = fs.readFileSync(path.join(SCRIPTS, file), 'utf8')
    const outside = src.replace(block(file), '')
    assert.match(outside, /await resolveWaWebVersion\(\{ fetchLatest: fetchLatestBaileysVersion \}\)/, file)
    assert.doesNotMatch(outside, /await fetchLatestBaileysVersion\(\)/, `${file} still announces the Baileys version directly`)
    assert.match(outside, logged, file)
  }
  const win = fs.readFileSync(path.join(SCRIPTS, 'win/lib/adapter.mjs'), 'utf8').replace(block('win/lib/adapter.mjs'), '')
  assert.match(win, /await resolveWaWebVersion\(\{ env, fetchLatest: baileys\.fetchLatestBaileysVersion \}\)/)
  assert.doesNotMatch(win, /await baileys\.fetchLatestBaileysVersion\(\)/)
})
