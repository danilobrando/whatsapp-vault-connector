import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

function snapshotAuthDirectory(authDir, destination) {
  fs.mkdirSync(destination, { recursive: false, mode: 0o700 })
  try {
    // Exclude before copying credentials; tmutil is optional on non-Mac hosts.
    spawnSync('tmutil', ['addexclusion', destination], { stdio: 'ignore', timeout: 5000 })
    for (const entry of fs.readdirSync(authDir, { withFileTypes: true })) {
      fs.cpSync(path.join(authDir, entry.name), path.join(destination, entry.name), { recursive: true, errorOnExist: true })
    }
    const protectModes = (dir) => {
      fs.chmodSync(dir, 0o700)
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const item = path.join(dir, entry.name)
        if (entry.isDirectory()) protectModes(item)
        else if (!entry.isSymbolicLink()) fs.chmodSync(item, 0o600)
      }
    }
    protectModes(destination)
  } catch (err) {
    fs.rmSync(destination, { recursive: true, force: true })
    throw err
  }
}

export function ensureAuthVersionBackup({ authDir, version, logger = console, previousVersion = '', writeVersion = true, forceBackup = false }) {
  const root = path.dirname(authDir)
  const versionFile = path.join(authDir, '.baileys-version')
  const hasCreds = fs.existsSync(path.join(authDir, 'creds.json'))
  const metadataExists = fs.existsSync(versionFile)
  const previous = metadataExists ? fs.readFileSync(versionFile, 'utf8').trim() : previousVersion
  const needsBackup = forceBackup || (metadataExists && previous !== version) || (!metadataExists && hasCreds)
  if (needsBackup) {
    const previousLabel = (previous || 'desconocida').replace(/[^0-9A-Za-z.+-]/g, '_')
    const stamp = new Date().toISOString().replace(/\D/g, '')
    const backup = path.join(root, `baileys_auth_backup_${previousLabel}_${stamp}`)
    snapshotAuthDirectory(authDir, backup)
    // Prune only after a complete copy; retain the latest for every origin.
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const old = path.join(root, entry.name)
      if (entry.isDirectory() && entry.name.startsWith(`baileys_auth_backup_${previousLabel}_`) && old !== backup) {
        fs.rmSync(old, { recursive: true, force: true })
      }
    }
    logger.warn({ backup, previousVersion: previousLabel, loadedVersion: version }, 'Backed up WhatsApp credentials before Baileys version change')
  }
  if (writeVersion && (!metadataExists || previous !== version)) {
    const temp = `${versionFile}.tmp-${process.pid}`
    fs.writeFileSync(temp, `${version}\n`, { mode: 0o600 })
    fs.renameSync(temp, versionFile)
    fs.chmodSync(versionFile, 0o600)
  }
}

