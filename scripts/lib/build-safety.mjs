import fs from 'fs'
import path from 'path'

const RUNTIME_PATHS = [
  'baileys_auth', 'baileys_store.json', '.message_store.json', '.daemon_state.json',
  '.daemon.lock', '.daemon_heartbeat', '.run', '.pair', '.wa-health.jsonl',
  '.wa-alert-state', '.wa-mute', '.wa-watchdog-last-run', '.wa-woke-at', 'logs',
]

/** Refuse to package from a source tree containing any live connector state. */
export function assertNoRuntimeState(scriptsDir) {
  const present = RUNTIME_PATHS
    .map((name) => path.join(scriptsDir, name))
    .filter((target) => fs.existsSync(target))
  if (present.length) {
    throw new Error(`Refusing to build from a source tree containing runtime state:\n${present.join('\n')}`)
  }
}
