#!/bin/bash
# whatsapp-vault-connector updater. Safe for an extracted ZIP or a registered checkout.
set -euo pipefail

PKG_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_ARG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --source)
      [ "$#" -ge 2 ] || { echo "update: --source needs a directory" >&2; exit 2; }
      SOURCE_ARG="$2"; shift 2 ;;
    *) echo "usage: $0 [--source <checkout-or-extracted-package>]" >&2; exit 2 ;;
  esac
done

LABEL_D="${WHATSAPP_DAEMON_LABEL:-com.whatsapp-connector.daemon}"
LABEL_W="${WHATSAPP_WATCHDOG_LABEL:-com.whatsapp-connector.watchdog}"
DAEMON_PLIST="$HOME/Library/LaunchAgents/${LABEL_D}.plist"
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
elif [ -n "$REGISTERED_SOURCE" ] && [ -d "$REGISTERED_SOURCE" ]; then
  SOURCE_DIR="$(cd "$REGISTERED_SOURCE" && pwd)"
  USE_REGISTERED_SOURCE=true
elif [ -f "$PKG_DIR/scripts/package-lock.json" ]; then
  SOURCE_DIR="$PKG_DIR"
else
  echo "update: source unavailable. Run update.sh from the new checkout/ZIP or pass --source <directory>" >&2
  echo "update: recovery: extract whatsapp-vault-connector-v3.1.0-mac.zip and rerun its update.sh with --source pointing to that folder" >&2
  exit 1
fi

SOURCE_SCRIPTS="$SOURCE_DIR/scripts"
if [ ! -f "$SOURCE_SCRIPTS/package.json" ] || [ ! -f "$SOURCE_SCRIPTS/package-lock.json" ] \
  || [ ! -f "$SOURCE_SCRIPTS/daemon.mjs" ] || [ ! -f "$SOURCE_DIR/templates/whatsapp-daemon.plist.template" ] \
  || [ ! -f "$SOURCE_DIR/update.sh" ]; then
  echo "update: source is incomplete: $SOURCE_DIR" >&2
  echo "update: expected scripts/package.json, package-lock.json, daemon.mjs, templates/ and update.sh" >&2
  exit 1
fi
for required in daemon.mjs sync.mjs mcp-server.mjs send.mjs send-document.mjs download_wa_photo.mjs \
  atomic-auth-state.mjs wa-fix.py wa-watchdog.sh run-daemon.sh lib/baileys-compat.mjs; do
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
if [ ! -f "$SOURCE_DIR/README.md" ]; then echo "update: source is incomplete; missing README.md" >&2; exit 1; fi

# A registered checkout follows main. Explicit --source is an exact source snapshot,
# which also supports a ZIP extraction with no Git metadata.
if [ "$USE_REGISTERED_SOURCE" = true ] && [ -d "$SOURCE_DIR/.git" ]; then
  git -C "$SOURCE_DIR" pull --ff-only origin main
fi

# Read installed settings before replacing code or templates.
SENDER="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:WA_SENDER_NAME' "$DAEMON_PLIST" 2>/dev/null || echo Me)"
TZ_VALUE="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:WA_TZ' "$DAEMON_PLIST" 2>/dev/null || echo America/Bogota)"
WATCHDOG_PLIST="$HOME/Library/LaunchAgents/${LABEL_W}.plist"
wd_env() { /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:$1" "$WATCHDOG_PLIST" 2>/dev/null || echo ''; }
ALERT_EMAIL="$(wd_env ALERT_EMAIL)"
ALERT_COMMAND="$(wd_env WA_ALERT_COMMAND)"
MAIL_SENDER="$(wd_env WA_MAIL_SENDER)"
SUFFIX="$(python3 -c "import plistlib,sys; d=plistlib.load(open(sys.argv[1],'rb')); sys.stdout.write(d.get('EnvironmentVariables',{}).get('WA_INBOX_SUFFIX',''))" "$DAEMON_PLIST" 2>/dev/null || true)"

if [ -f "$SCRIPTS_DIR/.mcp-enabled" ]; then
  MCP_ENABLED="$(cat "$SCRIPTS_DIR/.mcp-enabled")"
elif [ -f "$HOME/.claude/whatsapp-mcp.sh" ]; then
  # Before 3.1.0 every install included MCP. Preserve that existing choice once.
  MCP_ENABLED=true
else
  MCP_ENABLED=false
fi
case "$MCP_ENABLED" in true|false) ;; *) echo "update: invalid MCP preference in $SCRIPTS_DIR/.mcp-enabled" >&2; exit 1 ;; esac
NEED_NPM=0
if [ ! -f "$SCRIPTS_DIR/package-lock.json" ] || ! cmp -s "$SOURCE_SCRIPTS/package-lock.json" "$SCRIPTS_DIR/package-lock.json"; then NEED_NPM=1; fi

mkdir -p "$SCRIPTS_DIR/logs"
launchctl unload "$DAEMON_PLIST" 2>/dev/null || true
launchctl unload "$WATCHDOG_PLIST" 2>/dev/null || true
sleep 2

for f in daemon.mjs sync.mjs mcp-server.mjs send.mjs send-document.mjs download_wa_photo.mjs \
  atomic-auth-state.mjs wa-fix.py wa-watchdog.sh run-daemon.sh package.json package-lock.json; do
  cp "$SOURCE_SCRIPTS/$f" "$SCRIPTS_DIR/$f"
done
mkdir -p "$SCRIPTS_DIR/lib" "$SCRIPTS_DIR/templates"
cp "$SOURCE_SCRIPTS/lib/baileys-compat.mjs" "$SCRIPTS_DIR/lib/baileys-compat.mjs"
cp "$SOURCE_DIR/templates/"* "$SCRIPTS_DIR/templates/"
cp "$SOURCE_DIR/update.sh" "$SCRIPTS_DIR/update.sh"
cp "$SOURCE_DIR/README.md" "$SCRIPTS_DIR/README.md"
printf '%s\n' "$SOURCE_DIR" > "$SCRIPTS_DIR/.connector-source"
chmod +x "$SCRIPTS_DIR/run-daemon.sh" "$SCRIPTS_DIR/wa-watchdog.sh" "$SCRIPTS_DIR/wa-fix.py" "$SCRIPTS_DIR/update.sh"

if [ "$NEED_NPM" = 1 ]; then
  if [ "$MCP_ENABLED" = true ]; then
    (cd "$SCRIPTS_DIR" && npm ci --omit=dev)
  else
    (cd "$SCRIPTS_DIR" && npm ci --omit=dev --omit=optional)
  fi
fi
printf '%s\n' "$MCP_ENABLED" > "$SCRIPTS_DIR/.mcp-enabled"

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

mkdir -p "$HOME/Library/LaunchAgents"
substitute "$SCRIPTS_DIR/templates/whatsapp-daemon.plist.template" "$DAEMON_PLIST"
substitute "$SCRIPTS_DIR/templates/whatsapp-watchdog.plist.template" "$WATCHDOG_PLIST"

if [ "$MCP_ENABLED" = true ]; then
  mkdir -p "$HOME/.claude"
  substitute "$SCRIPTS_DIR/templates/whatsapp-mcp.sh.template" "$HOME/.claude/whatsapp-mcp.sh"
  chmod +x "$HOME/.claude/whatsapp-mcp.sh"
  VAULT_ROOT="$(cd "$SCRIPTS_DIR/../.." && pwd)"
  MCP_JSON="$HOME/.mcp.json"
  [ -f "$VAULT_ROOT/.mcp.json" ] && MCP_JSON="$VAULT_ROOT/.mcp.json"
  python3 - "$MCP_JSON" "$HOME/.claude/whatsapp-mcp.sh" <<'PYEOF'
import json,sys
path,launcher=sys.argv[1:]
try: data=json.load(open(path,encoding='utf-8'))
except (OSError,ValueError): data={}
data.setdefault('mcpServers',{})['whatsapp']={'command':'bash','args':[launcher]}
with open(path,'w',encoding='utf-8') as f: json.dump(data,f,indent=2); f.write('\n')
PYEOF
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
  substitute "$SCRIPTS_DIR/templates/SKILL.md.template" "$HOME/.claude/skills/whatsapp-recovery/SKILL.md"
fi

launchctl load "$DAEMON_PLIST"
launchctl load "$WATCHDOG_PLIST"
sleep 8
WHATSAPP_DAEMON_LABEL="$LABEL_D" WHATSAPP_WATCHDOG_LABEL="$LABEL_W" python3 "$SCRIPTS_DIR/wa-fix.py" doctor || true
echo "update: complete from $SOURCE_DIR; MCP=$MCP_ENABLED; authentication state preserved"
