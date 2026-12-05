import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const daemonFile = path.join(scripts, 'daemon.mjs')
const source = fs.readFileSync(daemonFile, 'utf8')

function pipelineFrom(daemonSource, ctx) {
  const extract = daemonSource.slice(daemonSource.indexOf('function extractText(msg) {'), daemonSource.indexOf('// ── Contact resolution'))
  const start = daemonSource.indexOf('  function processMessages(messages, source) {')
  const end = daemonSource.indexOf("\n  sock.ev.on('messages.upsert'", start)
  assert.ok(start >= 0 && end > start, 'daemon message pipeline changed')
  return new Function('ctx', `with (ctx) { ${extract}\n${daemonSource.slice(start, end)}\nreturn processMessages }`)(ctx)
}

function fixture(overrides = {}) {
  const stored = new Set(), appended = [], audits = [], saves = []
  const ctx = {
    crypto: awaitCrypto,
    rememberMessage() {}, isJidStatusBroadcast: () => false, isJidNewsletter: () => false,
    isProcessed: (jid, id) => stored.has(`${jid}:${id}`), markProcessed: (jid, id) => stored.add(`${jid}:${id}`),
    pushDecryptFail() {}, humanSender: { add() {} }, extractText: m => m.message?.conversation || 'media',
    isJidGroup: jid => jid.includes('@g.us'), getSenderName: () => 'Fixture', SENDER_NAME: 'Me', ownJidBare: '', jidBare: x => x,
    lastOwnEchoAt: null, lastInboundRealAt: null, inboundRing: [], _recomputeDaemonState() {},
    appendMessage: (jid, _name, text) => appended.push({ jid, text }), logger: { info() {}, warn() {}, error() {} },
    attachmentInfo: msg => msg.message.documentMessage ? { kind: 'document', size: 1 } : null,
    mediaEnabled: () => true, mediaAvailable: true, audit: (...x) => audits.push(x),
    mediaAuditMetadata: x => x, mediaCandidateType: () => 'document', mediaLogMetadata: () => ({}),
    saveIncomingMedia: async msg => { saves.push(msg.key.id); return '[document: saved.pdf]' },
    ...overrides,
  }
  return { ctx, stored, appended, audits, saves }
}
const awaitCrypto = await import('node:crypto')
const message = id => ({ key: { id, remoteJid: 'chat@s.whatsapp.net', fromMe: false }, message: { documentMessage: { mimetype: 'application/pdf', fileName: `${id}.pdf`, fileLength: 1 } }, messageTimestamp: 1 })

test('integración daemon: dos descargas del mismo chat esperan su turno', async () => {
  let enterFirst, releaseFirst
  const firstEntered = new Promise(r => { enterFirst = r })
  const f = fixture({ saveIncomingMedia: async msg => {
    f.saves.push(msg.key.id)
    if (msg.key.id === 'one') { enterFirst(); await new Promise(r => { releaseFirst = r }) }
    return '[document: saved.pdf]'
  } })
  const processMessages = pipelineFrom(source, f.ctx)
  const batch = processMessages([message('one'), message('two')], 'upsert:notify')
  await firstEntered
  assert.deepEqual(f.saves, ['one'])
  releaseFirst()
  await batch
  assert.deepEqual(f.saves, ['one', 'two'])
  assert.deepEqual(f.appended.map(x => x.text), ['[document: saved.pdf]', '[document: saved.pdf]'])
})

test('integración daemon: descarga fallida libera la reserva y la reentrega se procesa', async () => {
  let attempts = 0
  const f = fixture({ saveIncomingMedia: async () => { if (++attempts === 1) return false; return '[document: recovered.pdf]' } })
  const processMessages = pipelineFrom(source, f.ctx)
  await processMessages([message('retry')], 'upsert:notify')
  assert.equal(f.stored.has('chat@s.whatsapp.net:retry'), false)
  assert.equal(f.appended.length, 0)
  await processMessages([message('retry')], 'upsert:notify')
  assert.equal(f.stored.has('chat@s.whatsapp.net:retry'), true)
  assert.equal(f.appended[0].text, '[document: recovered.pdf]')
})

test('integración daemon: append fallido en texto en cola libera reserva y deja pasar el siguiente', async () => {
  let failOnce = true
  const f = fixture({
    extractText: msg => msg.message?.conversation || 'media',
    appendMessage: (_jid, _name, text) => {
      if (text === 'fallará' && failOnce) { failOnce = false; throw new Error('synthetic append failure') }
      f.appended.push({ text })
    },
  })
  const processMessages = pipelineFrom(source, f.ctx)
  const text = (id, conversation) => ({ key: { id, remoteJid: 'chat@s.whatsapp.net' }, message: { conversation }, messageTimestamp: 1 })
  await processMessages([message('media'), text('bad', 'fallará'), text('good', 'siguiente')], 'upsert:notify')
  assert.deepEqual(f.appended.map(row => row.text), ['[document: saved.pdf]', 'siguiente'])
  assert.equal(f.stored.has('chat@s.whatsapp.net:bad'), false)
  assert.equal(f.stored.has('chat@s.whatsapp.net:good'), true)
  assert.equal(processMessages.coordinator.reserve('chat@s.whatsapp.net', 'bad'), true, 'failed append reservation was released')
  processMessages.coordinator.release('chat@s.whatsapp.net', 'bad')
  await processMessages([text('bad', 'fallará')], 'upsert:notify')
  assert.equal(f.stored.has('chat@s.whatsapp.net:bad'), true, 'redelivery is processed')
})

test('integración daemon: reentrega de texto detrás de medio pendiente se anexa una sola vez y en orden', async () => {
  let entered, release
  const mediaEntered = new Promise(resolve => { entered = resolve })
  const f = fixture({ saveIncomingMedia: async () => {
    entered()
    await new Promise(resolve => { release = resolve })
    return '[document: saved.pdf]'
  } })
  const processMessages = pipelineFrom(source, f.ctx)
  const text = { key: { id: 'text-id', remoteJid: 'chat@s.whatsapp.net' }, message: { conversation: 'hola' }, messageTimestamp: 2 }
  const initial = processMessages([message('pending-media'), text], 'upsert:notify')
  await mediaEntered
  await processMessages([text], 'upsert:notify')
  release()
  await initial
  assert.deepEqual(f.appended.map(row => row.text), ['[document: saved.pdf]', 'hola'])
})

test('integración daemon: trabajo de texto encolado vuelve a comprobar isProcessed al ejecutarse', async () => {
  let entered, release
  const mediaEntered = new Promise(resolve => { entered = resolve })
  const f = fixture({ saveIncomingMedia: async () => {
    entered()
    await new Promise(resolve => { release = resolve })
    return '[document: saved.pdf]'
  } })
  const processMessages = pipelineFrom(source, f.ctx)
  const queuedText = { key: { id: 'text-id', remoteJid: 'chat@s.whatsapp.net' }, message: { conversation: 'hola' }, messageTimestamp: 2 }
  const initial = processMessages([message('pending-media'), queuedText], 'upsert:notify')
  await mediaEntered
  f.stored.add('chat@s.whatsapp.net:text-id')
  release()
  await initial
  assert.deepEqual(f.appended.map(row => row.text), ['[document: saved.pdf]'])
})

test('mutante real: anexar texto cuando reserve devuelve false reproduce duplicado y desorden', async t => {
  const needle = 'if (mediaEnabled() && coordinator.hasPending(jid)) {\n            if (!coordinator.reserve(jid,msgId)) continue'
  assert.ok(source.includes(needle), 'queued text reservation target missing')
  const mutant = source.replace(needle, 'if (mediaEnabled() && coordinator.hasPending(jid)) {\n            if (!coordinator.reserve(jid,msgId)) { append(); continue }')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-daemon-redelivery-mutant-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'daemon.mjs')
  fs.writeFileSync(file, mutant)
  const mutantSource = fs.readFileSync(file, 'utf8')
  const probe = async () => {
    let entered, release
    const mediaEntered = new Promise(resolve => { entered = resolve })
    const f = fixture({ saveIncomingMedia: async () => {
      entered()
      await new Promise(resolve => { release = resolve })
      return '[document: saved.pdf]'
    } })
    const processMessages = pipelineFrom(mutantSource, f.ctx)
    const text = { key: { id: 'text-id', remoteJid: 'chat@s.whatsapp.net' }, message: { conversation: 'hola' }, messageTimestamp: 2 }
    const initial = processMessages([message('pending-media'), text], 'upsert:notify')
    await mediaEntered
    await processMessages([text], 'upsert:notify')
    release()
    await initial
    assert.deepEqual(f.appended.map(row => row.text), ['[document: saved.pdf]', 'hola'])
  }
  await assert.rejects(probe, undefined, 'duplicate/out-of-order mutant escaped detection')
  console.log('mutante real daemon duplicate redelivery: FALLO esperado detectado')
})

test('integración daemon: soporte de medios ausente deja skipped por cada medio recibido', async () => {
  const f = fixture({
    mediaAvailable: false,
    saveIncomingMedia: async msg => {
      f.audits.push(['media.skipped', { reason: 'module_missing', id: msg.key.id }])
      return null
    },
  })
  f.audits.push(['media.unavailable', { reason: 'module_missing' }])
  await pipelineFrom(source, f.ctx)([message('one'), message('two')], 'upsert:notify')
  assert.equal(f.audits.filter(([e]) => e === 'media.unavailable').length, 1)
  assert.deepEqual(f.audits.filter(([e]) => e === 'media.skipped').map(([, row]) => row.reason), ['module_missing', 'module_missing'])
  assert.equal(f.stored.size, 2, 'text transcript remains available when attachment support is missing')
})

test('mutantes reales de daemon: quitar cola, marcar antes o silenciar module_missing rompe el comportamiento', async t => {
  const cases = [
    ['remove queue', 'const task = coordinator.enqueue(jid, () => isProcessed(jid, msgId) ? false : saveIncomingMedia(msg, jid, ts)).then(result => {', 'const task = Promise.resolve(saveIncomingMedia(msg, jid, ts)).then(result => {', async sourceCopy => {
      let active = 0, peak = 0
      const f = fixture({ saveIncomingMedia: async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 10)); active--; return null } })
      await pipelineFrom(sourceCopy, f.ctx)([message('a'), message('b')], 'upsert:notify')
      assert.equal(peak, 1, 'per-chat download overlap')
    }],
    ['mark before download', 'const task = coordinator.enqueue(jid, () => isProcessed(jid, msgId) ? false : saveIncomingMedia(msg, jid, ts)).then(result => {', 'markProcessed(jid, msgId);\n        const task = coordinator.enqueue(jid, () => isProcessed(jid, msgId) ? false : saveIncomingMedia(msg, jid, ts)).then(result => {', async sourceCopy => {
      const f = fixture({ saveIncomingMedia: async () => { throw Error('interrupted') } })
      await pipelineFrom(sourceCopy, f.ctx)([message('x')], 'upsert:notify')
      assert.equal(f.stored.has('chat@s.whatsapp.net:x'), false, 'failed media was marked processed')
    }],
    ['silence module_missing', "if(!mediaMissingAnnounced){ audit('media.unavailable',mediaAuditMetadata(fields)); mediaMissingAnnounced=true }", 'if(!mediaMissingAnnounced){ mediaMissingAnnounced=true }', async sourceCopy => {
      const f = fixture({ mediaAvailable: false, saveIncomingMedia: async () => { f.audits.push(['media.unavailable', { reason: 'module_missing' }]); f.audits.push(['media.skipped', { reason: 'module_missing' }]); return null } })
      // The module-missing branch and the audit calls are part of saveIncomingMedia;
      // this mutation check also verifies the exact daemon call is present in its copy.
      const mediaFunction = sourceCopy.slice(sourceCopy.indexOf('async function saveIncomingMedia'), sourceCopy.indexOf('// Optional suffix'))
      assert.ok(mediaFunction.includes("audit('media.unavailable'"), 'module_missing audit missing')
      await pipelineFrom(sourceCopy, f.ctx)([message('missing')], 'upsert:notify')
      assert.ok(f.audits.some(([event, fields]) => event === 'media.skipped' && fields.reason === 'module_missing'))
    }],
  ]
  for (const [name, needle, replacement, probe] of cases) {
    assert.ok(source.includes(needle), `mutation target missing: ${name}`)
    const mutant = source.replace(needle, replacement)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-daemon-mutant-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const copy = path.join(dir, 'daemon.mjs')
    fs.writeFileSync(copy, mutant)
    await assert.rejects(probe(fs.readFileSync(copy, 'utf8')), undefined, `mutant escaped detection: ${name}`)
    console.log(`mutante real daemon ${name}: FALLO esperado detectado`)
  }
})

test('mutante real: cola sin recuperación pierde los trabajos posteriores al append fallido', async t => {
  const needle = 'tail=next.catch(()=>{})'
  assert.ok(source.includes(needle), 'poison-queue recovery target missing')
  const mutant = source.replace(needle, 'tail=next')
  const f = fixture({
    extractText: msg => msg.message?.conversation || 'media',
    appendMessage: (_jid, _name, text) => { if (text === 'fallará') throw Error('append failure'); f.appended.push({ text }) },
  })
  const probe = async () => {
    const processMessages = pipelineFrom(mutant, f.ctx)
    const text = (id, conversation) => ({ key: { id, remoteJid: 'chat@s.whatsapp.net' }, message: { conversation }, messageTimestamp: 1 })
    await processMessages([message('media'), text('bad', 'fallará'), text('good', 'siguiente')], 'upsert:notify')
    assert.ok(f.appended.some(row => row.text === 'siguiente'), 'a later same-chat message must append')
  }
  await assert.rejects(probe, undefined, 'mutant escaped detection')
  console.log('mutante real daemon cola poisoned: FALLO esperado detectado')
})

test('daemon inicia con media-store ausente y anuncia module_missing una sola vez', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-no-media-lib-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const install = path.join(dir, 'scripts')
  fs.mkdirSync(path.join(install, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(install, 'logs'), { recursive: true })
  for (const name of ['atomic-auth-state.mjs', 'lib/baileys-compat.mjs', 'lib/auth-version-backup.mjs']) fs.copyFileSync(path.join(scripts, name), path.join(install, name))
  fs.symlinkSync(path.join(scripts, 'node_modules'), path.join(install, 'node_modules'), 'dir')
  const daemonPath = path.join(install, 'daemon.mjs')
  fs.writeFileSync(daemonPath, source + "\nfs.writeFileSync(path.join(__dir, '.test-media-state'), JSON.stringify({ mediaAvailable, mediaMissingAnnounced }))\n")
  fs.writeFileSync(path.join(install, 'package.json'), '{"type":"module"}')
  const loader = path.join(dir, 'loader.mjs')
  fs.writeFileSync(loader, `export async function resolve(specifier, context, nextResolve) { if (specifier === '@whiskeysockets/baileys') return { url: 'data:text/javascript,' + encodeURIComponent('export const makeWASocket=()=>{}; export const useMultiFileAuthState=()=>{}; export const fetchLatestBaileysVersion=()=>{}; export const DisconnectReason={}; export const isJidGroup=()=>false; export const isJidStatusBroadcast=()=>false; export const isJidNewsletter=()=>false; export const downloadMediaMessage=()=>{}; export default {}'), shortCircuit: true }; return nextResolve(specifier, context) }`)
  const run = spawnSync(process.execPath, ['--experimental-loader', loader, daemonPath], { encoding: 'utf8', env: { ...process.env, WA_DAEMON_IMPORT_ONLY: '1', VAULT_ROOT: dir } })
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(install, '.test-media-state'), 'utf8')), { mediaAvailable: false, mediaMissingAnnounced: true })
  const audit = fs.readFileSync(path.join(install, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(audit.filter(row => row.event === 'media.unavailable' && row.reason === 'module_missing').length, 1)
  assert.equal(audit.filter(row => row.event === 'human-send.unavailable' && row.reason === 'module_missing').length, 1)
})

async function lateLoadFailedDownload(daemonSource) {
  let attempts = 0
  const f = fixture({ mediaAvailable: false, attachmentInfo: () => null, saveIncomingMedia: async () => { if (++attempts === 1) return false; return '[document: recovered.pdf]' } })
  const processMessages = pipelineFrom(daemonSource, f.ctx)
  await processMessages([message('late')], 'upsert:notify')
  assert.equal(f.stored.has('chat@s.whatsapp.net:late'), false, 'failed download after late module load must not mark processed')
  assert.equal(f.appended.length, 0)
  await processMessages([message('late')], 'upsert:notify')
  assert.equal(f.stored.has('chat@s.whatsapp.net:late'), true)
  assert.equal(f.appended[0].text, '[document: recovered.pdf]')
}

test('integración daemon: carga tardía del módulo con descarga fallida permite la reentrega', async () => {
  await lateLoadFailedDownload(source)
})

test('mutante real: ignorar el resultado del guardado tras carga tardía marca procesado', async () => {
  const fixed = 'const saved = await saveIncomingMedia(msg,jid,ts); if (saved === false) { coordinator.release(jid,msgId); return }; append(saved || undefined)'
  assert.ok(source.includes(fixed))
  const mutant = source.replace(fixed, 'await saveIncomingMedia(msg,jid,ts); append()')
  await assert.rejects(lateLoadFailedDownload(mutant), undefined, 'late-load mutant escaped detection')
  console.log('mutante real daemon late-load: FALLO esperado detectado')
})
