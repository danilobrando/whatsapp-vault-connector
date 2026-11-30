/** Resolve the Baileys API used by this connector across the 6.7 and 6.17 export shapes. */
export function resolveBaileys(namespace) {
  const fallback = namespace?.default
  const read = (name) => namespace?.[name] ?? fallback?.[name] ?? fallback?.default?.[name] ?? fallback?.default?.default?.[name]
  const makeWASocket = namespace?.makeWASocket
    ?? (typeof fallback === 'function' ? fallback : undefined)
    ?? (typeof fallback?.makeWASocket === 'function' ? fallback.makeWASocket : undefined)
    ?? (typeof fallback?.default === 'function' ? fallback.default : undefined)
    ?? (typeof fallback?.default?.default === 'function' ? fallback.default.default : undefined)

  const resolved = {
    makeWASocket,
    useMultiFileAuthState: read('useMultiFileAuthState'),
    fetchLatestBaileysVersion: read('fetchLatestBaileysVersion'),
    DisconnectReason: read('DisconnectReason'),
    isJidGroup: read('isJidGroup'),
    isJidStatusBroadcast: read('isJidStatusBroadcast'),
    isJidNewsletter: read('isJidNewsletter'),
    downloadMediaMessage: read('downloadMediaMessage'),
  }

  for (const name of ['makeWASocket', 'useMultiFileAuthState', 'fetchLatestBaileysVersion', 'isJidGroup', 'isJidStatusBroadcast']) {
    if (typeof resolved[name] !== 'function') {
      throw new Error(`Baileys ${name} export not found — incompatible version?`)
    }
  }
  if (!resolved.DisconnectReason || typeof resolved.DisconnectReason !== 'object') {
    throw new Error('Baileys DisconnectReason export not found — incompatible version?')
  }
  return resolved
}
