import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const MEDIA_TYPES = {
  'application/pdf': ['.pdf'], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'], 'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
  'text/plain': ['.txt'], 'text/csv': ['.csv'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'],
  'image/webp': ['.webp'], 'image/heic': ['.heic'], 'audio/ogg': ['.ogg', '.opus'], 'audio/opus': ['.opus', '.ogg'],
}
// WhatsApp sends parameters after the media type (real voice notes arrive as
// 'audio/ogg; codecs=opus'); compare only the base type.
export function baseMime(v) { return String(v || '').split(';')[0].trim().toLowerCase() }
export function mediaCandidateType(m = {}) { return m.documentMessage ? 'document' : m.imageMessage ? 'image' : m.audioMessage ? (m.audioMessage.ptt ? 'voice' : 'audio') : m.videoMessage ? 'video' : m.stickerMessage ? 'sticker' : null }
export function attachmentInfo(msg) {
  const m = msg?.message || {}
  const d = m.documentMessage, i = m.imageMessage, a = m.audioMessage
  if (d) { const mime = baseMime(d.mimetype); const ext = path.extname(d.fileName || '').toLowerCase(); if (MEDIA_TYPES[mime]?.includes(ext)) return { kind:'document', mime, ext, name:d.fileName, size:Number(d.fileLength)||0 } }
  if (i) { const mime = baseMime(i.mimetype); const ext = ({'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp','image/heic':'.heic'})[mime]; if (ext) return {kind:'image',mime,ext,name:'image'+ext,size:Number(i.fileLength)||0} }
  if (a?.ptt) { const mime=baseMime(a.mimetype||'audio/ogg'); const ext=mime.includes('opus')?'.opus':'.ogg'; if (mime==='audio/ogg'||mime==='audio/opus') return {kind:'voice',mime,ext,name:'voice'+ext,size:Number(a.fileLength)||0} }
  return null
}

// The configured inbox root is trusted as the user set it (it may live behind
// a symlink such as /var -> /private/var or a synced folder); only what lies
// BELOW it must be a real directory, never a link.
export function realRoot(r) { const abs=path.resolve(r); try { return fs.realpathSync(abs) } catch { return abs } }
export function mediaWhenEnabled(enabled, prepare) { return enabled ? prepare() : null }
export function downloadStreamWithSocket(msg, { downloadMediaMessage, sock, logger }) {
  if (typeof downloadMediaMessage !== 'function' || !sock) throw new Error('media_socket_unavailable')
  return downloadMediaMessage(msg, 'stream', {}, { logger, reuploadRequest: sock.updateMediaMessage })
}
export function mediaLogMetadata(source, kind) { return { source: String(source).slice(0, 32), ...(kind ? { kind: String(kind).slice(0, 16) } : {}) } }
export function mediaAuditMetadata(fields) {
  const allowed = ['type', 'size', 'chatType', 'chatHash', 'sha256', 'reason', 'errorClass']
  return Object.fromEntries(allowed.filter(key => fields[key] !== undefined).map(key => [key, fields[key]]))
}

export function cleanupMediaTemps(inbox, { remove = fs.rmSync, onError = () => {} } = {}) {
  const root=realRoot(inbox), base=path.join(root,'adjuntos')
  const walk=(dir,depth=0)=>{
    if(depth>2)return
    const st=fs.lstatSync(dir)
    if(!st.isDirectory()||st.isSymbolicLink()||(dir!==root&&!fs.realpathSync(dir).startsWith(root+path.sep)))return
    for(const name of fs.readdirSync(dir)){
      const full=path.join(dir,name)
      try { const child=fs.lstatSync(full); if(child.isDirectory()&&!child.isSymbolicLink())walk(full,depth+1); else if(child.isFile()&&/^\.media-[a-f0-9-]+\.tmp$/.test(name)){try{remove(full,{force:true})}catch(e){onError(e)}} } catch(e){if(e.code!=='ENOENT')onError(e)}
    }
  }
  try{walk(base)}catch(e){if(e.code!=='ENOENT')onError(e)}
}

export function createMessageCoordinator() {
  const ids = new Set(), queues = new Map()
  return {
    reserve(jid, id) { const key = `${jid}\0${id}`; if (ids.has(key)) return false; ids.add(key); return true },
    hasPending(jid) { return queues.has(jid) },
    enqueue(jid, work) { const before = queues.get(jid) || Promise.resolve(); const next = before.then(work); const tail = next.catch(() => {}); queues.set(jid, tail); const clear=()=>{if(queues.get(jid)===tail)queues.delete(jid)}; tail.then(clear,clear); return next },
    release(jid, id) { ids.delete(`${jid}\0${id}`) },
  }
}

export function safeDirectory(root, parts, { create = false } = {}) {
  if (create && !fs.existsSync(path.resolve(root))) fs.mkdirSync(path.resolve(root), { recursive: true, mode: 0o700 })
  root = realRoot(root)
  let current = root
  const rootStat = fs.lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('unsafe_path')
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || path.isAbsolute(part) || part.includes(path.sep)) throw new Error('unsafe_path')
    current = path.join(current, part)
    try {
      const st = fs.lstatSync(current)
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('unsafe_path')
    } catch (e) {
      if (e.code !== 'ENOENT' || !create) throw e
      fs.mkdirSync(current, { mode: 0o700 })
      fs.chmodSync(current, 0o700)
    }
    const real = fs.realpathSync(current)
    if (real !== current || !real.startsWith(root + path.sep)) throw new Error('unsafe_path')
  }
  return current
}

export function listAttachments(root, { chat = '', since = '', limit = 50 } = {}) {
  root = realRoot(root)
  let base
  try { base = safeDirectory(root, ['adjuntos']) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const rows = []
  for (const chatName of fs.readdirSync(base)) {
    let chatDir
    try { chatDir = safeDirectory(root, ['adjuntos', chatName]) } catch { continue }
    for (const day of fs.readdirSync(chatDir)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || (since && day < since)) continue
      let dir
      try { dir = safeDirectory(root, ['adjuntos', chatName, day]) } catch { continue }
      if (chat && !chatName.toLowerCase().includes(String(chat).toLowerCase())) continue
      for (const file of fs.readdirSync(dir)) {
        const full = path.join(dir, file)
        try {
          const st = fs.lstatSync(full)
          if (!st.isFile() || st.isSymbolicLink()) continue
          const rel = path.relative(root, full)
          const id = crypto.createHash('sha256').update(rel).digest('hex').slice(0, 24)
          const ext = path.extname(file).toLowerCase()
          rows.push({ id, chat: chatName, kind: /^\.(ogg|opus)$/.test(ext) ? 'voice' : /^\.(jpg|jpeg|png|webp|heic)$/.test(ext) ? 'image' : 'document', date: day, filename: file, mime: ({'.pdf':'application/pdf','.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation','.txt':'text/plain','.csv':'text/csv','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp','.heic':'image/heic','.ogg':'audio/ogg','.opus':'audio/opus'})[ext] || 'application/octet-stream', bytes: st.size, path_relativo: rel })
        } catch {}
      }
    }
  }
  return rows.sort((a,b)=>b.date.localeCompare(a.date)).slice(0, Math.max(1, Number(limit)||50))
}

export function getAttachment(root, id) {
  return listAttachments(root, { limit: Number.MAX_SAFE_INTEGER }).find(row => row.id === String(id || '')) || null
}

function writeDailyState(file, state) {
  try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error('unsafe_daily_file') } catch (e) { if (e.code !== 'ENOENT') throw e }
  const temp = `${file}.${crypto.randomUUID()}.tmp`, fd = fs.openSync(temp, 'wx', 0o600)
  try { fs.writeFileSync(fd, JSON.stringify(state)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { fs.renameSync(temp, file); fs.chmodSync(file, 0o600) } catch (e) { try { fs.rmSync(temp, {force:true}) } catch {}; throw e }
}

export function reserveDailyBytes(file, day, amount, maxBytes) {
  const lock = `${file}.lock`
  let fd
  for (let i = 0; i < 500; i++) {
    try { fd = fs.openSync(lock, 'wx', 0o600); break } catch (e) { if (e.code !== 'EEXIST') throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10) }
  }
  if (fd === undefined) throw new Error('daily_lock_timeout')
  try {
    if (fs.existsSync(`${file}.corrupt-${day}`)) return 'daily_state_corrupt'
    let state = {}
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('invalid_daily_state') }
    catch (e) { if (e.code !== 'ENOENT') { try { fs.renameSync(file, `${file}.corrupt-${day}`) } catch {} ; return 'daily_state_corrupt' } }
    const entry = state[day] || { used: 0, reserved: 0 }
    if (entry.used + entry.reserved + amount > maxBytes) return false
    entry.reserved += amount
    state[day] = entry
    writeDailyState(file, state)
    return true
  } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }) }
}

export function recoverDailyReservations(file, day) {
  const lock = `${file}.lock`
  let fd
  for (let i=0;i<500;i++) { try { fd=fs.openSync(lock,'wx',0o600); break } catch(e) { if(e.code!=='EEXIST') throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10) } }
  if(fd===undefined) throw new Error('daily_lock_timeout')
  try {
    const state=JSON.parse(fs.readFileSync(file,'utf8'))
    if(state?.[day]) { state[day].reserved=0; writeDailyState(file,state) }
  } catch(e) { if(e.code!=='ENOENT') { try { fs.renameSync(file,`${file}.corrupt-${day}`) } catch {} } }
  finally { fs.closeSync(fd); fs.rmSync(lock,{force:true}) }
}

export function settleDailyBytes(file, day, reserved, actual) {
  const lock = `${file}.lock`
  let fd
  for (let i = 0; i < 500; i++) { try { fd = fs.openSync(lock, 'wx', 0o600); break } catch (e) { if (e.code !== 'EEXIST') throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10) } }
  if (fd === undefined) throw new Error('daily_lock_timeout')
  try {
    let state = {}; try { state = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { state = {} }
    const entry = state[day] || { used: 0, reserved: 0 }
    entry.reserved = Math.max(0, entry.reserved - reserved)
    entry.used += actual
    state[day] = entry
    writeDailyState(file, state)
  } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }) }
}

export function increaseDailyReservation(file, day, amount, maxBytes) {
  const lock = `${file}.lock`; let fd
  for (let i=0;i<500;i++) { try { fd=fs.openSync(lock,'wx',0o600); break } catch(e) { if(e.code!=='EEXIST') throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10) } }
  if(fd===undefined) throw new Error('daily_lock_timeout')
  try { let state={}; try{state=JSON.parse(fs.readFileSync(file,'utf8'))}catch{}; const entry=state[day]||{used:0,reserved:0}; if(entry.used+entry.reserved+amount>maxBytes)return false; entry.reserved+=amount; state[day]=entry; writeDailyState(file,state); return true }
  finally { fs.closeSync(fd); fs.rmSync(lock,{force:true}) }
}

export async function saveStreamExclusive({ root, parts, filename, source, maxBytes, reserveBytes = maxBytes, dailyFile, day, dailyMax }) {
  const dir = safeDirectory(root, parts, { create: true })
  let reserved = Math.min(maxBytes, Math.max(1, reserveBytes))
  const reservation=reserveDailyBytes(dailyFile, day, reserved, dailyMax)
  if (reservation !== true) return { skipped: reservation === 'daily_state_corrupt' ? reservation : 'daily_limit' }
  const temp = path.join(dir, `.media-${crypto.randomUUID()}.tmp`)
  let target = null, count = 0
  const hash = crypto.createHash('sha256')
  try {
    const handle = await fs.promises.open(temp, 'wx', 0o600)
    if (typeof source === 'function') source = await source()
    const { Transform } = await import('node:stream')
    const { pipeline } = await import('node:stream/promises')
    const meter = new Transform({ transform(chunk, enc, cb) { count += chunk.length; if (count > maxBytes) return cb(new Error('too_large')); if(count>reserved){const more=count-reserved;if(!increaseDailyReservation(dailyFile,day,more,dailyMax))return cb(new Error('daily_limit'));reserved+=more} hash.update(chunk); cb(null, chunk) } })
    await pipeline(source, meter, handle.createWriteStream())
    await handle.close()
    if (count === 0) throw new Error('empty_media')
    const ext=path.extname(filename), stem=filename.slice(0,-ext.length)
    for (let n = 0; n < 10000; n++) {
      const candidate = path.join(dir, n ? `${stem} (${n})${ext}` : filename)
      try { fs.linkSync(temp, candidate); target = candidate; break } catch (e) { if (e.code !== 'EEXIST') throw e }
    }
    if (!target) throw new Error('exclusive_create_failed')
    try { fs.rmSync(temp, { force: true }) } catch {}
    try { settleDailyBytes(dailyFile, day, reserved, count) } catch {}
    return { path: target, bytes: count, sha256: hash.digest('hex') }
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch {}
    if (!target) { try { settleDailyBytes(dailyFile, day, reserved, 0) } catch {} }
    if (error.message === 'too_large') return { skipped: 'too_large' }
    if (error.message === 'daily_limit') return { skipped: 'daily_limit' }
    throw error
  }
}
