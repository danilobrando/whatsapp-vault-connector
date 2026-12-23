import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const COPY_FILES = [
  'daemon.mjs', 'sync.mjs', 'send.mjs', 'send-document.mjs',
  'download_wa_photo.mjs', 'atomic-auth-state.mjs', 'wa-fix.py', 'wa-watchdog.sh',
  'run-daemon.sh', 'package.json', 'package-lock.json', 'lib/baileys-compat.mjs', 'lib/auth-version-backup.mjs', 'lib/human-send.mjs',
  'mcp/mcp-server.mjs', 'mcp/package.json', 'mcp/package-lock.json',
]

const escapeXml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const plist = (scriptsDir, env = {}) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>WorkingDirectory</key><string>${escapeXml(scriptsDir)}</string><key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) => `<key>${key}</key><string>${escapeXml(value)}</string>`).join('')}</dict></dict></plist>\n`

function putStub(bin, name) {
  const file = path.join(bin, name)
  let body = '#!/bin/sh\nprintf "%s %s\\n" "${0##*/}" "$*" >> "$STUB_LOG"\n'
  if (name === 'npm') body += 'if [ "${STUB_NPM_FAIL:-0}" = 1 ]; then exit 1; fi\nif [ "${STUB_NPM_EMIT_OUTPUT:-0}" = 1 ]; then printf "synthetic npm stdout\\n"; fi\nif [ "${1:-}" = ci ] || [ "${1:-}" = install ]; then version="$(node -e "const l=require(process.cwd()+\'/package-lock.json\'); process.stdout.write(l.packages?.[\'node_modules/@whiskeysockets/baileys\']?.version||\'\')")"; if [ -n "${STUB_NPM_VERSION_LOG:-}" ]; then printf "%s\\n" "$version" >> "$STUB_NPM_VERSION_LOG"; fi; mkdir -p node_modules; printf "synthetic dependency install\\n" > node_modules/.stub-installed; if [ -n "$version" ]; then mkdir -p node_modules/@whiskeysockets/baileys; printf \'{"version":"%s"}\\n\' "$version" > node_modules/@whiskeysockets/baileys/package.json; fi; case "$PWD" in */mcp|*/stage-mcp) mkdir -p node_modules/@modelcontextprotocol/sdk; printf \'{\\"version\\":\\"1.32.2\\"}\\n\' > node_modules/@modelcontextprotocol/sdk/package.json ;; esac; fi\n'
  if (name === 'cp') body += 'for arg in "$@"; do case "$arg" in *"${STUB_CP_FAIL_MATCH:-never}"*) if [ -n "${STUB_CP_FAIL_MATCH:-}" ] && { [ "${STUB_CP_FAIL_ALWAYS:-0}" = 1 ] || grep -q "launchctl unload" "$STUB_LOG"; }; then printf "cp injected failure\\n" >> "$STUB_LOG"; exit 1; fi ;; esac; done\nexec /bin/cp "$@"\n'
  else if (name === 'sleep') body += 'if [ "${STUB_DAEMON_NEVER_START:-0}" != 1 ] && [ -n "${STUB_HEARTBEAT_FILE:-}" ] && grep -q "launchctl load .*daemon\\.plist" "$STUB_LOG"; then if [ -n "${STUB_HEARTBEAT_STATE:-}" ]; then printf \'{"pid":%s,"connected":false,"state":"%s"}\\n\' "$PPID" "$STUB_HEARTBEAT_STATE" > "$STUB_HEARTBEAT_FILE"; else printf \'{"pid":%s}\\n\' "$PPID" > "$STUB_HEARTBEAT_FILE"; fi; fi\nexit 0\n'
  else body += 'exit 0\n'
  fs.writeFileSync(file, body, { mode: 0o755 })
}

export function createUpdateFixture({ mcp = 'false', installedBaileysVersion = '6.7.24', installedConnectorVersion = '3.0.1', vaultName = 'vault' } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 's3-0963-update-'))
  const home = path.join(temp, 'home')
  const source = path.join(temp, 'package')
  const scriptsDir = path.join(home, vaultName, 'connectors', 'whatsapp')
  const agents = path.join(home, 'Library', 'LaunchAgents')
  const stubBin = path.join(temp, 'bin')
  const log = path.join(temp, 'stub.log')
  const installScript = path.join(scriptsDir, 'update.sh')
  fs.mkdirSync(path.join(source, 'scripts', 'lib'), { recursive: true })
  fs.mkdirSync(path.join(source, 'templates'), { recursive: true })
  fs.mkdirSync(scriptsDir, { recursive: true })
  fs.mkdirSync(agents, { recursive: true })
  fs.mkdirSync(stubBin, { recursive: true })

  for (const file of ['README.md', 'update.sh']) fs.copyFileSync(path.join(ROOT, file), path.join(source, file))
  for (const name of fs.readdirSync(path.join(ROOT, 'templates'))) {
    fs.copyFileSync(path.join(ROOT, 'templates', name), path.join(source, 'templates', name))
  }
  for (const file of COPY_FILES) {
    const target = path.join(source, 'scripts', file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(ROOT, 'scripts', file), target)
  }

  const daemonLabel = 'com.test.s3-0963.daemon'
  const watchdogLabel = 'com.test.s3-0963.watchdog'
  fs.writeFileSync(path.join(agents, `${daemonLabel}.plist`), plist(scriptsDir, {
    WA_SENDER_NAME: 'Synthetic Test', WA_TZ: 'America/Bogota', WA_INBOX_SUFFIX: ' (Test)',
  }))
  fs.writeFileSync(path.join(agents, `${watchdogLabel}.plist`), plist(scriptsDir, {
    ALERT_EMAIL: 'synthetic@example.invalid', WA_ALERT_COMMAND: '', WA_MAIL_SENDER: '',
  }))
  fs.writeFileSync(installScript, fs.readFileSync(path.join(ROOT, 'update.sh')))
  fs.chmodSync(installScript, 0o755)
  fs.writeFileSync(path.join(scriptsDir, '.mcp-enabled'), `${mcp}\n`)
  fs.writeFileSync(path.join(scriptsDir, 'package-lock.json'), '{"old-lock":true}\n')
  fs.writeFileSync(path.join(scriptsDir, 'package.json'), `{"name":"old-install","version":"${installedConnectorVersion}"}\n`)
  fs.mkdirSync(path.join(scriptsDir, 'node_modules/@whiskeysockets/baileys'), { recursive: true })
  fs.writeFileSync(path.join(scriptsDir, 'node_modules/@whiskeysockets/baileys/package.json'), `{"version":"${installedBaileysVersion}"}\n`)
  fs.writeFileSync(path.join(scriptsDir, 'node_modules/old-module.txt'), 'old dependencies stay until commit\n')
  fs.writeFileSync(path.join(scriptsDir, 'node_modules/.keep'), 'original live node_modules\n')
  if (mcp === 'true') {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claude/whatsapp-mcp.sh'), `# legacy MCP launcher (2.x form)\ncd "${scriptsDir}" && exec node mcp-server.mjs\n`)
    fs.writeFileSync(path.join(home, '.mcp.json'), `${JSON.stringify({ mcpServers: { other: { command: 'keep-me' }, whatsapp: { command: 'bash', args: [path.join(home, '.claude/whatsapp-mcp.sh')] } } })}\n`)
  }

  const auth = path.join(scriptsDir, 'baileys_auth')
  fs.mkdirSync(path.join(auth, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(auth, 'creds.json'), '{"synthetic":"S3-0963-auth-only","registered":true}\n')
  fs.writeFileSync(path.join(auth, 'nested', 'app-state.json'), 'synthetic-app-state-bytes\n')
  fs.writeFileSync(path.join(auth, 'nested', 'pre-key-1.json'), 'synthetic-pre-key-bytes\n')

  for (const name of ['launchctl', 'npm', 'git', 'sleep', 'cp', 'tmutil']) putStub(stubBin, name)
  fs.writeFileSync(log, '')
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${stubBin}:${process.env.PATH}`,
    STUB_LOG: log,
    STUB_NPM_VERSION_LOG: path.join(temp, 'npm-versions.log'),
    STUB_HEARTBEAT_FILE: path.join(scriptsDir, '.daemon_heartbeat'),
    WA_UPDATE_HEALTH_SECONDS: '2',
    WA_SOCKET_PATH: path.join(temp, 'daemon.sock'),
    WA_LEGACY_SOCKET_PATH: path.join(temp, 'legacy.sock'),
    WHATSAPP_DAEMON_LABEL: daemonLabel,
    WHATSAPP_WATCHDOG_LABEL: watchdogLabel,
  }
  return { temp, home, source, scriptsDir, stubBin, log, installScript, auth, daemonLabel, watchdogLabel, env }
}

export function assertIsolatedDoubles(fixture) {
  for (const name of ['launchctl', 'npm', 'git', 'sleep', 'cp', 'tmutil']) {
    const found = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { env: fixture.env, encoding: 'utf8' })
    if (found.status !== 0 || found.stdout.trim() !== path.join(fixture.stubBin, name)) {
      throw new Error(`isolation preflight: ${name} double missing from PATH; update.sh was not run`)
    }
  }
}

export function runUpdate(fixture, extra = []) {
  assertIsolatedDoubles(fixture)
  return spawnSync('/bin/bash', [fixture.installScript, ...extra], { env: fixture.env, encoding: 'utf8', input: '', timeout: 30000 })
}

export function snapshotFiles(root) {
  const result = new Map()
  function walk(dir, base = dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, base)
      else if (entry.isFile()) result.set(path.relative(base, full), fs.readFileSync(full))
    }
  }
  walk(root)
  return [...result.entries()].sort(([a], [b]) => a.localeCompare(b))
}

export function cleanupFixture(fixture) {
  fs.rmSync(fixture.temp, { recursive: true, force: true })
}
