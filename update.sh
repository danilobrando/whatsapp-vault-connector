#!/bin/bash
# Transactional updater for a registered checkout or an extracted Mac package.
set -Eeuo pipefail

PKG_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_ARG=""
ALLOW_BAILEYS_DOWNGRADE=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --source)
      [ "$#" -ge 2 ] || { echo "update: --source needs a directory" >&2; exit 2; }
      SOURCE_ARG="$2"; shift 2 ;;
    --allow-baileys-downgrade)
      ALLOW_BAILEYS_DOWNGRADE=true; shift ;;
    *) echo "usage: $0 [--source <checkout-or-extracted-package>] [--allow-baileys-downgrade]" >&2; exit 2 ;;
  esac
done

LABEL_D="${WHATSAPP_DAEMON_LABEL:-com.whatsapp-connector.daemon}"
LABEL_W="${WHATSAPP_WATCHDOG_LABEL:-com.whatsapp-connector.watchdog}"
DAEMON_PLIST="$HOME/Library/LaunchAgents/${LABEL_D}.plist"
WATCHDOG_PLIST="$HOME/Library/LaunchAgents/${LABEL_W}.plist"
if [ ! -f "$DAEMON_PLIST" ]; then
  echo "update: no existing install plist at $DAEMON_PLIST; run the installer first" >&2
  exit 1
fi
SCRIPTS_DIR="$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$DAEMON_PLIST" 2>/dev/null || true)"
if [ -z "$SCRIPTS_DIR" ] || [ ! -d "$SCRIPTS_DIR" ]; then
  echo "update: cannot read a valid WorkingDirectory from $DAEMON_PLIST" >&2
  exit 1
fi

REGISTERED_SOURCE="$(cat "$SCRIPTS_DIR/.connector-source" 2>/dev/null || true)"
USE_REGISTERED_SOURCE=false
if [ -n "$SOURCE_ARG" ]; then
  SOURCE_DIR="$(cd "$SOURCE_ARG" 2>/dev/null && pwd)" || {
    echo "update: source directory does not exist: $SOURCE_ARG" >&2; exit 1;
  }
elif [ -f "$PKG_DIR/scripts/package-lock.json" ] && [ -d "$PKG_DIR/templates" ]; then
  SOURCE_DIR="$PKG_DIR"
  if [ -n "$REGISTERED_SOURCE" ] && [ "$SOURCE_DIR" = "$REGISTERED_SOURCE" ]; then
    USE_REGISTERED_SOURCE=true
  fi
elif [ -n "$REGISTERED_SOURCE" ] && [ -d "$REGISTERED_SOURCE" ]; then
  SOURCE_DIR="$(cd "$REGISTERED_SOURCE" && pwd)"
  USE_REGISTERED_SOURCE=true
else
  echo "update: source unavailable. Run update.sh from the new checkout/ZIP or pass --source <directory>" >&2
  echo "update: recovery: extract whatsapp-vault-connector-v3.1.0-mac.zip and rerun its update.sh with --source pointing to that folder" >&2
  exit 1
fi

SOURCE_SCRIPTS="$SOURCE_DIR/scripts"
for required in package.json package-lock.json daemon.mjs sync.mjs send.mjs send-document.mjs \
  download_wa_photo.mjs atomic-auth-state.mjs wa-fix.py wa-watchdog.sh run-daemon.sh \
  lib/baileys-compat.mjs mcp/mcp-server.mjs mcp/package.json mcp/package-lock.json; do
  if [ ! -f "$SOURCE_SCRIPTS/$required" ]; then
    echo "update: source is incomplete; missing scripts/$required" >&2; exit 1
  fi
done
for required in whatsapp-daemon.plist.template whatsapp-watchdog.plist.template \
  whatsapp-mcp.sh.template SKILL.md.template; do
  if [ ! -f "$SOURCE_DIR/templates/$required" ]; then
    echo "update: source is incomplete; missing templates/$required" >&2; exit 1
  fi
done
if [ ! -f "$SOURCE_DIR/README.md" ] || [ ! -f "$SOURCE_DIR/update.sh" ]; then
  echo "update: source is incomplete; missing README.md or update.sh" >&2; exit 1
fi

# A registered checkout follows main. Explicit --source is an exact snapshot.
if [ "$USE_REGISTERED_SOURCE" = true ] && [ -d "$SOURCE_DIR/.git" ]; then
  git -C "$SOURCE_DIR" pull --ff-only origin main
fi

SENDER="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:WA_SENDER_NAME' "$DAEMON_PLIST" 2>/dev/null || echo Me)"
TZ_VALUE="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:WA_TZ' "$DAEMON_PLIST" 2>/dev/null || echo America/Bogota)"
wd_env() { /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:$1" "$WATCHDOG_PLIST" 2>/dev/null || echo ''; }
ALERT_EMAIL="$(wd_env ALERT_EMAIL)"
ALERT_COMMAND="$(wd_env WA_ALERT_COMMAND)"
MAIL_SENDER="$(wd_env WA_MAIL_SENDER)"
SUFFIX="$(python3 -c "import plistlib,sys; d=plistlib.load(open(sys.argv[1],'rb')); sys.stdout.write(d.get('EnvironmentVariables',{}).get('WA_INBOX_SUFFIX',''))" "$DAEMON_PLIST" 2>/dev/null || true)"

if [ -f "$SCRIPTS_DIR/.mcp-enabled" ]; then
  MCP_ENABLED="$(cat "$SCRIPTS_DIR/.mcp-enabled")"
elif [ -f "$HOME/.claude/whatsapp-mcp.sh" ]; then
  # Preserve the MCP choice from installs made before the preference marker.
  MCP_ENABLED=true
else
  MCP_ENABLED=false
fi
case "$MCP_ENABLED" in true|false) ;; *) echo "update: invalid MCP preference in $SCRIPTS_DIR/.mcp-enabled" >&2; exit 1 ;; esac

LOCK="$SOURCE_SCRIPTS/package-lock.json"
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

TARGET_BAILEYS="$(node -e "const l=require(process.argv[1]); process.stdout.write(l.packages['node_modules/@whiskeysockets/baileys']?.version||'')" "$LOCK")"
INSTALLED_BAILEYS=""
if [ -f "$SCRIPTS_DIR/node_modules/@whiskeysockets/baileys/package.json" ]; then
  INSTALLED_BAILEYS="$(node -e "process.stdout.write(require(process.argv[1]).version||'')" "$SCRIPTS_DIR/node_modules/@whiskeysockets/baileys/package.json")"
fi
if [ -n "$TARGET_BAILEYS" ] && [ -n "$INSTALLED_BAILEYS" ]; then
  VERSION_ORDER="$(compare_semver "$INSTALLED_BAILEYS" "$TARGET_BAILEYS")"
  if [ "$VERSION_ORDER" = 1 ]; then
    if [ "$ALLOW_BAILEYS_DOWNGRADE" != true ]; then
      echo "update: installed Baileys $INSTALLED_BAILEYS is newer than package Baileys $TARGET_BAILEYS. To continue, review the session risk and rerun with --allow-baileys-downgrade." >&2
      exit 3
    fi
    if [ -d "$SCRIPTS_DIR/baileys_auth" ]; then
      AUTH_BACKUP="$SCRIPTS_DIR/baileys_auth_backup_$(date +%Y%m%d%H%M%S)-$$"
      mkdir -m 700 "$AUTH_BACKUP"
      chmod 700 "$AUTH_BACKUP"
      cp -R "$SCRIPTS_DIR/baileys_auth/." "$AUTH_BACKUP/"
      chmod -R go-rwx "$AUTH_BACKUP"
      echo "update: backed up the existing WhatsApp session to $AUTH_BACKUP (permissions 0700)."
    fi
  fi
fi

SOURCE_VERSION="$(node -e "process.stdout.write(require(process.argv[1]).version||'')" "$SOURCE_SCRIPTS/package.json")"
INSTALLED_VERSION=""
if [ -f "$SCRIPTS_DIR/package.json" ]; then
  INSTALLED_VERSION="$(node -e "process.stdout.write(require(process.argv[1]).version||'')" "$SCRIPTS_DIR/package.json")"
fi
if [ -n "$SOURCE_VERSION" ] && [ -n "$INSTALLED_VERSION" ]; then
  VERSION_ORDER="$(compare_semver "$SOURCE_VERSION" "$INSTALLED_VERSION")"
  if [ "$VERSION_ORDER" != 1 ]; then
    echo "update: warning: source version $SOURCE_VERSION does not advance installed version $INSTALLED_VERSION; applying this snapshot anyway."
  fi
fi

SOURCE_TO_REGISTER="$SOURCE_DIR"
if [ -n "$REGISTERED_SOURCE" ] && [ -d "$REGISTERED_SOURCE" ]; then
  SOURCE_TO_REGISTER="$REGISTERED_SOURCE"
fi

NEED_MAIN_NPM=0
if [ ! -d "$SCRIPTS_DIR/node_modules" ] \
  || ! cmp -s "$SOURCE_SCRIPTS/package.json" "$SCRIPTS_DIR/package.json" \
  || ! cmp -s "$SOURCE_SCRIPTS/package-lock.json" "$SCRIPTS_DIR/package-lock.json"; then
  NEED_MAIN_NPM=1
fi
NEED_MCP_NPM=0
if [ "$MCP_ENABLED" = true ] && { [ ! -f "$SCRIPTS_DIR/mcp/node_modules/@modelcontextprotocol/sdk/package.json" ] \
  || ! cmp -s "$SOURCE_SCRIPTS/mcp/package.json" "$SCRIPTS_DIR/mcp/package.json" \
  || ! cmp -s "$SOURCE_SCRIPTS/mcp/package-lock.json" "$SCRIPTS_DIR/mcp/package-lock.json"; }; then
  NEED_MCP_NPM=1
fi

TXN_DIR="$(mktemp -d "$SCRIPTS_DIR/.update-txn.XXXXXX")"
COMMITTED=false
UPDATE_STARTED=false
MAIN_PREV_MOVED=false
MAIN_NEW_INSTALLED=false
MAIN_OLD_PREV_MOVED=false
MCP_PREV_MOVED=false
MCP_NEW_INSTALLED=false
MCP_OLD_PREV_MOVED=false
PATHS=()
EXISTED="$TXN_DIR/existed"
mkdir -p "$TXN_DIR/payload" "$TXN_DIR/backup" "$TXN_DIR/trash"

cleanup() {
  if [ -n "${TXN_DIR:-}" ] && [ -d "$TXN_DIR" ]; then rm -rf "$TXN_DIR"; fi
}

restore_one() {
  local index="$1" target="${PATHS[$1]}" saved="$TXN_DIR/backup/$1"
  if [ -e "$target" ]; then mv "$target" "$TXN_DIR/trash/restore-$index" 2>/dev/null || true; fi
  if grep -qx "$index" "$EXISTED"; then
    mkdir -p "$(dirname "$target")"
    cp -Rp "$saved" "$TXN_DIR/trash/restore-$index.new"
    mv "$TXN_DIR/trash/restore-$index.new" "$target"
  fi
}

rollback() {
  local status="$1"
  set +e
  if [ "$UPDATE_STARTED" = true ]; then
    launchctl unload "$DAEMON_PLIST" >/dev/null 2>&1 || true
    launchctl unload "$WATCHDOG_PLIST" >/dev/null 2>&1 || true
  fi
  if [ "$MAIN_NEW_INSTALLED" = true ] && [ -e "$SCRIPTS_DIR/node_modules" ]; then
    mv "$SCRIPTS_DIR/node_modules" "$TXN_DIR/trash/failed-node_modules"
  fi
  if [ "$MAIN_PREV_MOVED" = true ] && [ -e "$SCRIPTS_DIR/node_modules.prev" ]; then
    mv "$SCRIPTS_DIR/node_modules.prev" "$SCRIPTS_DIR/node_modules"
  fi
  if [ "$MAIN_OLD_PREV_MOVED" = true ] && [ -e "$TXN_DIR/old-node_modules.prev" ]; then
    mv "$TXN_DIR/old-node_modules.prev" "$SCRIPTS_DIR/node_modules.prev"
  fi
  if [ "$MCP_NEW_INSTALLED" = true ] && [ -e "$SCRIPTS_DIR/mcp/node_modules" ]; then
    mv "$SCRIPTS_DIR/mcp/node_modules" "$TXN_DIR/trash/failed-mcp-node_modules"
  fi
  if [ "$MCP_PREV_MOVED" = true ] && [ -e "$SCRIPTS_DIR/mcp/node_modules.prev" ]; then
    mv "$SCRIPTS_DIR/mcp/node_modules.prev" "$SCRIPTS_DIR/mcp/node_modules"
  fi
  if [ "$MCP_OLD_PREV_MOVED" = true ] && [ -e "$TXN_DIR/old-mcp-node_modules.prev" ]; then
    mv "$TXN_DIR/old-mcp-node_modules.prev" "$SCRIPTS_DIR/mcp/node_modules.prev"
  fi
  for ((i=${#PATHS[@]}-1; i>=0; i--)); do restore_one "$i"; done
  if [ "$UPDATE_STARTED" = true ]; then
    launchctl load "$DAEMON_PLIST" >/dev/null 2>&1 || true
    launchctl load "$WATCHDOG_PLIST" >/dev/null 2>&1 || true
  fi
  echo "update: failed; restored the previous programs, dependencies and launchd jobs." >&2
  return "$status"
}

on_exit() {
  local status=$?
  trap - EXIT
  if [ "$COMMITTED" != true ]; then rollback "$status" || true; fi
  cleanup
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Stage every source file first. In particular, npm ci runs in these temporary
# package trees so a failed install cannot remove the live node_modules.
MAIN_STAGE="$TXN_DIR/stage-main"
MCP_STAGE="$TXN_DIR/stage-mcp"
mkdir -p "$MAIN_STAGE" "$MCP_STAGE"
cp "$SOURCE_SCRIPTS/package.json" "$SOURCE_SCRIPTS/package-lock.json" "$MAIN_STAGE/"
cp "$SOURCE_SCRIPTS/mcp/package.json" "$SOURCE_SCRIPTS/mcp/package-lock.json" "$MCP_STAGE/"
if [ "$NEED_MAIN_NPM" = 1 ]; then (cd "$MAIN_STAGE" && npm ci --omit=dev); fi
if [ "$NEED_MCP_NPM" = 1 ]; then (cd "$MCP_STAGE" && npm ci --omit=dev); fi

for file in daemon.mjs sync.mjs send.mjs send-document.mjs download_wa_photo.mjs \
  atomic-auth-state.mjs wa-fix.py wa-watchdog.sh run-daemon.sh; do
  mkdir -p "$TXN_DIR/payload/$(dirname "$file")"
  cp "$SOURCE_SCRIPTS/$file" "$TXN_DIR/payload/$file"
done
mkdir -p "$TXN_DIR/payload/lib" "$TXN_DIR/payload/mcp" "$TXN_DIR/payload/templates"
cp "$SOURCE_SCRIPTS/lib/baileys-compat.mjs" "$TXN_DIR/payload/lib/baileys-compat.mjs"
cp "$SOURCE_SCRIPTS/mcp/mcp-server.mjs" "$TXN_DIR/payload/mcp/mcp-server.mjs"
cp "$MAIN_STAGE/package.json" "$MAIN_STAGE/package-lock.json" "$TXN_DIR/payload/"
cp "$MCP_STAGE/package.json" "$MCP_STAGE/package-lock.json" "$TXN_DIR/payload/mcp/"
cp -R "$SOURCE_DIR/templates/." "$TXN_DIR/payload/templates/"
cp "$SOURCE_DIR/README.md" "$TXN_DIR/payload/README.md"
cp "$SOURCE_DIR/update.sh" "$TXN_DIR/payload/update.sh"
chmod +x "$TXN_DIR/payload/run-daemon.sh" "$TXN_DIR/payload/wa-watchdog.sh" "$TXN_DIR/payload/wa-fix.py" "$TXN_DIR/payload/update.sh"

PATHS=(
  "$SCRIPTS_DIR/daemon.mjs" "$SCRIPTS_DIR/sync.mjs" "$SCRIPTS_DIR/send.mjs"
  "$SCRIPTS_DIR/send-document.mjs" "$SCRIPTS_DIR/download_wa_photo.mjs"
  "$SCRIPTS_DIR/atomic-auth-state.mjs" "$SCRIPTS_DIR/wa-fix.py"
  "$SCRIPTS_DIR/wa-watchdog.sh" "$SCRIPTS_DIR/run-daemon.sh"
  "$SCRIPTS_DIR/lib/baileys-compat.mjs" "$SCRIPTS_DIR/mcp/mcp-server.mjs"
  "$SCRIPTS_DIR/package.json" "$SCRIPTS_DIR/package-lock.json"
  "$SCRIPTS_DIR/mcp/package.json" "$SCRIPTS_DIR/mcp/package-lock.json"
  "$SCRIPTS_DIR/templates" "$SCRIPTS_DIR/README.md" "$SCRIPTS_DIR/update.sh"
  "$SCRIPTS_DIR/.connector-source" "$SCRIPTS_DIR/.mcp-enabled"
  "$DAEMON_PLIST" "$WATCHDOG_PLIST" "$HOME/.claude/whatsapp-mcp.sh"
  "$HOME/.claude/skills/whatsapp-recovery/SKILL.md"
)
for i in "${!PATHS[@]}"; do
  if [ -e "${PATHS[$i]}" ]; then
    printf '%s\n' "$i" >> "$EXISTED"
    mkdir -p "$TXN_DIR/backup"
    cp -Rp "${PATHS[$i]}" "$TXN_DIR/backup/$i"
  fi
done

atomic_copy() {
  local source="$1" target="$2"
  local temp="${target}.update-tmp.$$"
  mkdir -p "$(dirname "$target")"
  if ! cp -p "$source" "$temp"; then rm -f "$temp"; return 1; fi
  if ! mv -f "$temp" "$target"; then rm -f "$temp"; return 1; fi
}

substitute() {
  python3 - "$1" "$2" "$SCRIPTS_DIR" "$LABEL_D" "$LABEL_W" "$SENDER" "$TZ_VALUE" "$SUFFIX" \
    "$ALERT_EMAIL" "$ALERT_COMMAND" "$MAIL_SENDER" "$SOURCE_DIR" <<'PYEOF'
import sys
(template, out, scripts_dir, label_d, label_w, sender, tz, suffix,
 alert_email, alert_cmd, mail_sender, source_dir) = sys.argv[1:]
with open(template, encoding='utf-8') as f: content = f.read()
for key, value in {
    '__SCRIPTS_DIR__': scripts_dir, '__LAUNCHD_LABEL_DAEMON__': label_d,
    '__LAUNCHD_LABEL_WATCHDOG__': label_w, '__SENDER_NAME__': sender,
    '__TZ__': tz, '__INBOX_SUFFIX__': suffix, '__ALERT_EMAIL__': alert_email,
    '__ALERT_COMMAND__': alert_cmd, '__MAIL_SENDER__': mail_sender,
    '__CLONE_DIR__': source_dir,
}.items(): content = content.replace(key, value)
with open(out, 'w', encoding='utf-8') as f: f.write(content)
PYEOF
}

atomic_dir() {
  local staged="$1" target="$2"
  local trash="$TXN_DIR/trash/dir-$(basename "$target")"
  mkdir -p "$(dirname "$target")"
  if [ -e "$target" ]; then mv "$target" "$trash"; fi
  mv "$staged" "$target"
}

UPDATE_STARTED=true
mkdir -p "$SCRIPTS_DIR/logs"
launchctl unload "$DAEMON_PLIST" 2>/dev/null || true
launchctl unload "$WATCHDOG_PLIST" 2>/dev/null || true
sleep 2

for file in daemon.mjs sync.mjs send.mjs send-document.mjs download_wa_photo.mjs \
  atomic-auth-state.mjs wa-fix.py wa-watchdog.sh run-daemon.sh; do
  atomic_copy "$TXN_DIR/payload/$file" "$SCRIPTS_DIR/$file"
done
mkdir -p "$SCRIPTS_DIR/lib" "$SCRIPTS_DIR/mcp"
atomic_copy "$TXN_DIR/payload/lib/baileys-compat.mjs" "$SCRIPTS_DIR/lib/baileys-compat.mjs"
atomic_copy "$TXN_DIR/payload/mcp/mcp-server.mjs" "$SCRIPTS_DIR/mcp/mcp-server.mjs"
for file in package.json package-lock.json; do atomic_copy "$TXN_DIR/payload/$file" "$SCRIPTS_DIR/$file"; done
for file in package.json package-lock.json; do atomic_copy "$TXN_DIR/payload/mcp/$file" "$SCRIPTS_DIR/mcp/$file"; done
atomic_dir "$TXN_DIR/payload/templates" "$SCRIPTS_DIR/templates"
atomic_copy "$TXN_DIR/payload/README.md" "$SCRIPTS_DIR/README.md"

if [ "$NEED_MAIN_NPM" = 1 ]; then
  if [ -e "$SCRIPTS_DIR/node_modules.prev" ]; then
    mv "$SCRIPTS_DIR/node_modules.prev" "$TXN_DIR/old-node_modules.prev"
    MAIN_OLD_PREV_MOVED=true
  fi
  if [ -e "$SCRIPTS_DIR/node_modules" ]; then
    mv "$SCRIPTS_DIR/node_modules" "$SCRIPTS_DIR/node_modules.prev"
    MAIN_PREV_MOVED=true
  fi
  mv "$MAIN_STAGE/node_modules" "$SCRIPTS_DIR/node_modules"
  MAIN_NEW_INSTALLED=true
fi
if [ "$NEED_MCP_NPM" = 1 ]; then
  if [ -e "$SCRIPTS_DIR/mcp/node_modules.prev" ]; then
    mv "$SCRIPTS_DIR/mcp/node_modules.prev" "$TXN_DIR/old-mcp-node_modules.prev"
    MCP_OLD_PREV_MOVED=true
  fi
  if [ -e "$SCRIPTS_DIR/mcp/node_modules" ]; then
    mv "$SCRIPTS_DIR/mcp/node_modules" "$SCRIPTS_DIR/mcp/node_modules.prev"
    MCP_PREV_MOVED=true
  fi
  mv "$MCP_STAGE/node_modules" "$SCRIPTS_DIR/mcp/node_modules"
  MCP_NEW_INSTALLED=true
fi

printf '%s\n' "$SOURCE_TO_REGISTER" > "$TXN_DIR/connector-source"
printf '%s\n' "$MCP_ENABLED" > "$TXN_DIR/mcp-enabled"
atomic_copy "$TXN_DIR/connector-source" "$SCRIPTS_DIR/.connector-source"
atomic_copy "$TXN_DIR/mcp-enabled" "$SCRIPTS_DIR/.mcp-enabled"
chmod +x "$SCRIPTS_DIR/run-daemon.sh" "$SCRIPTS_DIR/wa-watchdog.sh" "$SCRIPTS_DIR/wa-fix.py"

mkdir -p "$HOME/Library/LaunchAgents"
substitute "$SCRIPTS_DIR/templates/whatsapp-daemon.plist.template" "$TXN_DIR/daemon.plist"
substitute "$SCRIPTS_DIR/templates/whatsapp-watchdog.plist.template" "$TXN_DIR/watchdog.plist"
atomic_copy "$TXN_DIR/daemon.plist" "$DAEMON_PLIST"
atomic_copy "$TXN_DIR/watchdog.plist" "$WATCHDOG_PLIST"

if [ "$MCP_ENABLED" = true ]; then
  mkdir -p "$HOME/.claude"
  substitute "$SCRIPTS_DIR/templates/whatsapp-mcp.sh.template" "$TXN_DIR/whatsapp-mcp.sh"
  chmod +x "$TXN_DIR/whatsapp-mcp.sh"
  atomic_copy "$TXN_DIR/whatsapp-mcp.sh" "$HOME/.claude/whatsapp-mcp.sh"
fi

PLUGIN_SKILL=""
if [ -f "$HOME/.claude/plugins/installed_plugins.json" ]; then
  PLUGIN_SKILL="$(python3 - "$HOME/.claude/plugins/installed_plugins.json" <<'PYEOF' 2>/dev/null || true
import json,sys,pathlib
try: data=json.load(open(sys.argv[1],encoding='utf-8'))
except Exception: data={}
for key, entries in (data.get('plugins') or {}).items():
    if not key.startswith('whatsapp-vault-connector@'): continue
    for item in entries if isinstance(entries,list) else [entries]:
        candidate=pathlib.Path(item.get('installPath',''))/'skills/whatsapp-connector/SKILL.md'
        if candidate.is_file(): print(candidate); raise SystemExit
PYEOF
)"
fi
if [ -z "$PLUGIN_SKILL" ] || [ -n "${WA_FORCE_SKILL:-}" ]; then
  mkdir -p "$HOME/.claude/skills/whatsapp-recovery"
  substitute "$SCRIPTS_DIR/templates/SKILL.md.template" "$TXN_DIR/recovery-skill.md"
  atomic_copy "$TXN_DIR/recovery-skill.md" "$HOME/.claude/skills/whatsapp-recovery/SKILL.md"
fi

# Replace the currently running updater by renaming a completed temporary file.
atomic_copy "$TXN_DIR/payload/update.sh" "$SCRIPTS_DIR/update.sh"
launchctl load "$DAEMON_PLIST"
launchctl load "$WATCHDOG_PLIST"
sleep 8
WHATSAPP_DAEMON_LABEL="$LABEL_D" WHATSAPP_WATCHDOG_LABEL="$LABEL_W" python3 "$SCRIPTS_DIR/wa-fix.py" doctor || true

COMMITTED=true
echo "update: complete from $SOURCE_DIR; MCP=$MCP_ENABLED; authentication directory preserved"
