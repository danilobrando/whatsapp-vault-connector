#!/bin/bash
# whatsapp-vault-connector
# Copyright (c) 2026 Danny Bravo
# MIT License — see LICENSE
# https://github.com/danilobrando/whatsapp-vault-connector

# whatsapp-vault-connector installer for Obsidian / second-brain vaults.
# Re-runs protect existing credentials; use update.sh for transactional updates.
#
# What it does:
#  1. Asks for: vault root, sender name shown in vault, timezone.
#  2. Substitutes paths into plist + launcher + skill templates.
#  3. Copies scripts, templates and updater into <vault>/connectors/whatsapp/.
#  4. Runs `npm ci` for the selected Baileys/MCP dependency set.
#  5. Installs the launchd plists (daemon + watchdog) into ~/Library/LaunchAgents.
#  6. Installs the MCP launcher into ~/.claude/whatsapp-mcp.sh.
#  7. Installs the whatsapp-recovery skill into ~/.claude/skills/ — unless the
#     Claude Code plugin already provides one, in which case that copy wins.
#  8. Registers the MCP server in .mcp.json (vault-local or global).
#  9. Optionally adds the session-start hook to ~/.claude/settings.json.
# 10. Starts QR pairing (you scan with your phone).
# 11. Loads the launchd jobs.
# 12. Runs wa-fix doctor to verify.
#
# Labels default to com.whatsapp-connector.{daemon,watchdog}. Override with
# WHATSAPP_DAEMON_LABEL and WHATSAPP_WATCHDOG_LABEL env vars if you need to
# run multiple installs on the same machine.

set -e
set -u

ALLOW_BAILEYS_DOWNGRADE=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --allow-baileys-downgrade) ALLOW_BAILEYS_DOWNGRADE=true; shift ;;
    *) echo "usage: $0 [--allow-baileys-downgrade]" >&2; exit 2 ;;
  esac
done

PKG_DIR="$(cd "$(dirname "$0")" && pwd)"
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
RED='\033[0;31m'
RESET='\033[0m'

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
say()  { echo "$*"; }
ok()   { printf "${GREEN}✓${RESET} %s\n" "$*"; }
warn() { printf "${YELLOW}⚠${RESET} %s\n" "$*"; }
err()  { printf "${RED}✗${RESET} %s\n" "$*" >&2; }

# ── Prereqs ──────────────────────────────────────────────────────────────────

bold "Step 1/12: Checking prerequisites"

missing=0
for tool in node npm python3 launchctl pgrep; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    err "Missing required tool: $tool"
    missing=1
  fi
done
if [ $missing -eq 1 ]; then
  err "Install missing tools and re-run. (Node.js from nodejs.org or 'brew install node'; Python 3 ships with macOS.)"
  exit 1
fi
ok "node $(node --version), npm $(npm --version), python3 $(python3 --version | awk '{print $2}')"

# ── Inputs ───────────────────────────────────────────────────────────────────

bold "Step 2/12: Configuration"

read -p "Path to your Obsidian vault root [$HOME/second-brain]: " VAULT_ROOT
VAULT_ROOT="${VAULT_ROOT:-$HOME/second-brain}"
VAULT_ROOT="${VAULT_ROOT/#~/$HOME}"
if [ ! -d "$VAULT_ROOT" ]; then
  warn "Vault root does not exist yet. Creating: $VAULT_ROOT"
  mkdir -p "$VAULT_ROOT"
fi
ok "Vault root: $VAULT_ROOT"

read -p "Your display name as it should appear on outbound messages in the vault [Me]: " SENDER_NAME
SENDER_NAME="${SENDER_NAME:-Me}"
ok "Sender name: $SENDER_NAME"

read -p "Suffix for conversation filenames, e.g. \" (WhatsApp)\" — blank for none []: " INBOX_SUFFIX
INBOX_SUFFIX="${INBOX_SUFFIX:-}"

# The whole point of the watchdog is telling you when reception dies. Without a
# channel it can only pop a local notification, which is useless if you are not
# at the machine.
echo
echo "Where should outage alerts go? (leave blank to decide later — doctor will remind you)"
read -p "  Email address for alerts []: " ALERT_EMAIL
ALERT_EMAIL="${ALERT_EMAIL:-}"
read -p "  Or a custom alert command (gets subject as \$1, body on stdin) []: " ALERT_COMMAND
ALERT_COMMAND="${ALERT_COMMAND:-}"
read -p "  Path to a node mail sender taking --to/--subject/--body (optional) []: " MAIL_SENDER
MAIL_SENDER="${MAIL_SENDER:-}"

read -p "Timezone [America/Bogota]: " TZ_INPUT
TZ_VAL="${TZ_INPUT:-America/Bogota}"
ok "Timezone: $TZ_VAL"

# Labels: env override or sensible default. Default keeps the repo predictable
# across installs; env override supports multi-user / multi-install machines.
LAUNCHD_LABEL_DAEMON="${WHATSAPP_DAEMON_LABEL:-com.whatsapp-connector.daemon}"
LAUNCHD_LABEL_WATCHDOG="${WHATSAPP_WATCHDOG_LABEL:-com.whatsapp-connector.watchdog}"
# Standard install location for second-brain connectors. Keeping all connectors
# under <vault>/connectors/ avoids emoji-laden paths and groups operational
# state in one tree that's easy to back up / migrate / uninstall.
SCRIPTS_DIR="$VAULT_ROOT/connectors/whatsapp"

# Folder a launchd plist belongs to: the dir of the wa-watchdog.sh it runs,
# else its WorkingDirectory; empty if neither can be read. Several installs can
# share a Mac, so a plist is only rewritten, loaded or unloaded by its own install.
plist_owner_dir() {
  python3 -c '
import os, sys, plistlib
try:
    x = plistlib.load(open(sys.argv[1], "rb"))
except Exception:
    sys.exit(0)
args = [a for a in (x.get("ProgramArguments") or []) if isinstance(a, str)]
w = [a for a in args if a.endswith("wa-watchdog.sh")]
wd = x.get("WorkingDirectory")
print(os.path.dirname(w[0]) if w else (wd if isinstance(wd, str) else ""))
' "$1" 2>/dev/null || true
}
# Exit 0 if PLIST is absent, stale (its folder is gone) or belongs to DIR.
plist_is_ours_or_free() {
  local plist="$1" dir="$2" owner
  [ -f "$plist" ] || return 0
  owner="$(plist_owner_dir "$plist")"
  [ -n "$owner" ] || return 1
  [ -e "$owner" ] || return 0
  [ -e "$dir" ] && [ "$owner" -ef "$dir" ]
}
# A re-install unloads and rewrites both plists. Without this check, installing
# a second vault with the default labels would take over the first install's
# launchd jobs.
for _plist in "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_DAEMON}.plist" "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_WATCHDOG}.plist"; do
  if ! plist_is_ours_or_free "$_plist" "$SCRIPTS_DIR"; then
    _owner="$(plist_owner_dir "$_plist")"
    if [ -z "$_owner" ]; then
      err "$_plist cannot be read (no WorkingDirectory or watchdog path). No job, script or credential was changed."
      err "If it is this install's, move it aside and run install.sh again; if another install on this Mac uses it, leave it and give this install its own labels."
      exit 1
    fi
    err "$(basename "$_plist" .plist) belongs to another install ($_owner), not $SCRIPTS_DIR."
    err "No job, script or credential was changed. To install a second account, give it its own labels:"
    err "  WHATSAPP_DAEMON_LABEL=com.whatsapp-connector.<name>.daemon WHATSAPP_WATCHDOG_LABEL=com.whatsapp-connector.<name>.watchdog bash install.sh"
    exit 1
  fi
done

# ~/.claude/whatsapp-mcp.sh and ~/.claude/skills/whatsapp-recovery/SKILL.md
# have one fixed name per Mac. A second install (support account) writing them
# would point the first install's MCP tools and recovery skill at the second
# account. Until per-instance names exist, each file is classified (see
# shared_class) and only this install's own files are renewed.
global_class() {
  python3 -c '
import sys

def shared_class(path, scripts):
    """own | own-edited | free | stale | foreign | unknown for a shared ~/.claude file.

    own: names this install'"'"'s folder in a known form. own-edited: no known
    form, but a non-comment line names this folder exactly. free: absent.
    stale: names an absolute folder that no longer exists. foreign: names
    another existing folder. unknown: anything else (hand-edited, $VAR, ~).
    """
    import os, re
    if not os.path.isfile(path): return "free"
    try: text = open(path, encoding="utf-8", errors="replace").read()
    except OSError: return "unknown"
    lines = "\n".join(re.sub(r"\s+#[^\"'"'"']*$", "", l) for l in text.splitlines() if not l.lstrip().startswith("#"))
    for pat in (r'"'"'^SCRIPTS_DIR="([^"\n]+)"'"'"', r'"'"'^cd "([^"\n]+)" && exec node'"'"', r'"'"'python3 "([^"\n]+)/wa-fix\.py"'"'"'):
        m = re.search(pat, lines, re.M)
        if not m: continue
        owner = m.group(1)
        if not owner.startswith("/") or "$" in owner or "~" in owner: break
        if not os.path.exists(owner): return "stale"
        try: return "own" if os.path.samefile(owner, scripts) else "foreign"
        except OSError: return "unknown"
    s = str(scripts).rstrip("/")
    if re.search(r"[\"'"'"']" + re.escape(s) + r"(?=[/\"'"'"'])|(?:^|[\s=])" + re.escape(s) + r"(?=[/\s;&|)]|$)", lines, re.M): return "own-edited"
    return "unknown"

print(shared_class(sys.argv[1], sys.argv[2]))
' "$1" "$2" 2>/dev/null || echo unknown
}
global_owner_dir() {
  python3 -c '
import re, sys
try:
    t = open(sys.argv[1], encoding="utf-8", errors="replace").read()
except OSError:
    sys.exit(0)
for pat in (r"^SCRIPTS_DIR=\"([^\"$\n]+)\"", r"^cd \"([^\"$\n]+)\" && exec node", r"python3 \"([^\"\n]+)/wa-fix\.py\""):
    m = re.search(pat, t, re.M)
    if m:
        print(m.group(1)); break
' "$1" 2>/dev/null || true
}
# Exit 0 when FILE must not be written, restored or removed by this install.
global_is_foreign() {
  case "$(global_class "$1" "$2")" in foreign|unknown) return 0 ;; *) return 1 ;; esac
}
# What to tell the person when a shared file is left alone.
global_foreign_advice() {
  local f="$1" owner
  owner="$(global_owner_dir "$f")"
  if [ "$(global_class "$f" "$SCRIPTS_DIR")" = foreign ] && [ -n "$owner" ]; then
    printf '%s belongs to the install at %s; not replacing it. If that install is no longer used, delete the file and run again.' "$f" "$owner"
  else
    printf 'cannot tell which install %s belongs to (edited by hand?); not replacing it. If it is this install'"'"'s, move it aside and run again; if another install on this Mac uses it, leave it in place.' "$f"
  fi
}
# Copy a hand-edited file of this install before regenerating it. Fails (and
# the caller does not write) if the copy cannot be made.
global_backup_if_edited() {
  [ "$(global_class "$1" "$SCRIPTS_DIR")" = own-edited ] || return 0
  cp -p "$1" "$1.bak"
}
MCP_LAUNCHER="$HOME/.claude/whatsapp-mcp.sh"
RECOVERY_SKILL="$HOME/.claude/skills/whatsapp-recovery/SKILL.md"
# Decide which shared files this install writes. Run at the start and again
# right before writing (another install may have written them meanwhile).
#   own / own-edited: always renewed, even if the other file is someone else's.
#   free / stale: created only if neither file belongs to someone else, so the
#     MCP entry of this install never appears next to another install's skill.
#   foreign / unknown: never written; the person is told why.
shared_plan() {
  LAUNCHER_CLASS="$(global_class "$MCP_LAUNCHER" "$SCRIPTS_DIR")"
  SKILL_CLASS="$(global_class "$RECOVERY_SKILL" "$SCRIPTS_DIR")"
  SHARED_BLOCKER=""
  case "$LAUNCHER_CLASS" in foreign|unknown) SHARED_BLOCKER="$MCP_LAUNCHER" ;; esac
  case "$SKILL_CLASS" in foreign|unknown) [ -n "$SHARED_BLOCKER" ] || SHARED_BLOCKER="$RECOVERY_SKILL" ;; esac
  LAUNCHER_WRITE=false; SKILL_WRITE=false
  case "$LAUNCHER_CLASS" in own|own-edited) LAUNCHER_WRITE=true ;; free|stale) [ -n "$SHARED_BLOCKER" ] || LAUNCHER_WRITE=true ;; esac
  case "$SKILL_CLASS" in own|own-edited) SKILL_WRITE=true ;; free|stale) [ -n "$SHARED_BLOCKER" ] || SKILL_WRITE=true ;; esac
}
# Why FILE (with class CLASS) is not written.
shared_skip_reason() {
  case "$2" in
    foreign|unknown) global_foreign_advice "$1" ;;
    *) printf 'not creating %s: %s' "$1" "$(global_foreign_advice "$SHARED_BLOCKER")" ;;
  esac
}
shared_plan

echo
if [ "${WA_MCP+x}" = x ]; then
  case "$WA_MCP" in
    true|false) MCP_ENABLED="$WA_MCP" ;;
    *) err "WA_MCP must be exactly true or false."; exit 2 ;;
  esac
else
  echo "Choose how Claude Code connects to this installation:"
  echo "  MCP enables WhatsApp tools in Claude Code and installs its isolated SDK."
  if [ -t 0 ]; then
    read -p "Install MCP support? [y/N] " MCP_CHOICE
    case "${MCP_CHOICE:-N}" in
      [yY]*) MCP_ENABLED=true ;;
      *) MCP_ENABLED=false ;;
    esac
  else
    # Keep older installers that pipe a single Y for Continue working.
    MCP_ENABLED=false
  fi
fi

say ""
say "About to install with:"
say "  Scripts dir:        $SCRIPTS_DIR"
say "  Daemon label:       $LAUNCHD_LABEL_DAEMON"
say "  Watchdog label:     $LAUNCHD_LABEL_WATCHDOG"
say ""
read -p "Continue? [Y/n] " confirm
case "${confirm:-Y}" in
  [yY]*) ;;
  *) say "Aborted."; exit 0 ;;
esac

compare_semver() {
  node - "$1" "$2" <<'NODE'
function parse(value) {
  const match = String(value).match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!match) throw new Error(`Invalid semantic version: ${value}`)
  return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : null }
}
function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1
  if (!a.pre && !b.pre) return 0
  if (!a.pre) return 1
  if (!b.pre) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (a.pre[i] === undefined) return -1
    if (b.pre[i] === undefined) return 1
    if (a.pre[i] === b.pre[i]) continue
    const an = /^\d+$/.test(a.pre[i]), bn = /^\d+$/.test(b.pre[i])
    if (an && bn) return Number(a.pre[i]) > Number(b.pre[i]) ? 1 : -1
    if (an !== bn) return an ? -1 : 1
    return a.pre[i] > b.pre[i] ? 1 : -1
  }
  return 0
}
process.stdout.write(String(compare(parse(process.argv[2]), parse(process.argv[3]))))
NODE
}

# Baileys 6.17.x (2.11/2.12) predates the May 2026 fix (GHSA-qvv5-jq5g-4cgg);
# 6.7.22+ carries it. Semver calls that a downgrade, but it is the supported
# migration: allowed without a flag, always after the private session backup.
planned_baileys_migration() {
  [[ "$1" =~ ^6\.17\.[0-9]+$ ]] || return 1
  [[ "$2" =~ ^6\.7\.([0-9]+)$ ]] || return 1
  [ "${BASH_REMATCH[1]}" -ge 22 ]
}

# No secret-bearing destination is copied over until this preflight passes.
# Use this package's wa-fix.py with an explicit scope so old installations do
# not need to already contain the secure-secrets subcommand.
mkdir -p "$SCRIPTS_DIR"
if ! SECRET_PERMISSIONS_REPORT="$(WA_CONNECTOR_DIR="$SCRIPTS_DIR" python3 "$PKG_DIR/scripts/wa-fix.py" secure-secrets)"; then
  say "$SECRET_PERMISSIONS_REPORT"
  err "Installation stopped before unloading launchd jobs or copying programs; review the secret-entry counts above."
  exit 1
fi
say "$SECRET_PERMISSIONS_REPORT"

INSTALLED_BAILEYS=""
if [ -f "$SCRIPTS_DIR/baileys_auth/creds.json" ]; then
  warn "Existing WhatsApp session found. For updates, use update.sh (transactional recovery)."
  TARGET_BAILEYS="$(node -e "process.stdout.write(require(process.argv[1]).packages['node_modules/@whiskeysockets/baileys'].version)" "$PKG_DIR/scripts/package-lock.json")"
  if [ -f "$SCRIPTS_DIR/node_modules/@whiskeysockets/baileys/package.json" ]; then
    INSTALLED_BAILEYS="$(node -e "process.stdout.write(require(process.argv[1]).version||'')" "$SCRIPTS_DIR/node_modules/@whiskeysockets/baileys/package.json")"
  elif [ -f "$SCRIPTS_DIR/baileys_auth/.baileys-version" ]; then
    INSTALLED_BAILEYS="$(cat "$SCRIPTS_DIR/baileys_auth/.baileys-version")"
  fi
  if [ -n "$INSTALLED_BAILEYS" ] && [ "$INSTALLED_BAILEYS" != desconocida ]; then
    VERSION_ORDER="$(compare_semver "$INSTALLED_BAILEYS" "$TARGET_BAILEYS")"
    if [ "$VERSION_ORDER" = 1 ] && planned_baileys_migration "$INSTALLED_BAILEYS" "$TARGET_BAILEYS"; then
      ok "Baileys $INSTALLED_BAILEYS -> $TARGET_BAILEYS is the supported migration (6.17.x predates the May 2026 security fix); the session is backed up first."
    elif [ "$VERSION_ORDER" = 1 ] && [ "$ALLOW_BAILEYS_DOWNGRADE" != true ]; then
      err "Installed Baileys $INSTALLED_BAILEYS is newer than package Baileys $TARGET_BAILEYS. Use update.sh; review the session risk before --allow-baileys-downgrade."
      exit 3
    fi
  fi
fi

# ── Stop any existing daemon ─────────────────────────────────────────────────

bold "Step 3/12: Stopping any existing daemon (idempotent re-install)"
INSTALL_JOBS_UNLOADED=0
INSTALL_JOBS_RELOADED=0
RESTORE_JOB_FAILURES=0
restore_install_launchd_jobs() {
  RESTORE_JOB_FAILURES=0
  local plist
  for plist in \
    "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_DAEMON}.plist" \
    "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_WATCHDOG}.plist"; do
    [ -f "$plist" ] || continue
    if ! launchctl load "$plist"; then RESTORE_JOB_FAILURES=$((RESTORE_JOB_FAILURES + 1)); fi
  done
  [ "$RESTORE_JOB_FAILURES" -eq 0 ] && INSTALL_JOBS_RELOADED=1
  return 0
}
restore_install_launchd_jobs_on_exit() {
  local status=$?
  trap - EXIT
  if [ "$INSTALL_JOBS_UNLOADED" -eq 1 ] && [ "$INSTALL_JOBS_RELOADED" -eq 0 ]; then
    restore_install_launchd_jobs
    if [ "$RESTORE_JOB_FAILURES" -gt 0 ]; then
      err "Could not reload $RESTORE_JOB_FAILURES launchd job(s) after the incomplete installation."
    fi
  fi
  release_install_update_lock
  exit "$status"
}
INSTALL_LOCK_DIR="$SCRIPTS_DIR/.update-lock"
INSTALL_LOCK_HELD=0
release_install_update_lock() {
  if [ "$(cat "$INSTALL_LOCK_DIR/owner-pid" 2>/dev/null || true)" = "$$" ]; then
    rm -f "$INSTALL_LOCK_DIR/owner-pid" "$INSTALL_LOCK_DIR/started-at"
    rmdir "$INSTALL_LOCK_DIR" 2>/dev/null || true
  fi
  INSTALL_LOCK_HELD=0
}
trap restore_install_launchd_jobs_on_exit EXIT
if ! python3 - "$INSTALL_LOCK_DIR" "$$" <<'PYEOF'
import os, pathlib, sys, time
lock, pid = pathlib.Path(sys.argv[1]), int(sys.argv[2])
while True:
    created = False
    try:
        lock.mkdir()
        created = True
        (lock / 'owner-pid').write_text(f'{pid}\n')
        (lock / 'started-at').write_text(f'{time.time()}\n')
        break
    except FileExistsError:
        try:
            identity = lock.stat()
            try: owner = int((lock / 'owner-pid').read_text())
            except (OSError, ValueError): owner = 0
            try: started = float((lock / 'started-at').read_text())
            except (OSError, ValueError): started = identity.st_mtime
            age = time.time() - started
            alive = False
            if owner > 0:
                try: os.kill(owner, 0); alive = True
                except ProcessLookupError: pass
                except PermissionError: alive = True
            if (alive or (owner == 0 and age < 5)) and age <= 2 * 60 * 60:
                print(f'install: another update, repair, or install holds {lock}', file=sys.stderr)
                raise SystemExit(1)
            if lock.stat().st_ino != identity.st_ino: continue
            stale = lock.with_name(f'.update-lock.stale-{time.time_ns()}')
            lock.rename(stale)
            print(f'install: moved stale lock to {stale.name}; recovering the interrupted transaction', file=sys.stderr)
        except FileNotFoundError:
            continue
        except OSError as err:
            print(f'install: cannot inspect {lock}: {err}', file=sys.stderr)
            raise SystemExit(1)
    except OSError as err:
        if created:
            for name in ('owner-pid', 'started-at'):
                try: (lock / name).unlink()
                except OSError: pass
            try: lock.rmdir()
            except OSError: pass
        print(f'install: cannot create {lock}: {err}', file=sys.stderr)
        raise SystemExit(1)
PYEOF
then
  err "Installation stopped because another update, repair, or install holds the runtime lock."
  exit 1
fi
INSTALL_LOCK_HELD=1
INSTALL_JOBS_UNLOADED=1
launchctl unload "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_DAEMON}.plist" 2>/dev/null || true
launchctl unload "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_WATCHDOG}.plist" 2>/dev/null || true
ok "Previous launchd jobs unloaded (if any existed)."

if [ -f "$SCRIPTS_DIR/baileys_auth/creds.json" ]; then
  for entry in 'baileys_auth_backup_*/' 'baileys_auth_before_*/' '.baileys_auth.restore-*/'; do
    if ! grep -Fqx "$entry" "$SCRIPTS_DIR/.gitignore" 2>/dev/null; then printf '%s\n' "$entry" >> "$SCRIPTS_DIR/.gitignore"; fi
  done
  node --input-type=module - "$PKG_DIR/scripts/lib/auth-version-backup.mjs" "$SCRIPTS_DIR/baileys_auth" "$TARGET_BAILEYS" "$INSTALLED_BAILEYS" <<'NODE'
import { pathToFileURL } from 'node:url'
const { ensureAuthVersionBackup } = await import(pathToFileURL(process.argv[2]).href)
ensureAuthVersionBackup({ authDir: process.argv[3], version: process.argv[4], previousVersion: process.argv[5], writeVersion: false, forceBackup: true })
NODE
fi

# ── Copy scripts ─────────────────────────────────────────────────────────────

bold "Step 4/12: Copying scripts into vault"
mkdir -p "$SCRIPTS_DIR/logs"
for file in daemon.mjs sync.mjs send.mjs send-document.mjs download_wa_photo.mjs \
  atomic-auth-state.mjs wa-fix.py wa-watchdog.sh run-daemon.sh package.json package-lock.json; do
  cp "$PKG_DIR/scripts/$file" "$SCRIPTS_DIR/$file"
done
mkdir -p "$SCRIPTS_DIR/lib" "$SCRIPTS_DIR/mcp"
cp "$PKG_DIR/scripts/lib/baileys-compat.mjs" "$PKG_DIR/scripts/lib/auth-version-backup.mjs" "$SCRIPTS_DIR/lib/"
if [ -f "$PKG_DIR/scripts/lib/media-store.mjs" ]; then cp "$PKG_DIR/scripts/lib/media-store.mjs" "$SCRIPTS_DIR/lib/"; fi
if [ -f "$PKG_DIR/scripts/lib/human-send.mjs" ]; then cp "$PKG_DIR/scripts/lib/human-send.mjs" "$SCRIPTS_DIR/lib/"; fi
cp "$PKG_DIR/scripts/mcp/mcp-server.mjs" "$SCRIPTS_DIR/mcp/mcp-server.mjs"
cp "$PKG_DIR/scripts/mcp/package.json" "$PKG_DIR/scripts/mcp/package-lock.json" "$SCRIPTS_DIR/mcp/"
mkdir -p "$SCRIPTS_DIR/templates"
cp -R "$PKG_DIR/templates/"* "$SCRIPTS_DIR/templates/"
cp "$PKG_DIR/update.sh" "$SCRIPTS_DIR/update.sh"
printf '%s\n' "$MCP_ENABLED" > "$SCRIPTS_DIR/.mcp-enabled"
printf '%s\n' "$PKG_DIR" > "$SCRIPTS_DIR/.connector-source"
chmod +x "$SCRIPTS_DIR/run-daemon.sh" "$SCRIPTS_DIR/wa-watchdog.sh" "$SCRIPTS_DIR/wa-fix.py"
ok "Copied to $SCRIPTS_DIR"

# ── Install npm dependencies ─────────────────────────────────────────────────

bold "Step 5/12: Installing npm dependencies (Baileys, etc.)"
say "  This may take 30-60 seconds the first time..."
# The connector's operational state now lives INSIDE the user's vault: Signal
# identity keys, the message store, logs, and ~80 MB of node_modules. Many vaults
# are git repositories or sync to iCloud/Dropbox. Without an ignore file right
# here, the user's next `git add -A` commits the credential that authenticates
# their WhatsApp account. Write it before npm install creates the bulk.
cat > "$SCRIPTS_DIR/.gitignore" <<'IGNORE'
# Written by whatsapp-vault-connector's installer.
# This directory holds credentials and runtime state, never content.
# baileys_auth/ authenticates this machine AS your WhatsApp account —
# committing or syncing it is account takeover. Do not remove these lines.
baileys_auth/
baileys_auth_backup_*/
baileys_auth_before_*/
.baileys_auth.restore-*/
baileys_auth_pre_repair_*/
baileys_auth_sessions_backup_*/
baileys_store.json
.message_store.json
.message_store.json.tmp
.daemon_state.json
.daemon.lock
.daemon_heartbeat
.daemon_heartbeat.tmp-*
.daemon_heartbeat.logout-*
.wa-paused*
.wa-logged-out
.wa-logged-out-alerted
.wa-watchdog-reachable
.wa-fix.lock
.wa-fix-ok
.wa-restart-last
.wa-ipc-failing
.pairing
.run/
.pair/
.wa-health.jsonl
.wa-alert-state
.wa-mute
.wa-watchdog-last-run
.wa-woke-at
wa-fix.log.jsonl
logs/
node_modules/
node_modules.prev/
.update-lock*/
.update-txn.*/
IGNORE
# Keep it out of iCloud Drive as well (Apple honours a .nosync suffix only on
# directories, so this is best-effort; the README explains the manual step).
touch "$SCRIPTS_DIR/.nosync" 2>/dev/null || true
ok "Wrote $SCRIPTS_DIR/.gitignore (keeps your WhatsApp keys out of your vault's git history)"

  (cd "$SCRIPTS_DIR" && npm ci --omit=dev) || {
    err "npm ci failed. Check network and re-run installer."
    exit 1
  }
if [ "$MCP_ENABLED" = true ]; then
  (cd "$SCRIPTS_DIR/mcp" && npm ci --omit=dev) || {
    err "npm ci failed. Check network and re-run installer."
    exit 1
  }
fi
ok "Dependencies installed."

# ── Substitute templates ─────────────────────────────────────────────────────

substitute() {
  # substitute <template_file> <output_file>
  local template="$1"; local out="$2"
  python3 - "$template" "$out" "$SCRIPTS_DIR" "$LAUNCHD_LABEL_DAEMON" "$LAUNCHD_LABEL_WATCHDOG" "$SENDER_NAME" "$TZ_VAL" "$INBOX_SUFFIX" "$ALERT_EMAIL" "$ALERT_COMMAND" "$MAIL_SENDER" "$PKG_DIR" <<'PYEOF'
import sys
(template, out, scripts_dir, label_d, label_w, sender, tz, suffix,
 alert_email, alert_cmd, mail_sender, clone_dir) = sys.argv[1:]
with open(template, 'r', encoding='utf-8') as f:
    content = f.read()
content = (content
    .replace('__SCRIPTS_DIR__', scripts_dir)
    .replace('__LAUNCHD_LABEL_DAEMON__', label_d)
    .replace('__LAUNCHD_LABEL_WATCHDOG__', label_w)
    .replace('__SENDER_NAME__', sender)
    .replace('__TZ__', tz)
    .replace('__INBOX_SUFFIX__', suffix)
    .replace('__ALERT_EMAIL__', alert_email)
    .replace('__ALERT_COMMAND__', alert_cmd)
    .replace('__MAIL_SENDER__', mail_sender)
    .replace('__CLONE_DIR__', clone_dir))
with open(out, 'w', encoding='utf-8') as f:
    f.write(content)
PYEOF
}

bold "Step 6/12: Substituting paths into launchd plists"
mkdir -p "$HOME/Library/LaunchAgents"
substitute "$PKG_DIR/templates/whatsapp-daemon.plist.template" "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_DAEMON}.plist"
substitute "$PKG_DIR/templates/whatsapp-watchdog.plist.template" "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_WATCHDOG}.plist"
ok "Plists installed in ~/Library/LaunchAgents/"

bold "Step 7/12: Configuring optional MCP support"
shared_plan # again, right before writing
if [ "$MCP_ENABLED" = true ] && [ "$LAUNCHER_WRITE" = true ] && ! global_backup_if_edited "$MCP_LAUNCHER"; then
  warn "Could not back up $MCP_LAUNCHER; leaving it as it is."
  LAUNCHER_WRITE=false
fi
if [ "$MCP_ENABLED" = true ]; then
  mkdir -p "$HOME/.claude"
  if [ "$LAUNCHER_WRITE" != true ]; then
    warn "$(shared_skip_reason "$MCP_LAUNCHER" "$LAUNCHER_CLASS")"
    warn "  This install's MCP tools are not registered (one MCP name per Mac for now)."
  else
    substitute "$PKG_DIR/templates/whatsapp-mcp.sh.template" "$HOME/.claude/whatsapp-mcp.sh"
    chmod +x "$HOME/.claude/whatsapp-mcp.sh"
    ok "MCP launcher at ~/.claude/whatsapp-mcp.sh"
  fi
else
  ok "MCP disabled; use the installed send commands when explicitly needed."
fi

bold "Step 8/12: Installing whatsapp-recovery skill"
# If this connector was installed as a Claude Code plugin, that plugin already
# ships an equivalent skill (`whatsapp-connector`). Installing a second one into
# ~/.claude/skills/ would give the agent two overlapping sets of instructions for
# the same connector — they would not conflict outright, but the agent has to
# pick one, and one of them goes stale the moment the plugin updates. The plugin
# is the maintained copy, so it wins.
PLUGIN_SKILL=""
if [ -f "$HOME/.claude/plugins/installed_plugins.json" ]; then
  PLUGIN_SKILL="$(python3 - <<'PYEOF' 2>/dev/null || true
import json, os, glob, pathlib

home = pathlib.Path(os.path.expanduser("~"))
reg = home / ".claude" / "plugins" / "installed_plugins.json"
rel = pathlib.Path("skills") / "whatsapp-connector" / "SKILL.md"

# Preferred: the registry, which records where each install actually landed.
try:
    data = json.loads(reg.read_text(encoding="utf-8"))
    for key, entries in (data.get("plugins") or {}).items():
        if not key.startswith("whatsapp-vault-connector@"):
            continue
        for e in entries if isinstance(entries, list) else [entries]:
            cand = pathlib.Path(e.get("installPath", "")) / rel
            if cand.is_file():
                print(cand)
                raise SystemExit(0)
except (OSError, ValueError, KeyError):
    pass

# Fallback: the plugin cache, in case the registry format moves under us.
for cand in glob.glob(str(home / ".claude/plugins/cache/*/whatsapp-vault-connector/*" / rel)):
    if os.path.isfile(cand):
        print(cand)
        break
PYEOF
)"
fi

if [ -n "$PLUGIN_SKILL" ] && [ -z "${WA_FORCE_SKILL:-}" ]; then
  ok "Claude Code plugin already provides the skill — not installing a second copy."
  say "  Using: $PLUGIN_SKILL"
  say "  It updates with the plugin. Override with WA_FORCE_SKILL=1 if you want a"
  say "  standalone copy in ~/.claude/skills/ as well."
  # A stale hand-installed skill from a pre-plugin install would keep competing
  # with the plugin's, so retire it rather than leaving it to rot.
  if [ -f "$HOME/.claude/skills/whatsapp-recovery/SKILL.md" ] && [ "$SKILL_WRITE" = true ]; then
    mv "$HOME/.claude/skills/whatsapp-recovery/SKILL.md" \
       "$HOME/.claude/skills/whatsapp-recovery/SKILL.md.superseded-by-plugin" 2>/dev/null \
      && warn "Retired the older standalone skill (kept as SKILL.md.superseded-by-plugin)."
  fi
elif [ "$SKILL_WRITE" != true ]; then
  warn "$(shared_skip_reason "$RECOVERY_SKILL" "$SKILL_CLASS")"
elif ! global_backup_if_edited "$RECOVERY_SKILL"; then
  warn "Could not back up $RECOVERY_SKILL; leaving it as it is."
else
  mkdir -p "$HOME/.claude/skills/whatsapp-recovery"
  substitute "$PKG_DIR/templates/SKILL.md.template" "$HOME/.claude/skills/whatsapp-recovery/SKILL.md"
  ok "Skill at ~/.claude/skills/whatsapp-recovery/"
fi

# ── Register MCP in .mcp.json ────────────────────────────────────────────────

bold "Step 9/12: Registering optional WhatsApp MCP server"
if [ "$MCP_ENABLED" = true ] && [ "$LAUNCHER_WRITE" != true ]; then
  # The 'whatsapp' entry would run the other install's launcher: tools in this
  # vault would read and send from the other account.
  warn "Skipped MCP registration: the shared launcher was not written by this install."
elif [ "$MCP_ENABLED" = true ]; then
MCP_JSON_VAULT="$VAULT_ROOT/.mcp.json"
MCP_JSON_GLOBAL="$HOME/.mcp.json"
TARGET_MCP_JSON=""
if [ -f "$MCP_JSON_VAULT" ]; then
  TARGET_MCP_JSON="$MCP_JSON_VAULT"
elif [ -f "$MCP_JSON_GLOBAL" ]; then
  TARGET_MCP_JSON="$MCP_JSON_GLOBAL"
else
  TARGET_MCP_JSON="$MCP_JSON_GLOBAL"
  echo '{"mcpServers":{}}' > "$TARGET_MCP_JSON"
fi

MCP_REG_STATUS=0
python3 - "$TARGET_MCP_JSON" "$HOME/.claude/whatsapp-mcp.sh" <<'PYEOF' || MCP_REG_STATUS=$?
import json, sys
path, launcher = sys.argv[1], sys.argv[2]
try:
    with open(path, 'r', encoding='utf-8') as f:
        data = json.load(f)
except (FileNotFoundError, json.JSONDecodeError):
    data = {}
data.setdefault('mcpServers', {})
current = data['mcpServers'].get('whatsapp')
if current is not None and (not isinstance(current, dict) or current.get('args') != [launcher]):
    # Someone else's 'whatsapp' server (another launcher or a hand-made entry).
    raise SystemExit(3)
data['mcpServers']['whatsapp'] = {'command': 'bash', 'args': [launcher]}
with open(path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=2)
    f.write('\n')
PYEOF
case "$MCP_REG_STATUS" in
  0) ok "MCP server 'whatsapp' registered in $TARGET_MCP_JSON" ;;
  3) warn "Left the existing 'whatsapp' MCP entry in $TARGET_MCP_JSON as it is (it runs something else); this install's MCP is not registered." ;;
  *) err "Could not register the MCP server in $TARGET_MCP_JSON."; exit 1 ;;
esac
else
  ok "Skipped MCP registration."
fi

# ── Optional: session-start hook ─────────────────────────────────────────────

bold "Step 10/12: Optional session-start hook for proactive auto-recovery"
say "  This makes Claude Code run 'wa-fix --quiet' on every session start,"
say "  so issues get auto-repaired before you even notice them."
read -p "  Add the hook to ~/.claude/settings.json? [Y/n] " hook_choice
case "${hook_choice:-Y}" in
  [yY]*)
    SETTINGS_JSON="$HOME/.claude/settings.json"
    [ -f "$SETTINGS_JSON" ] || echo '{}' > "$SETTINGS_JSON"
    python3 - "$SETTINGS_JSON" "$SCRIPTS_DIR/wa-fix.py" <<'PYEOF'
import json, sys
path, wa_fix = sys.argv[1], sys.argv[2]
try:
    with open(path, 'r', encoding='utf-8') as f:
        data = json.load(f)
except (FileNotFoundError, json.JSONDecodeError):
    data = {}
hooks = data.setdefault('hooks', {})
session_start = hooks.setdefault('SessionStart', [])
cmd_str = f"python3 '{wa_fix}' fix --quiet || true"
already_present = False
for entry in session_start:
    for h in (entry.get('hooks') or []):
        if h.get('command') == cmd_str:
            already_present = True
if not already_present:
    session_start.append({
        'matcher': '*',
        'hooks': [{'type': 'command', 'command': cmd_str}],
    })
with open(path, 'w', encoding='utf-8') as f:
    json.dump(data, f, indent=2)
    f.write('\n')
PYEOF
    ok "Session-start hook installed."
    ;;
  *)
    warn "Skipped. You can add it later from the SKILL.md instructions."
    ;;
esac

# ── Pair (QR) ────────────────────────────────────────────────────────────────

bold "Step 11/12: Pair with your phone (QR scan)"
say ""
say "A QR code will appear below. On your phone, open WhatsApp and go to:"
say "  Settings → Linked Devices → Link a Device → Scan the QR shown."
say ""
say "When you see 'Connected' and the prompt returns, the pairing is done."
say "(After pairing, the script may continue to export your message history;"
say " that part can take several minutes for accounts with thousands of chats.)"
say ""
read -p "Press Enter to continue..." _
( cd "$SCRIPTS_DIR" && WA_SENDER_NAME="$SENDER_NAME" WA_TZ="$TZ_VAL" WA_INBOX_SUFFIX="$INBOX_SUFFIX" WA_INBOX_PATH="${WA_INBOX_PATH:-}" node sync.mjs --groups )
if ! SECRET_PERMISSIONS_REPORT="$(python3 "$SCRIPTS_DIR/wa-fix.py" secure-secrets)"; then
  say "$SECRET_PERMISSIONS_REPORT"
  restore_install_launchd_jobs
  if [ "$RESTORE_JOB_FAILURES" -gt 0 ]; then
    err "Installation stopped: final secret-permissions verification failed; $RESTORE_JOB_FAILURES launchd job(s) could not be reloaded. Review the unresolved-entry count above."
  else
    err "Installation stopped: final secret-permissions verification failed. Launchd jobs were reloaded; review the unresolved-entry count above."
  fi
  exit 1
fi
say "$SECRET_PERMISSIONS_REPORT"
rm -f "$SCRIPTS_DIR/.wa-logged-out" "$SCRIPTS_DIR/.wa-logged-out-alerted"
ok "Pairing complete."

# ── Load launchd jobs ───────────────────────────────────────────────────────

bold "Step 12/12: Loading launchd jobs (daemon + watchdog)"
launchctl load "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_DAEMON}.plist"
release_install_update_lock
launchctl load "$HOME/Library/LaunchAgents/${LAUNCHD_LABEL_WATCHDOG}.plist"
INSTALL_JOBS_RELOADED=1
sleep 8
ok "launchd jobs loaded."

# ── Verify ──────────────────────────────────────────────────────────────────

bold "Verification: running wa-fix doctor"
say ""
WHATSAPP_DAEMON_LABEL="$LAUNCHD_LABEL_DAEMON" WHATSAPP_WATCHDOG_LABEL="$LAUNCHD_LABEL_WATCHDOG" python3 "$SCRIPTS_DIR/wa-fix.py" doctor || true

say ""
bold "Done."
say ""
say "If you see any FAIL above, run:"
say "    python3 \"$SCRIPTS_DIR/wa-fix.py\" fix"
say ""
say "To test manually, ask someone to send you a WhatsApp. Within 1-2 seconds"
say "you should see a markdown file get updated in:"
say "    $VAULT_ROOT/⚙️ Meta/whatsapp-inbox/"
say ""
say "From now on, when anything is wrong with WhatsApp, just tell Claude Code"
say "in plain language. The whatsapp-recovery skill will handle it."
