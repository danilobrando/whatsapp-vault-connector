import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { mediaWhenEnabled, downloadStreamWithSocket, mediaAuditMetadata, mediaLogMetadata, cleanupMediaTemps, createMessageCoordinator, safeDirectory, reserveDailyBytes, settleDailyBytes, saveStreamExclusive, listAttachments, getAttachment, attachmentInfo, mediaCandidateType, recoverDailyReservations } from '../lib/media-store.mjs'

function sandbox(t) { const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wa-media-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true})); return dir }
const day='2026-12-04'

test('ac001 apagado sincrónico: no prepara ni escribe', t => {
  const root=sandbox(t); let called=false
  const result=mediaWhenEnabled(false,()=>{called=true;return Promise.resolve()})
  assert.equal(result,null); assert.equal(called,false); assert.equal(fs.readdirSync(root).length,0)
})

test('ac001 stream simulado usa solo el socket ya abierto del daemon', () => {
  const sock={updateMediaMessage(){return 'same socket'}}, msg={id:'fixture'}, logger={}
  let args
  const stream=downloadStreamWithSocket(msg,{sock,logger,downloadMediaMessage:(...got)=>{args=got;return 'stream'}})
  assert.equal(stream,'stream'); assert.equal(args[0],msg); assert.equal(args[1],'stream'); assert.equal(args[3].reuploadRequest,sock.updateMediaMessage)
})

test('ac002 cada componente rechaza symlink y creación exclusiva conserva el primer contenido', async t => {
  const root=sandbox(t); const outside=path.join(root,'outside'); fs.mkdirSync(outside)
  const inbox=path.join(root,'inbox'); fs.mkdirSync(inbox); fs.symlinkSync(outside,path.join(inbox,'adjuntos'))
  assert.throws(()=>safeDirectory(inbox,['adjuntos','Chat',day],{create:true}))
  fs.unlinkSync(path.join(inbox,'adjuntos'))
  const first=await saveStreamExclusive({root:inbox,parts:['adjuntos','Chat',day],filename:'a.pdf',source:Readable.from(['first']),maxBytes:100,dailyFile:path.join(root,'daily.json'),day,dailyMax:1000})
  const second=await saveStreamExclusive({root:inbox,parts:['adjuntos','Chat',day],filename:'a.pdf',source:Readable.from(['second']),maxBytes:100,dailyFile:path.join(root,'daily.json'),day,dailyMax:1000})
  assert.notEqual(first.path,second.path); assert.equal(fs.readFileSync(first.path,'utf8'),'first'); assert.equal(fs.readFileSync(second.path,'utf8'),'second')
  assert.equal(fs.statSync(first.path).mode & 0o777,0o600)
  assert.equal(fs.statSync(path.join(inbox,'adjuntos')).mode & 0o777,0o700)
})

test('ac003 persistent daily cap survives re-open and reserves atomically under concurrency', async t => {
  const root=sandbox(t), file=path.join(root,'daily.json')
  assert.equal(reserveDailyBytes(file,day,7,10),true)
  settleDailyBytes(file,day,7,7)
  const reopened=JSON.parse(fs.readFileSync(file,'utf8')); assert.equal(reopened[day].used,7)
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  const outcomes=await Promise.all(Array.from({length:8},()=>new Promise(resolve=>setImmediate(()=>resolve(reserveDailyBytes(file,'2026-12-05',2,6))))))
  assert.equal(outcomes.filter(Boolean).length,3)
})

test('ac003 corrupt quota state is quarantined and reservations recover without lowering used', t => {
  const root=sandbox(t), file=path.join(root,'daily.json')
  fs.writeFileSync(file,'{broken')
  assert.equal(reserveDailyBytes(file,day,1,100),'daily_state_corrupt')
  assert.ok(fs.existsSync(`${file}.corrupt-${day}`))
  assert.equal(reserveDailyBytes(file,day,1,100),'daily_state_corrupt')
  fs.writeFileSync(file,JSON.stringify({[day]:{used:9,reserved:4}}))
  recoverDailyReservations(file,day)
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8'))[day],{used:9,reserved:0})
})

test('ac003 real stream exceeding file cap is cut and never installed', async t => {
  const root=sandbox(t), inbox=path.join(root,'inbox'); fs.mkdirSync(inbox)
  const result=await saveStreamExclusive({root:inbox,parts:['adjuntos','Chat',day],filename:'oversize.pdf',source:Readable.from(['12345','67890']),maxBytes:7,dailyFile:path.join(root,'daily.json'),day,dailyMax:100})
  assert.deepEqual(result,{skipped:'too_large'}); assert.deepEqual(fs.readdirSync(path.join(inbox,'adjuntos','Chat',day)),[])
})

test('ac003 real stream that overruns its reserved daily balance is cut', async t => {
  const root=sandbox(t), inbox=path.join(root,'inbox'); fs.mkdirSync(inbox)
  const result=await saveStreamExclusive({root:inbox,parts:['adjuntos','Chat',day],filename:'daily.pdf',source:Readable.from(['123','456']),maxBytes:10,reserveBytes:2,dailyFile:path.join(root,'daily.json'),day,dailyMax:5})
  assert.deepEqual(result,{skipped:'daily_limit'}); assert.deepEqual(fs.readdirSync(path.join(inbox,'adjuntos','Chat',day)),[])
})

test('ac003 reservations serialize upsert/history duplicates and preserve per-chat arrival order', async () => {
  const q=createMessageCoordinator(), out=[]
  assert.equal(q.reserve('chat','same'),true); assert.equal(q.reserve('chat','same'),false)
  let release
  const first=q.enqueue('chat',()=>new Promise(r=>{release=()=>{out.push('first');r()}}))
  const second=q.enqueue('chat',()=>{out.push('second')})
  await new Promise(r=>setImmediate(r)); assert.deepEqual(out,[]); release(); await Promise.all([first,second]); assert.deepEqual(out,['first','second'])
})

test('ac005 MCP inventory rejects linked components and resolves IDs past item 200', t => {
  const root=sandbox(t), base=path.join(root,'adjuntos'); fs.mkdirSync(base)
  for(let i=0;i<205;i++){const d=path.join(base,`chat${String(i).padStart(3,'0')}`,day);fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,`f${i}.pdf`),'x')}
  const rows=listAttachments(root,{limit:1000}); assert.equal(rows.length,205)
  const late=rows[204]; assert.ok(getAttachment(root,late.id)); assert.equal(getAttachment(root,'/etc/passwd'),null)
  assert.deepEqual(Object.keys(rows[0]).sort(),['bytes','chat','date','filename','id','kind','mime','path_relativo'].sort())
  const outside=path.join(root,'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside,'secret.pdf'),'secret')
  fs.symlinkSync(outside,path.join(base,'linked'))
  assert.equal(listAttachments(root,{limit:1000}).length,205)
})

test('ac005 MCP rechaza symlinks en chat y fecha antes de recorrer', t => {
  const root=sandbox(t), base=path.join(root,'adjuntos'), outside=path.join(root,'outside'); fs.mkdirSync(base); fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside,'leak.pdf'),'secret')
  fs.symlinkSync(outside,path.join(base,'linked-chat'))
  fs.mkdirSync(path.join(base,'Chat'))
  fs.symlinkSync(outside,path.join(base,'Chat',day))
  assert.deepEqual(listAttachments(root),[])
})

test('ac006 media audit and log metadata whitelist excludes identifiers and filenames', () => {
  const audit=mediaAuditMetadata({type:'document',size:12,chatType:'group',chatHash:'abcdef012345',jid:'secret@g.us',filename:'secret.pdf',text:'private',sha256:'abc'})
  const logs=mediaLogMetadata('upsert:notify','document')
  assert.deepEqual(Object.keys(audit).sort(),['chatHash','chatType','sha256','size','type'].sort())
  assert.deepEqual(logs,{source:'upsert:notify',kind:'document'})
})

test('ac007 startup sweep removes only owned media temps and contains rm failures', t => {
  const root=sandbox(t), dir=path.join(root,'adjuntos','Chat',day); fs.mkdirSync(dir,{recursive:true})
  const temp=path.join(dir,'.media-123e4567-e89b-12d3-a456-426614174000.tmp'), keep=path.join(dir,'keep.tmp')
  fs.writeFileSync(temp,'temp'); fs.writeFileSync(keep,'keep')
  cleanupMediaTemps(root,{remove:(file,opts)=>{if(path.basename(file)===path.basename(temp))throw Object.assign(new Error('blocked'),{name:'Error'}); return fs.rmSync(file,opts)}})
  assert.equal(fs.existsSync(temp),true); assert.equal(fs.existsSync(keep),true)
  cleanupMediaTemps(root)
  assert.equal(fs.existsSync(temp),false); assert.equal(fs.existsSync(keep),true)
})

test('ac004 CLI persists validated limits and skill frontmatter parses before its instructions', t => {
  const root=sandbox(t), script=path.join(root,'wa-fix.py')
  fs.copyFileSync(new URL('../wa-fix.py',import.meta.url),script)
  const run=(...args)=>spawnSync('python3',[script,'config',...args],{encoding:'utf8'})
  const saved=run('--save-media','on','--media-max-mb','18','--media-daily-mb','720')
  assert.equal(saved.status,0,saved.stderr)
  let cfg=JSON.parse(fs.readFileSync(path.join(root,'.media_config.json'),'utf8'))
  assert.deepEqual(cfg,{mediaDailyMb:720,mediaMaxMb:18,saveMedia:true})
  assert.equal(fs.statSync(path.join(root,'.media_config.json')).mode & 0o777,0o600)
  const invalid=run('--media-max-mb','0'); assert.equal(invalid.status,2)
  const untouched=JSON.parse(fs.readFileSync(path.join(root,'.media_config.json'),'utf8')); assert.deepEqual(untouched,cfg)
  const skill=fs.readFileSync(new URL('../../skills/whatsapp-connector/SKILL.md',import.meta.url),'utf8')
  const lines=skill.split(/\r?\n/), bounds=lines.flatMap((line,index)=>line.trim()==='---'?[index]:[])
  assert.equal(bounds[0],0); assert.ok(bounds[1]>1); assert.ok(lines.slice(1,bounds[1]).includes('name: whatsapp-connector'))
  assert.ok(lines.indexOf('## Incoming attachments')>bounds[1])
  assert.match(skill,/explicit yes/i)
})

test('ac001 real voice-note mimetype with codec parameter is accepted (celda 4-dic)', () => {
  const v=attachmentInfo({message:{audioMessage:{ptt:true,mimetype:'audio/ogg; codecs=opus',fileLength:9}}})
  assert.equal(v?.kind,'voice'); assert.equal(v.mime,'audio/ogg'); assert.equal(v.ext,'.ogg')
  assert.equal(attachmentInfo({message:{imageMessage:{mimetype:'image/jpeg; charset=binary',fileLength:3}}})?.kind,'image')
  assert.equal(attachmentInfo({message:{audioMessage:{ptt:false,mimetype:'audio/mpeg'}}}),null)
  assert.equal(attachmentInfo({message:{videoMessage:{mimetype:'video/mp4'}}}),null)
})

test('ac001 unsupported media is audited as skipped, never silent', () => {
  const src=fs.readFileSync(new URL('../daemon.mjs', import.meta.url),'utf8')
  assert.match(src,/mediaCandidate && mediaEnabled\(\)[\s\S]{0,600}reason: 'unsupported'/)
  assert.equal(mediaCandidateType({videoMessage:{}}),'video'); assert.equal(mediaCandidateType({audioMessage:{ptt:false}}),'audio'); assert.equal(mediaCandidateType({stickerMessage:{}}),'sticker')
})

test('ac005 inventory reports office documents with their real MIME', t => {
  const root=sandbox(t); const d=path.join(root,'adjuntos','Chat',day); fs.mkdirSync(d,{recursive:true,mode:0o700}); fs.writeFileSync(path.join(d,'a.docx'),'x',{mode:0o600})
  const rows=listAttachments(root,{})
  const items=Array.isArray(rows)?rows:(rows.items||rows.attachments||[])
  assert.equal(items[0]?.mime,'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
})

test('ac001 installer and updater ship every lib module the daemon and MCP import (celda 5-dic)', () => {
  const read=(rel)=>fs.readFileSync(new URL(rel, import.meta.url),'utf8')
  const imported=new Set()
  for (const [rel,prefix] of [['../daemon.mjs','./lib/'],['../mcp/mcp-server.mjs','../lib/']]) {
    for (const m of read(rel).matchAll(/import\(\s*'(\.{1,2}\/lib\/[^']+)'\s*\)|from\s+'(\.{1,2}\/lib\/[^']+)'/g)) imported.add('lib/'+(m[1]||m[2]).split('/lib/')[1])
  }
  assert.ok(imported.has('lib/media-store.mjs'))
  const update=read('../../update.sh'), install=read('../../install.sh')
  for (const mod of imported) {
    assert.ok(update.includes('atomic_copy "$TXN_DIR/payload/'+mod+'"'),`update.sh does not install ${mod}`)
    assert.ok(install.includes('$PKG_DIR/scripts/'+mod),`install.sh does not install ${mod}`)
  }
})

test('ac006 stays explicitly pending until Mac and phone evidence exists', t => {
  const evidence=JSON.parse(fs.readFileSync(new URL('./fixtures/wa-guardar-adjuntos/mac.json',import.meta.url),'utf8'))
  assert.equal(evidence.status,'complete','AC-006 pendiente: falta ejecutar la celda Mac/teléfono')
})

test('mutantes ejecutables alteran una copia real y rompen la conducta esperada', async t => {
  const source=fs.readFileSync(new URL('../lib/media-store.mjs',import.meta.url),'utf8')
  const cases=[
    ['disabled sync gate','return enabled ? prepare() : null','return prepare()',`const {mediaWhenEnabled}=await import(process.argv[3]);let called=false;const got=mediaWhenEnabled(false,()=>{called=true;return Promise.resolve()});if(called||got!==null)throw Error('disabled path ran')`],
    ['reject symlink','if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(\'unsafe_path\')','if (false) throw new Error(\'unsafe_path\')',`const fs=await import('node:fs'); const root=process.argv[2]; const p=root+'/link'; fs.mkdirSync(root); fs.mkdirSync(root+'/out'); fs.symlinkSync(root+'/out',p); const {safeDirectory}=await import(process.argv[3]); let rejected=false;try{safeDirectory(root,['link'])}catch{rejected=true}if(!rejected)throw Error('symlink accepted')`],
    ['exclusive collision','fs.linkSync(temp, candidate)','fs.renameSync(temp, candidate)',`const fs=await import('node:fs'); const path=await import('node:path'); const {Readable}=await import('node:stream'); const {saveStreamExclusive}=await import(process.argv[3]); const root=process.argv[2]; fs.mkdirSync(root); const common={root,parts:['a','b','c'],filename:'x',source:Readable.from(['new']),maxBytes:100,dailyFile:path.join(root,'daily'),day:'d',dailyMax:1000}; await saveStreamExclusive({...common,source:Readable.from(['old'])}); await saveStreamExclusive(common); if(fs.readFileSync(path.join(root,'a/b/c/x'),'utf8')!=='old') throw Error('overwrote');`],
    ['daily reservation','if (entry.used + entry.reserved + amount > maxBytes) return false','if (entry.used + entry.reserved + amount > maxBytes) return true',`const fs=await import('node:fs'); const {reserveDailyBytes}=await import(process.argv[3]); const f=process.argv[2]; fs.writeFileSync(f,JSON.stringify({d:{used:8,reserved:0}})); if(reserveDailyBytes(f,'d',3,10)) throw Error('reservation exceeded daily limit');`],
    ['file stream cap',"if (count > maxBytes) return cb(new Error('too_large'))","if (false) return cb(new Error('too_large'))",`const fs=await import('node:fs');const path=await import('node:path');const {Readable}=await import('node:stream');const {saveStreamExclusive}=await import(process.argv[3]);const root=process.argv[2];fs.mkdirSync(root);const r=await saveStreamExclusive({root,parts:['a','b','c'],filename:'x.pdf',source:Readable.from(['12345']),maxBytes:3,dailyFile:path.join(root,'d'),day:'d',dailyMax:100});if(r.skipped!=='too_large')throw Error('stream was not cut')`],
    ['daily flow cap',"if(!increaseDailyReservation(dailyFile,day,more,dailyMax))return cb(new Error('daily_limit'))","if(false)return cb(new Error('daily_limit'))",`const fs=await import('node:fs');const path=await import('node:path');const {Readable}=await import('node:stream');const {saveStreamExclusive}=await import(process.argv[3]);const root=process.argv[2];fs.mkdirSync(root);const r=await saveStreamExclusive({root,parts:['a','b','c'],filename:'x.pdf',source:Readable.from(['123','456']),maxBytes:10,reserveBytes:2,dailyFile:path.join(root,'d'),day:'d',dailyMax:5});if(r.skipped!=='daily_limit')throw Error('daily flow was not cut')`],
    ['duplicate reservation','if (ids.has(key)) return false; ids.add(key); return true','ids.add(key); return true',`const {createMessageCoordinator}=await import(process.argv[3]);const q=createMessageCoordinator();if(!q.reserve('j','id')||q.reserve('j','id'))throw Error('duplicate accepted')`],
    ['per-chat order','const before = queues.get(jid) || Promise.resolve(); const next = before.then(work);','const before = Promise.resolve(); const next = before.then(work);',`const {createMessageCoordinator}=await import(process.argv[3]);const q=createMessageCoordinator(),out=[];let release;const a=q.enqueue('j',()=>new Promise(r=>release=()=>{out.push('a');r()}));const b=q.enqueue('j',()=>out.push('b'));await new Promise(r=>setImmediate(r));release();await Promise.all([a,b]);if(out.join(',')!=='a,b')throw Error('order changed')`],
    ['get beyond 200','listAttachments(root, { limit: Number.MAX_SAFE_INTEGER })','listAttachments(root, { limit: 200 })',`const fs=await import('node:fs');const path=await import('node:path');const crypto=await import('node:crypto');const {getAttachment}=await import(process.argv[3]);const root=process.argv[2];fs.mkdirSync(root);for(let i=0;i<201;i++){let d=path.join(root,'adjuntos','c'+String(i).padStart(3,'0'),'2026-12-04');fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,'x.pdf'),'x')}const rel='adjuntos/c200/2026-12-04/x.pdf',id=crypto.createHash('sha256').update(rel).digest('hex').slice(0,24);if(!getAttachment(root,id))throw Error('late id missing')`],
    ['voice codec parameter',"return String(v || '').split(';')[0].trim().toLowerCase()","return String(v || '').toLowerCase()",`const {attachmentInfo}=await import(process.argv[3]);if(attachmentInfo({message:{audioMessage:{ptt:true,mimetype:'audio/ogg; codecs=opus'}}})?.kind!=='voice')throw Error('real voice note dropped')`],
    ['office MIME in inventory',"'.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',","",`const fs=await import('node:fs');const path=await import('node:path');const {listAttachments}=await import(process.argv[3]);const root=process.argv[2];const d=path.join(root,'adjuntos','c','2026-12-04');fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,'a.docx'),'x');const r=listAttachments(root,{});const it=(Array.isArray(r)?r:(r.items||r.attachments||[]))[0];if(it?.mime==='application/octet-stream')throw Error('docx mime lost')`],
    ['audit whitelist',"const allowed = ['type', 'size', 'chatType', 'chatHash', 'sha256', 'reason', 'errorClass']","const allowed = Object.keys(fields)",`const {mediaAuditMetadata}=await import(process.argv[3]);const out=mediaAuditMetadata({type:'document',jid:'private@g.us',filename:'secret.pdf'});if(out.jid||out.filename)throw Error('private fields leaked')`],
  ]
  for(const [name,needle,replacement,probe] of cases){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wa-mutant-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
    const copy=path.join(dir,'media-store.mjs'), tmp=path.join(dir,'probe')
    assert.ok(source.includes(needle),`mutation target missing: ${name}`)
    let changed=source.replace(needle,replacement)
    if(name==='reject symlink') changed=changed.replace("if (real !== current || !real.startsWith(root + path.sep)) throw new Error('unsafe_path')",'if (false) throw new Error(\'unsafe_path\')')
    fs.writeFileSync(copy,changed)
    const script=path.join(dir,'probe.mjs'); fs.writeFileSync(script,probe)
    const {spawnSync}=await import('node:child_process'); const run=spawnSync(process.execPath,[script,tmp,copy],{encoding:'utf8'})
    assert.notEqual(run.status,0,`mutante no detectado: ${name}`)
    console.log(`mutante real ${name}: FALLO esperado detectado`)
  }
})
