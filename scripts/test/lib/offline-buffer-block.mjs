// The guard lives inline in daemon.mjs and adapter.mjs (like wa-web-version), so
// no updater, old or new, can ship the daemon without it. Tests run that block.
import fs from 'node:fs'
const read = (rel) => {
  const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
  const m = /^\/\/ >>> offline-buffer\n([\s\S]*?)^\/\/ <<< offline-buffer$/m.exec(src)
  if (!m) throw new Error(`no offline-buffer block in ${rel}`)
  return m[1]
}
export const daemonSource = fs.readFileSync(new URL('../../daemon.mjs', import.meta.url), 'utf8')
export const adapterSource = fs.readFileSync(new URL('../../win/lib/adapter.mjs', import.meta.url), 'utf8')
export const daemonBlock = read('../../daemon.mjs')
export const adapterBlock = read('../../win/lib/adapter.mjs')
export const { protectOfflineBuffer, bufferCapMs } = new Function(
  `${daemonBlock}\nreturn { protectOfflineBuffer, bufferCapMs }`)()
