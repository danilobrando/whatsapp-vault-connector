/**
 * whatsapp-vault-connector
 * Copyright (c) 2026 Danny Bravo
 * MIT License — see LICENSE
 * https://github.com/danilobrando/whatsapp-vault-connector
 */

const baileys = await import('@whiskeysockets/baileys')
let resolveBaileys
try {
  ;({ resolveBaileys } = await import('./lib/baileys-compat.mjs'))
} catch (err) {
  if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err
  resolveBaileys = (namespace) => {
    const fallback = namespace?.default
    const read = (name) => namespace?.[name] ?? fallback?.[name] ?? fallback?.default?.[name]
    const resolved = {
      makeWASocket: namespace?.makeWASocket ?? (typeof fallback === 'function' ? fallback : fallback?.makeWASocket),
      useMultiFileAuthState: read('useMultiFileAuthState'),
      downloadMediaMessage: read('downloadMediaMessage'),
    }
    for (const name of Object.keys(resolved)) if (typeof resolved[name] !== 'function') throw new Error(`Baileys ${name} export not found — incompatible version?`)
    return resolved
  }
}
const { makeWASocket, useMultiFileAuthState, downloadMediaMessage } = resolveBaileys(baileys)
import pino from 'pino'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dir = path.dirname(fileURLToPath(import.meta.url))
const AUTH_DIR = path.join(__dir, 'baileys_auth')
const STORE_FILE = path.join(__dir, 'baileys_store.json')
const OUTPUT = process.argv[3] || '/tmp/wa-photo.jpg'

const store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
const jid = process.argv[2]
if (!jid) { console.error('Usage: node download_wa_photo.mjs <jid> [output.jpg]'); process.exit(1) }
const msgs = store.messages[jid] || []

const imgMsg = msgs.find(m => m.message?.imageMessage)
if (!imgMsg) { console.error('No image found'); process.exit(1) }

console.log('Found image, connecting to download...')

const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
const sock = makeWASocket({
  auth: state,
  logger: pino({ level: 'silent' }),
  printQRInTerminal: false,
  markOnlineOnConnect: false,
})

sock.ev.on('creds.update', saveCreds)

sock.ev.on('connection.update', async ({ connection }) => {
  if (connection === 'open') {
    try {
      const buffer = await downloadMediaMessage(imgMsg, 'buffer', {}, {
        logger: pino({ level: 'silent' }),
        reuploadRequest: sock.updateMediaMessage,
      })
      fs.writeFileSync(OUTPUT, buffer)
      console.log('Photo saved: ' + OUTPUT + ' (' + buffer.length + ' bytes)')
    } catch (err) {
      console.error('Download failed:', err.message)
    }
    process.exit(0)
  }
})

setTimeout(() => { console.error('Timeout'); process.exit(1) }, 30000)
