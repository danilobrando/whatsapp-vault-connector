#!/bin/bash
# wa-updater-protocol: 2
# no quitar; los actualizadores 3.1 lo exigen.
# Transactional updater for a registered checkout or an extracted Mac package.
set -Eeuo pipefail
trap '' PIPE
SELF_SHA="$(shasum -a 256 < "${BASH_SOURCE[0]}")"

PKG_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_ARG=""
ALLOW_BAILEYS_DOWNGRADE=false
ROLLBACK_MODE=false
RESTORE_AUTH_BACKUP=""
RESTORE_AUTH_LATEST=false
ORIGINAL_ARGS=("$@")
ORIGINAL_ARG_COUNT=$#
while [ "$#" -gt 0 ]; do
  case "$1" in
    --source)
      [ "$#" -ge 2 ] || { echo "update: --source needs a directory" >&2; exit 2; }
      SOURCE_ARG="$2"; shift 2 ;;
    --allow-baileys-downgrade)
      ALLOW_BAILEYS_DOWNGRADE=true; shift ;;
    --restore-auth)
      [ "$#" -ge 2 ] || { echo "update: --restore-auth needs a directory" >&2; exit 2; }
      RESTORE_AUTH_BACKUP="$2"; shift 2 ;;
    --restore-auth-latest)
      RESTORE_AUTH_LATEST=true; shift ;;
    --rollback)
      ROLLBACK_MODE=true; shift ;;
    *) echo "usage: $0 [--source <checkout-or-extracted-package>] [--allow-baileys-downgrade] [--rollback] [--restore-auth <dir> | --restore-auth-latest]" >&2; exit 2 ;;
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
# The copy installed inside a connector folder (used for --rollback and
# --restore-auth) must only act on that folder. Several installs can share a
# Mac; run without WHATSAPP_DAEMON_LABEL, a support install's updater would
# otherwise stop and replace the personal install found under the default label.
UPDATER_DIR="$(cd "$(dirname "$0")" && pwd -P)"
if [ -f "$UPDATER_DIR/daemon.mjs" ] && [ -f "$UPDATER_DIR/wa-fix.py" ] && ! [ "$UPDATER_DIR" -ef "$SCRIPTS_DIR" ]; then
  echo "update: this updater belongs to $UPDATER_DIR, but '$LABEL_D' runs $SCRIPTS_DIR." >&2
  echo "update: refusing to touch another install. Set WHATSAPP_DAEMON_LABEL and WHATSAPP_WATCHDOG_LABEL to this install's labels." >&2
  exit 1
fi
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
# The watchdog label defaults separately. With only WHATSAPP_DAEMON_LABEL set,
# the updater would unload, rewrite and reload ANOTHER install's watchdog.
if ! plist_is_ours_or_free "$WATCHDOG_PLIST" "$SCRIPTS_DIR"; then
  if [ -z "$(plist_owner_dir "$WATCHDOG_PLIST")" ]; then
    echo "update: $WATCHDOG_PLIST cannot be read (no watchdog path). If it is this install's, move it aside and run the update again; if another install on this Mac uses it, leave it and set WHATSAPP_WATCHDOG_LABEL to this install's label." >&2
    exit 1
  fi
  echo "update: '$LABEL_W' belongs to another install ($(plist_owner_dir "$WATCHDOG_PLIST")), not $SCRIPTS_DIR." >&2
  echo "update: refusing to touch another install. Set WHATSAPP_WATCHDOG_LABEL to this install's watchdog label." >&2
  exit 1
fi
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
# Last line when MCP is on but the launcher was not renewed. It never tells
# the person to delete a launcher that another install uses: doing so would
# break that install's WhatsApp tools and hand them to this account.
mcp_final_note() {
  local who blocker="$MCP_LAUNCHER" cls="$LAUNCHER_CLASS"
  if [ "$LAUNCHER_BACKUP_FAILED" = true ]; then
    printf 'WARNING: WhatsApp MCP tools for this install still use the old launcher %s: its copy %s.bak could not be written. Make %s.bak writable (or remove that copy) and run the update again.' "$MCP_LAUNCHER" "$MCP_LAUNCHER" "$MCP_LAUNCHER"
    return
  fi
  case "$cls" in foreign|unknown) ;; *) blocker="$SHARED_BLOCKER"; cls="$(global_class "$blocker" "$SCRIPTS_DIR")" ;; esac
  if [ "$cls" = unknown ]; then
    printf 'WARNING: WhatsApp MCP tools for this install may not work: %s was edited by hand and does not say which install uses it. If it belongs to this install, move it aside and run the update again. If another install on this Mac uses it, leave it in place: this install then has no MCP tools.' "$blocker"
  else
    who="$(global_owner_dir "$blocker")"
    printf 'NOTE: this install has no WhatsApp MCP tools. %s belongs to the install at %s and stays with it; do not delete it while that install is in use. A second account on the same Mac cannot have its own MCP tools until per-instance names exist; its daemon, watchdog and vault work normally.' "$blocker" "${who:-another folder}"
  fi
}
shared_plan

# A mkdir lock is shared by updates, rollback and credential restoration.
# exec preserves the PID; only that owner may reuse the lock on re-exec.
UPDATE_LOCK="$SCRIPTS_DIR/.update-lock"
STALE_OWNER=""
if [ "${WA_UPDATE_LOCK_PID:-}" = "$$" ] && [ "$(cat "$UPDATE_LOCK/owner-pid" 2>/dev/null || true)" = "$$" ]; then
  :
else
  STALE_OWNER="$(python3 - "$UPDATE_LOCK" "$$" <<'PYEOF'
import os, pathlib, sys, time
lock, pid = pathlib.Path(sys.argv[1]), int(sys.argv[2])
while True:
    try:
        lock.mkdir()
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
            alive = False
            if owner > 0:
                try: os.kill(owner, 0); alive = True
                except ProcessLookupError: pass
                except PermissionError: alive = True
            # Give a newly-created lock time to publish its owner.
            if (alive or (owner == 0 and time.time() - started < 5)) and time.time() - started <= 2 * 60 * 60:
                print(f'update: another update or rollback holds {lock}', file=sys.stderr)
                raise SystemExit(1)
            if lock.stat().st_ino != identity.st_ino: continue
            stale = lock.with_name(f'.update-lock.stale-{time.time_ns()}')
            lock.rename(stale)
            print(f'update: stale lock moved to {stale}; recovering interrupted transaction before continuing', file=sys.stderr)
            print(owner)
        except FileNotFoundError:
            continue
PYEOF
)"
fi
export WA_UPDATE_LOCK_PID=$$
release_update_lock() {
  if [ "$(cat "$UPDATE_LOCK/owner-pid" 2>/dev/null || true)" = "$$" ]; then
    rm -f "$UPDATE_LOCK/owner-pid" "$UPDATE_LOCK/started-at"
    rmdir "$UPDATE_LOCK" 2>/dev/null || true
  fi
}
trap release_update_lock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# A killed updater cannot run EXIT. Recover its own durable transaction before
# selecting any confirmed rollback snapshot or allowing another update.
trap '' TERM INT HUP
python3 - "$SCRIPTS_DIR" "$STALE_OWNER" "$DAEMON_PLIST" "$WATCHDOG_PLIST" <<'PYEOF'
import json, os, pathlib, shutil, subprocess, sys
root = pathlib.Path(sys.argv[1])
stale_owners = set(sys.argv[2].splitlines())
plists = sys.argv[3:]
_SHARED = ('/.claude/whatsapp-mcp.sh', '/.claude/skills/whatsapp-recovery/SKILL.md')
def shared_class(path, scripts):
    """own | own-edited | free | stale | foreign | unknown for a shared ~/.claude file.

    own: names this install's folder in a known form. own-edited: no known
    form, but a non-comment line names this folder exactly. free: absent.
    stale: names an absolute folder that no longer exists. foreign: names
    another existing folder. unknown: anything else (hand-edited, $VAR, ~).
    """
    import os, re
    if not os.path.isfile(path): return "free"
    try: text = open(path, encoding="utf-8", errors="replace").read()
    except OSError: return "unknown"
    lines = "\n".join(re.sub(r"\s+#[^\"']*$", "", l) for l in text.splitlines() if not l.lstrip().startswith("#"))
    for pat in (r'^SCRIPTS_DIR="([^"\n]+)"', r'^cd "([^"\n]+)" && exec node', r'python3 "([^"\n]+)/wa-fix\.py"'):
        m = re.search(pat, lines, re.M)
        if not m: continue
        owner = m.group(1)
        if not owner.startswith("/") or "$" in owner or "~" in owner: break
        if not os.path.exists(owner): return "stale"
        try: return "own" if os.path.samefile(owner, scripts) else "foreign"
        except OSError: return "unknown"
    s = str(scripts).rstrip("/")
    if re.search(r"[\"']" + re.escape(s) + r"(?=[/\"'])|(?:^|[\s=])" + re.escape(s) + r"(?=[/\s;&|)]|$)", lines, re.M): return "own-edited"
    return "unknown"
def shared_not_ours(target, scripts):
    """A shared ~/.claude file this install must not restore or remove NOW."""
    return str(target).endswith(_SHARED) and shared_class(str(target), str(scripts)) in ('foreign', 'unknown')
def exists(p): return p.exists() or p.is_symlink()
def remove(p):
    if p.is_dir() and not p.is_symlink(): shutil.rmtree(p)
    else: p.unlink(missing_ok=True)
def copy(src, dst):
    if src.is_dir() and not src.is_symlink(): shutil.copytree(src, dst, symlinks=True)
    elif src.is_symlink(): dst.symlink_to(os.readlink(src))
    else: shutil.copy2(src, dst)
def job(action, plist):
    return subprocess.run(['launchctl', action, plist], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode
for txn in sorted(root.glob('.update-txn.*')):
    if not txn.is_dir() or (txn / 'rollback-failed').exists(): continue
    try: owner = (txn / 'owner-pid').read_text().strip()
    except OSError: continue
    if owner not in stale_owners:
        try: os.kill(int(owner), 0); continue
        except ProcessLookupError: pass
        except (ValueError, PermissionError): continue
    journal = txn / 'recovery.json'
    if not journal.exists():
        # Pre-journal staging has not touched live files. R5 pending transactions
        # lack the journal: preserve them and stop instead of guessing at trees.
        pending = list((root / '.update-prev').glob(f'.pending-*-{owner}'))
        if pending and not (txn / 'journal-format').exists():
            raise SystemExit(f'update: interrupted transaction lacks recovery journal; preserved at {txn}')
        for item in pending: shutil.rmtree(item)
        shutil.rmtree(txn)
        continue
    recovery = json.loads(journal.read_text())
    pending, confirmed = pathlib.Path(recovery['pending']), pathlib.Path(recovery['confirmed'])
    if confirmed.is_dir():
        shutil.rmtree(txn)
        continue
    if not (txn / 'started').exists():
        if pending.exists(): shutil.rmtree(pending)
        shutil.rmtree(txn)
        continue
    print(f'update: recovering interrupted transaction {txn}', flush=True)
    for plist in plists: job('unload', plist)
    try:
        def replace_from_saved(saved, target):
            staged = target.with_name(f'.{target.name}.interrupted-dependency-{owner}')
            if exists(staged): remove(staged)
            copy(saved, staged)
            if exists(target): remove(target)
            staged.replace(target)
        def identity(p):
            if not exists(p): return None
            stat = p.lstat()
            return [stat.st_dev, stat.st_ino]
        for dep in recovery['dependencies']:
            if not dep['changed']: continue
            live, prev = root / dep['name'], root / (dep['name'] + '.prev')
            saved_live = txn / ('recovery-live-' + dep['name'].replace('/', '-'))
            saved_prev = txn / ('recovery-prev-' + dep['name'].replace('/', '-'))
            candidates = [live, prev, txn / dep['old_prev'], saved_live, saved_prev]
            # Renames preserve identity. Locate both original trees even if the
            # kill landed between mv and a shell flag, or during EXIT rollback.
            for key, saved in (('live_identity', saved_live), ('prev_identity', saved_prev)):
                if dep[key] is None: continue
                original = next((p for p in candidates if identity(p) == dep[key]), None)
                if original is None: raise RuntimeError(f'missing original dependency tree: {dep["name"]} {key}')
                if original != saved: original.replace(saved)
            for key, saved, target in (('live_identity', saved_live, live), ('prev_identity', saved_prev, prev)):
                if dep[key] is not None:
                    replace_from_saved(saved, target)
                elif exists(target): remove(target)
        for i, entry in enumerate(recovery['entries']):
            target = pathlib.Path(entry['path'])
            if shared_not_ours(target, root): continue
            staged = target.with_name(f'.{target.name}.interrupted-restore-{owner}')
            if exists(staged): remove(staged)
            if entry['existed']:
                target.parent.mkdir(parents=True, exist_ok=True)
                copy(txn / 'backup' / str(i), staged)
            if exists(target): remove(target)
            if entry['existed']: staged.replace(target)
            # A kill during atomic_copy can leave a partial sibling temp.
            temp = pathlib.Path(str(target) + f'.update-tmp.{owner}')
            if exists(temp): remove(temp)
    except Exception as err:
        # Keep journal/backups retryable; do not start a different transaction.
        raise SystemExit(f'update: interrupted recovery failed; preserved at {txn}: {err}')
    finally:
        loaded = [job('load', plist) for plist in plists]
    if any(loaded): raise SystemExit(f'update: could not reload jobs; preserved at {txn}')
    if pending.exists(): shutil.rmtree(pending)
    shutil.rmtree(txn)
    print('update: interrupted transaction rolled back; previous bytes and launchd jobs restored', flush=True)
PYEOF
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

PRE_UPDATE_LOGGED_OUT="$(python3 - "$SCRIPTS_DIR/.daemon_heartbeat" "$SCRIPTS_DIR/.wa-logged-out" <<'PYEOF'
import json, pathlib, sys
heartbeat, marker = map(pathlib.Path, sys.argv[1:])
logged_out = marker.exists()
try:
    logged_out = logged_out or str(json.loads(heartbeat.read_text()).get('state', '')).upper() in ('LOGGED_OUT', 'LOGGEDOUT')
except (OSError, ValueError, TypeError):
    pass
print('1' if logged_out else '0')
PYEOF
)"

wait_for_daemon() {
  local seconds="${WA_UPDATE_HEALTH_SECONDS:-45}" elapsed=0 seen_pid="" sample status
  local connected_count=0 last_token="" last_fresh="" current_pid connected token logged_out retries=0
  case "$seconds" in ''|*[!0-9]*) echo "update: WA_UPDATE_HEALTH_SECONDS must be a non-negative integer" >&2; return 2 ;; esac
  while :; do
    status=0
    sample="$(python3 - "$SCRIPTS_DIR/.daemon_heartbeat" "${WA_UPDATE_HEARTBEAT_MAX_AGE_SECONDS:-25}" "$seen_pid" "$PRE_UPDATE_LOGGED_OUT" <<'PYEOF'
import json, os, pathlib, sys, time
p = pathlib.Path(sys.argv[1])
if sys.argv[3]:
    try: os.kill(int(sys.argv[3]), 0)
    except OSError: raise SystemExit(2)
try:
    # fstat refers to the same inode as the bytes, including across rename.
    with p.open(encoding='utf-8') as stream:
        data = json.load(stream)
        stamp = os.fstat(stream.fileno()).st_mtime_ns
    logged_out = str(data.get('state', '')).upper() in ('LOGGED_OUT', 'LOGGEDOUT')
    if logged_out and sys.argv[4] != '1': raise SystemExit(2)
    pid = int(data['pid'])
    if pid <= 0: raise ValueError('invalid PID')
    os.kill(pid, 0)
    if sys.argv[3] and pid != int(sys.argv[3]): raise SystemExit(2)
    age = time.time() - stamp / 1e9
    if not 0 <= age <= int(sys.argv[2]): raise SystemExit(1)
    print(pid, 1 if data.get('connected') is True else 0, stamp, 1 if logged_out else 0)
except json.JSONDecodeError:
    raise SystemExit(3)
except (OSError, ValueError, KeyError, TypeError):
    raise SystemExit(1)
PYEOF
)" || status=$?
    if [ "$status" = 2 ]; then
      echo "update: daemon died or reported logged out during the health window" >&2
      return 1
    fi
    if [ "$status" = 0 ]; then
      read -r current_pid connected token logged_out <<< "$sample"
      seen_pid="$current_pid"
      last_fresh="$token"
      if [ "$logged_out" = 1 ] && [ "$PRE_UPDATE_LOGGED_OUT" = 1 ]; then
        echo "update: daemon remains logged out; re-pairing is needed"
        return 0
      fi
      if [ "$connected" = 1 ]; then
        if [ "$token" != "$last_token" ]; then connected_count=$((connected_count + 1)); fi
      else
        connected_count=0
      fi
      last_token="$token"
      if [ "$connected_count" -ge 2 ]; then return 0; fi
    else
      connected_count=0
    fi
    if [ "$elapsed" -ge "$seconds" ]; then
      # Retry a torn/invalid final JSON up to three times, then use the last
      # fresh heartbeat only while its PID is still alive and its age <= 25s.
      if [ "$status" = 3 ] && [ "$retries" -lt 3 ]; then
        retries=$((retries + 1))
      else
        if python3 - "$seen_pid" "$last_fresh" "${WA_UPDATE_HEARTBEAT_MAX_AGE_SECONDS:-25}" <<'PYEOF'
import os, sys, time
try:
    pid = int(sys.argv[1])
    if pid <= 0: raise ValueError('invalid PID')
    os.kill(pid, 0)
    age = time.time() - int(sys.argv[2]) / 1e9
    raise SystemExit(0 if 0 <= age <= int(sys.argv[3]) else 1)
except (ValueError, OSError): raise SystemExit(1)
PYEOF
        then return 0; fi
        break
      fi
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  echo "update: daemon did not produce a live heartbeat within ${seconds}s" >&2
  return 1
}

AUTH_BACKUP="$(python3 - "$SCRIPTS_DIR" <<'PYEOF'
import pathlib, sys
items = [p for p in pathlib.Path(sys.argv[1]).glob('baileys_auth_backup_*') if p.is_dir()]
if items: print(max(items, key=lambda p: p.stat().st_mtime_ns))
PYEOF
)"
if [ "$RESTORE_AUTH_LATEST" = true ]; then
  [ -z "$RESTORE_AUTH_BACKUP" ] || { echo "update: choose one restore-auth option" >&2; exit 2; }
  [ -n "$AUTH_BACKUP" ] || { echo "update: no credentials backup found" >&2; exit 1; }
  RESTORE_AUTH_BACKUP="$AUTH_BACKUP"
fi
if [ -n "$RESTORE_AUTH_BACKUP" ]; then
  [ -d "$RESTORE_AUTH_BACKUP" ] && [ -f "$RESTORE_AUTH_BACKUP/creds.json" ] || {
    echo "update: invalid credentials backup: $RESTORE_AUTH_BACKUP" >&2; exit 1;
  }
  [ -z "$SOURCE_ARG" ] && [ "$ALLOW_BAILEYS_DOWNGRADE" = false ] || {
    echo "update: restore-auth cannot be combined with update options" >&2; exit 2;
  }
fi
show_auth_backup() {
  if [ -n "$AUTH_BACKUP" ] && [ -z "$RESTORE_AUTH_BACKUP" ]; then
    echo "update: credentials backup available at $AUTH_BACKUP"
    printf 'update: to restore it explicitly, run: bash %q --restore-auth %q\n' "$PKG_DIR/update.sh" "$AUTH_BACKUP"
  fi
}

if [ "$ROLLBACK_MODE" = true ] || [ -n "$RESTORE_AUTH_BACKUP" ]; then
  [ -z "$SOURCE_ARG" ] && [ "$ALLOW_BAILEYS_DOWNGRADE" = false ] || {
    echo "update: --rollback cannot be combined with other options" >&2; exit 2;
  }
  PREV_DIR=""
  if [ "$ROLLBACK_MODE" = true ]; then
  PREV_ROOT="$SCRIPTS_DIR/.update-prev"
  PREV_DIR="$(python3 - "$PREV_ROOT" <<'PYEOF'
import pathlib, sys
root = pathlib.Path(sys.argv[1])
items = [p for p in root.iterdir() if p.is_dir() and not p.name.startswith('.') and (p / 'manifest.json').is_file()] if root.is_dir() else []
if items:
    print(max(items, key=lambda p: p.stat().st_mtime_ns))
PYEOF
)"
  if [ -z "$PREV_DIR" ]; then
    LEGACY_SOURCE="$(cat "$SCRIPTS_DIR/.connector-source" 2>/dev/null || true)"
    if [ ! -d "$LEGACY_SOURCE/.git" ] && [ -d "$PKG_DIR/.git" ]; then LEGACY_SOURCE="$PKG_DIR"; fi
    if [ -d "$LEGACY_SOURCE/.git" ]; then
      python3 - "$LEGACY_SOURCE" "$SCRIPTS_DIR" "$AUTH_BACKUP" "$DAEMON_PLIST" "$WATCHDOG_PLIST" <<'PYEOF'
import shlex, sys
clone, scripts, backup, daemon, watchdog = map(shlex.quote, sys.argv[1:])
print('update: legacy clone: no automatic rollback. Manual recovery only; nothing below is executed.')
print('If Baileys 6.7.24 rejects the session, scan a new QR, or return manually to v2.12.1:')
print(f'launchctl unload {daemon}')
print(f'launchctl unload {watchdog}')
print(f'git -C {clone} checkout v2.12.1')
print(f'git -C {clone} archive v2.12.1 scripts | tar -x --strip-components=1 -C {scripts}')
print(f'cd {scripts} && npm ci --omit=dev  # package-lock.json from v2.12.1')
if sys.argv[3]:
    print(f'mv {scripts}/baileys_auth {scripts}/baileys_auth_before_manual_$(date +%Y%m%d%H%M%S)-$$')
    print(f'cp -Rp {backup} {scripts}/baileys_auth')
print(f'launchctl load {daemon}')
print(f'launchctl load {watchdog}')
print('Do not run the legacy update.sh: it pulls main again. Preserve any local clone changes before checkout.')
PYEOF
      exit 0
    fi
    echo "update: no successful update snapshot found in $PREV_ROOT" >&2
    show_auth_backup
    exit 1
  fi
  [ ! -f "$PREV_DIR/consumed" ] || { echo "update: snapshot already consumed: $PREV_DIR" >&2; exit 1; }
  fi
  show_auth_backup
  launchctl unload "$DAEMON_PLIST" >/dev/null 2>&1 || true
  launchctl unload "$WATCHDOG_PLIST" >/dev/null 2>&1 || true
  trap '' TERM INT HUP
  if python3 - "$SCRIPTS_DIR" "$PREV_DIR" "$RESTORE_AUTH_BACKUP" <<'PYEOF'
import json, os, pathlib, shutil, subprocess, sys, time
scripts = pathlib.Path(sys.argv[1])
snapshot = pathlib.Path(sys.argv[2]) if sys.argv[2] else None
auth_backup = pathlib.Path(sys.argv[3]) if sys.argv[3] else None
manifest = json.loads((snapshot / 'manifest.json').read_text(encoding='utf-8')) if snapshot else {'entries': [], 'dependencies': []}
work = (snapshot or scripts) / f".rollback-{time.strftime('%Y%m%d%H%M%S')}-{os.getpid()}"
prepared, current = work / 'prepared', work / 'current'
prepared.mkdir(parents=True)
current.mkdir()
entries = manifest['entries']

_SHARED = ('/.claude/whatsapp-mcp.sh', '/.claude/skills/whatsapp-recovery/SKILL.md')
def shared_class(path, scripts):
    """own | own-edited | free | stale | foreign | unknown for a shared ~/.claude file.

    own: names this install's folder in a known form. own-edited: no known
    form, but a non-comment line names this folder exactly. free: absent.
    stale: names an absolute folder that no longer exists. foreign: names
    another existing folder. unknown: anything else (hand-edited, $VAR, ~).
    """
    import os, re
    if not os.path.isfile(path): return "free"
    try: text = open(path, encoding="utf-8", errors="replace").read()
    except OSError: return "unknown"
    lines = "\n".join(re.sub(r"\s+#[^\"']*$", "", l) for l in text.splitlines() if not l.lstrip().startswith("#"))
    for pat in (r'^SCRIPTS_DIR="([^"\n]+)"', r'^cd "([^"\n]+)" && exec node', r'python3 "([^"\n]+)/wa-fix\.py"'):
        m = re.search(pat, lines, re.M)
        if not m: continue
        owner = m.group(1)
        if not owner.startswith("/") or "$" in owner or "~" in owner: break
        if not os.path.exists(owner): return "stale"
        try: return "own" if os.path.samefile(owner, scripts) else "foreign"
        except OSError: return "unknown"
    s = str(scripts).rstrip("/")
    if re.search(r"[\"']" + re.escape(s) + r"(?=[/\"'])|(?:^|[\s=])" + re.escape(s) + r"(?=[/\s;&|)]|$)", lines, re.M): return "own-edited"
    return "unknown"
def shared_not_ours(target, scripts):
    """A shared ~/.claude file this install must not restore or remove NOW."""
    return str(target).endswith(_SHARED) and shared_class(str(target), str(scripts)) in ('foreign', 'unknown')

def copy_any(src, dst):
    if src.is_dir() and not src.is_symlink():
        shutil.copytree(src, dst, symlinks=True)
    elif src.is_symlink():
        os.symlink(os.readlink(src), dst)
    else:
        shutil.copy2(src, dst, follow_symlinks=False)

def remove_any(p):
    if p.is_dir() and not p.is_symlink(): shutil.rmtree(p)
    else: p.unlink(missing_ok=True)

def dependency_version(tree):
    pkg = tree / '@whiskeysockets/baileys/package.json'
    return json.loads(pkg.read_text())['version'] if pkg.is_file() else None

def swap_dependency(dep):
    name = dep['name']
    if not dep['moved']: return False
    live = scripts / name
    old = scripts / (name + '.prev')
    if not old.exists(): return False
    if dependency_version(old) != dep['baileys_version']:
        raise RuntimeError(f'dependency version mismatch for {old}; refusing rollback')
    new_slot = work / (name.replace('/', '-') + '.new')
    had_live = live.exists() or live.is_symlink()
    if had_live: os.replace(live, new_slot)
    try:
        os.replace(old, live)
        if had_live: os.replace(new_slot, old)
    except Exception:
        if live.exists() or live.is_symlink(): os.replace(live, old)
        if had_live and (new_slot.exists() or new_slot.is_symlink()): os.replace(new_slot, live)
        raise
    swapped_deps.append((live, old, new_slot, had_live))
    return True

changed = []
deps = []
swapped_deps = []
staged_paths = []
auth_new = None
try:
    if snapshot and 'dependencies' not in manifest:
        raise RuntimeError('snapshot lacks dependency provenance; manual recovery required')
    for dep in manifest['dependencies']:
        deps.append((dep, swap_dependency(dep)))
    for i, entry in enumerate(entries):
        target = pathlib.Path(entry['path'])
        if not target.is_absolute(): raise RuntimeError(f"unsafe rollback path: {target}")
        if shared_not_ours(target, scripts): continue
        target.parent.mkdir(parents=True, exist_ok=True)
        saved = snapshot / 'backup' / str(i)
        staged = target.parent / f".{target.name}.update-rollback-new-{os.getpid()}-{i}"
        staged_paths.append(staged)
        if entry['existed']:
            if not saved.exists() and not saved.is_symlink(): raise RuntimeError(f"missing saved file: {saved}")
            copy_any(saved, staged)
        if target.exists() or target.is_symlink():
            old = current / str(i)
            old.parent.mkdir(parents=True, exist_ok=True)
            copy_any(target, old)
            remove_any(target)
        else:
            old = None
        changed.append((target, old, entry['existed']))
        if entry['existed']:
            target.parent.mkdir(parents=True, exist_ok=True)
            os.replace(staged, target)
    if auth_backup:
        ignore = scripts / '.gitignore'
        text = ignore.read_text() if ignore.exists() else ''
        for entry in ('baileys_auth_before_*/', '.baileys_auth.restore-*/'):
            if entry not in text.splitlines(): text = text.rstrip('\n') + '\n' + entry + '\n'
        ignore.write_text(text)
        auth = scripts / 'baileys_auth'
        auth_new = scripts / f".baileys_auth.restore-{os.getpid()}"
        auth_old = scripts / f"baileys_auth_before_rollback_{time.strftime('%Y%m%d%H%M%S')}-{os.getpid()}"
        copy_any(auth_backup, auth_new)
        for base, dirs, files in os.walk(auth_new):
            os.chmod(base, 0o700)
            for filename in files:
                item = os.path.join(base, filename)
                if not os.path.islink(item): os.chmod(item, 0o600)
        if auth.exists():
            os.replace(auth, auth_old)
            try: subprocess.run(['tmutil', 'addexclusion', str(auth_old)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
            except (OSError, subprocess.TimeoutExpired): pass
        try: os.replace(auth_new, auth)
        except Exception:
            if auth_old.exists(): os.replace(auth_old, auth)
            raise
except Exception as err:
    if auth_new is not None:
        try: remove_any(auth_new)
        except Exception: pass
    for staged in staged_paths:
        try: remove_any(staged)
        except Exception: pass
    for target, old, existed in reversed(changed):
        try:
            if target.exists() or target.is_symlink(): remove_any(target)
            if old and (old.exists() or old.is_symlink()):
                restore = target.parent / f".{target.name}.update-rollback-restore-{os.getpid()}"
                copy_any(old, restore)
                os.replace(restore, target)
        except Exception: pass
    for live, old, new_slot, had_live in reversed(swapped_deps):
        try:
            if had_live:
                if old.exists() or old.is_symlink(): os.replace(old, new_slot)
                if live.exists() or live.is_symlink(): os.replace(live, old)
                if new_slot.exists() or new_slot.is_symlink(): os.replace(new_slot, live)
            elif live.exists() or live.is_symlink():
                os.replace(live, old)
        except Exception: pass
    print(f"update: rollback failed; recovery material remains at {work}: {err}", file=sys.stderr)
    raise SystemExit(1)

if snapshot:
    (snapshot / 'consumed').write_text('restored; do not swap dependencies again\n')
    print(f'update: restored programs and launch agents from {snapshot}')
for dep, swapped in deps:
    if dep['changed'] and not swapped:
        folder = scripts / pathlib.Path(dep['name']).parent
        print(f"update: previous dependency tree is unavailable; run: cd {__import__('shlex').quote(str(folder))} && npm ci --omit=dev")
if auth_backup: print(f"update: credentials restored from {auth_backup}; the prior live directory remains beside it.")
shutil.rmtree(work, ignore_errors=True)
PYEOF
  then
    rm -f "$SCRIPTS_DIR/.daemon_heartbeat"
    launchctl load "$DAEMON_PLIST" >/dev/null 2>&1 || true
    launchctl load "$WATCHDOG_PLIST" >/dev/null 2>&1 || true
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    if ! wait_for_daemon; then
      if [ "$ROLLBACK_MODE" = true ]; then
        echo "update: rollback restored files but daemon health failed; inspect logs before restarting" >&2
      else
        echo "update: credentials restored but daemon health failed; inspect logs before restarting" >&2
      fi
      exit 1
    fi
    exit 0
  else
    launchctl load "$DAEMON_PLIST" >/dev/null 2>&1 || true
    launchctl load "$WATCHDOG_PLIST" >/dev/null 2>&1 || true
    exit 1
  fi
fi

python3 - "$SCRIPTS_DIR" <<'PYEOF'
import pathlib, shutil, sys, time
root = pathlib.Path(sys.argv[1])
cutoff = time.time() - 24 * 60 * 60
for item in root.glob('.update-txn.*'):
    try:
        if item.is_dir() and not (item / 'rollback-failed').exists() and item.stat().st_mtime < cutoff:
            shutil.rmtree(item)
    except OSError:
        pass
PYEOF

REGISTERED_SOURCE="$(cat "$SCRIPTS_DIR/.connector-source" 2>/dev/null || true)"
USE_REGISTERED_SOURCE=false
if [ -n "$SOURCE_ARG" ]; then
  SOURCE_DIR="$(cd "$SOURCE_ARG" 2>/dev/null && pwd)" || {
    echo "update: source directory does not exist: $SOURCE_ARG" >&2; exit 1;
  }
elif [ -f "$PKG_DIR/scripts/package-lock.json" ] && [ -d "$PKG_DIR/templates" ]; then
  SOURCE_DIR="$PKG_DIR"
  if { [ -n "$REGISTERED_SOURCE" ] && [ "$SOURCE_DIR" = "$REGISTERED_SOURCE" ]; } || { [ -z "$REGISTERED_SOURCE" ] && [ -d "$PKG_DIR/.git" ]; }; then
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
# A registered checkout follows main. Explicit --source is an exact snapshot.
if [ "$USE_REGISTERED_SOURCE" = true ] && [ -d "$SOURCE_DIR/.git" ] && [ "${WA_UPDATE_REEXEC:-0}" != 1 ]; then
  git -C "$SOURCE_DIR" pull --ff-only origin main
fi

# A clone's installed updater is frozen at its install version. Once pull has
# fetched a newer updater, hand the transaction to that copy exactly once.
SOURCE_PROTOCOL="$(sed -n 's/^# wa-updater-protocol: \([0-9][0-9]*\)$/\1/p' "$SOURCE_DIR/update.sh" 2>/dev/null | head -n 1)"
if ! [ "${SOURCE_PROTOCOL:-0}" -ge 2 ] 2>/dev/null; then
  echo "update: source is incomplete; update.sh lacks updater protocol 2" >&2; exit 1
fi
if [ "${WA_UPDATE_REEXEC:-0}" != 1 ] && [ "$(shasum -a 256 < "$SOURCE_DIR/update.sh")" != "$SELF_SHA" ]; then
  export WA_UPDATE_REEXEC=1
  if [ "$ORIGINAL_ARG_COUNT" -gt 0 ]; then
    exec bash "$SOURCE_DIR/update.sh" "${ORIGINAL_ARGS[@]}"
  else
    exec bash "$SOURCE_DIR/update.sh"
  fi
fi

# Validate after pull/re-exec so a newly introduced or removed file is judged
# against the current checkout, not the stale updater's pre-pull view.
for required in package.json package-lock.json daemon.mjs sync.mjs send.mjs send-document.mjs \
  download_wa_photo.mjs atomic-auth-state.mjs wa-fix.py wa-watchdog.sh run-daemon.sh \
  lib/baileys-compat.mjs lib/auth-version-backup.mjs mcp/mcp-server.mjs mcp/package.json mcp/package-lock.json; do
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

SENDER="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:WA_SENDER_NAME' "$DAEMON_PLIST" 2>/dev/null || echo Me)"
TZ_VALUE="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:WA_TZ' "$DAEMON_PLIST" 2>/dev/null || echo America/Bogota)"
wd_env() { /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:$1" "$WATCHDOG_PLIST" 2>/dev/null || echo ''; }
ALERT_EMAIL="$(wd_env ALERT_EMAIL)"
ALERT_COMMAND="$(wd_env WA_ALERT_COMMAND)"
MAIL_SENDER="$(wd_env WA_MAIL_SENDER)"
SUFFIX="$(python3 -c "import plistlib,sys; d=plistlib.load(open(sys.argv[1],'rb')); sys.stdout.write(d.get('EnvironmentVariables',{}).get('WA_INBOX_SUFFIX',''))" "$DAEMON_PLIST" 2>/dev/null || true)"

if [ -f "$SCRIPTS_DIR/.mcp-enabled" ]; then
  MCP_ENABLED="$(cat "$SCRIPTS_DIR/.mcp-enabled")"
elif [ -f "$HOME/.claude/whatsapp-mcp.sh" ] && [ "$LAUNCHER_CLASS" != foreign ]; then
  # A launcher that is not another install's (own, hand-edited, stale) means
  # this install used MCP: never turn the preference off for it.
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

# Baileys 6.17.x (2.11/2.12) predates the May 2026 fix (GHSA-qvv5-jq5g-4cgg);
# 6.7.22+ carries it. Semver calls that a downgrade, but it is the supported
# migration: allowed without a flag, always after the private session backup.
planned_baileys_migration() {
  [[ "$1" =~ ^6\.17\.[0-9]+$ ]] || return 1
  [[ "$2" =~ ^6\.7\.([0-9]+)$ ]] || return 1
  [ "${BASH_REMATCH[1]}" -ge 22 ]
}

TARGET_BAILEYS="$(node -e "const l=require(process.argv[1]); process.stdout.write(l.packages['node_modules/@whiskeysockets/baileys']?.version||'')" "$LOCK")"
INSTALLED_BAILEYS=""
if [ -f "$SCRIPTS_DIR/node_modules/@whiskeysockets/baileys/package.json" ]; then
  INSTALLED_BAILEYS="$(node -e "process.stdout.write(require(process.argv[1]).version||'')" "$SCRIPTS_DIR/node_modules/@whiskeysockets/baileys/package.json")"
fi
if [ -n "$TARGET_BAILEYS" ] && [ -n "$INSTALLED_BAILEYS" ]; then
  VERSION_ORDER="$(compare_semver "$INSTALLED_BAILEYS" "$TARGET_BAILEYS")"
  if [ "$VERSION_ORDER" = 1 ]; then
    if planned_baileys_migration "$INSTALLED_BAILEYS" "$TARGET_BAILEYS"; then
      echo "update: Baileys $INSTALLED_BAILEYS -> $TARGET_BAILEYS is the supported migration (6.17.x predates the May 2026 security fix); backing up the session first."
    elif [ "$ALLOW_BAILEYS_DOWNGRADE" != true ]; then
      echo "update: installed Baileys $INSTALLED_BAILEYS is newer than package Baileys $TARGET_BAILEYS. To continue, review the session risk and rerun with --allow-baileys-downgrade." >&2
      exit 3
    fi
    if [ -d "$SCRIPTS_DIR/baileys_auth" ]; then
      AUTH_BACKUP="$SCRIPTS_DIR/baileys_auth_backup_${INSTALLED_BAILEYS}_$(date +%Y%m%d%H%M%S)-$$"
      mkdir -m 700 "$AUTH_BACKUP"
      chmod 700 "$AUTH_BACKUP"
      tmutil addexclusion "$AUTH_BACKUP" >/dev/null 2>&1 || true
      if ! cp -R "$SCRIPTS_DIR/baileys_auth/." "$AUTH_BACKUP/" || ! chmod -R go-rwx "$AUTH_BACKUP"; then
        rm -rf "$AUTH_BACKUP"
        echo "update: credential backup failed; removed partial copy" >&2
        exit 1
      fi
      python3 - "$SCRIPTS_DIR" "$INSTALLED_BAILEYS" "$AUTH_BACKUP" <<'PYEOF'
import pathlib, shutil, sys
for old in pathlib.Path(sys.argv[1]).glob(f'baileys_auth_backup_{sys.argv[2]}_*'):
    if old.is_dir() and str(old) != sys.argv[3]: shutil.rmtree(old)
PYEOF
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

# A registered clone follows main, so a one-off snapshot does not replace it. An
# extracted ZIP never advances: keeping the old one would make the next plain
# "update" silently reinstall that older version.
SOURCE_TO_REGISTER="$SOURCE_DIR"
if [ -n "$REGISTERED_SOURCE" ] && [ -e "$REGISTERED_SOURCE/.git" ]; then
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
printf '%s\n' "$$" > "$TXN_DIR/owner-pid"
printf '%s\n' 1 > "$TXN_DIR/journal-format"
COMMITTED=false
UPDATE_STARTED=false
ROLLBACK_ERRORS=false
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
  if [ -n "${TXN_DIR:-}" ] && [ -d "$TXN_DIR" ] && [ ! -f "$TXN_DIR/rollback-failed" ]; then rm -rf "$TXN_DIR"; fi
  if [ "${COMMITTED:-false}" != true ] && [ -n "${PREV_PENDING:-}" ] && [ -d "$PREV_PENDING" ]; then
    rm -rf "$PREV_PENDING"
  fi
}

restore_one() {
  local index="$1" target="${PATHS[$1]}" saved="$TXN_DIR/backup/$1"
  # A shared ~/.claude file that another install owns NOW is left alone.
  case "$target" in
    "$MCP_LAUNCHER"|"$RECOVERY_SKILL") global_is_foreign "$target" "$SCRIPTS_DIR" && return 0 ;;
  esac
  if grep -qx "$index" "$EXISTED"; then
    local staged="${target}.update-restore-$$-$index" old="$TXN_DIR/trash/restore-$index"
    mkdir -p "$(dirname "$target")"
    if ! cp -Rp "$saved" "$staged"; then rm -rf "$staged"; return 1; fi
    if [ -e "$target" ] || [ -L "$target" ]; then
      if ! mv "$target" "$old"; then rm -rf "$staged"; return 1; fi
    fi
    if ! mv "$staged" "$target"; then
      [ ! -e "$old" ] || mv "$old" "$target" || true
      rm -rf "$staged"
      return 1
    fi
  elif [ -e "$target" ] || [ -L "$target" ]; then
    mv "$target" "$TXN_DIR/trash/restore-$index" || return 1
  fi
  return 0
}

rollback() {
  local status="$1"
  local failed=false
  set +e
  if [ "$UPDATE_STARTED" = true ]; then
    launchctl unload "$DAEMON_PLIST" >/dev/null 2>&1 || true
    launchctl unload "$WATCHDOG_PLIST" >/dev/null 2>&1 || true
  fi
  if [ "$MAIN_NEW_INSTALLED" = true ] && [ -e "$SCRIPTS_DIR/node_modules" ]; then
    mv "$SCRIPTS_DIR/node_modules" "$TXN_DIR/trash/failed-node_modules" || failed=true
  fi
  if [ "$MAIN_PREV_MOVED" = true ] && [ -e "$SCRIPTS_DIR/node_modules.prev" ]; then
    mv "$SCRIPTS_DIR/node_modules.prev" "$SCRIPTS_DIR/node_modules" || failed=true
  fi
  if [ "$MAIN_OLD_PREV_MOVED" = true ] && [ -e "$TXN_DIR/old-node_modules.prev" ]; then
    mv "$TXN_DIR/old-node_modules.prev" "$SCRIPTS_DIR/node_modules.prev" || failed=true
  fi
  if [ "$MCP_NEW_INSTALLED" = true ] && [ -e "$SCRIPTS_DIR/mcp/node_modules" ]; then
    mv "$SCRIPTS_DIR/mcp/node_modules" "$TXN_DIR/trash/failed-mcp-node_modules" || failed=true
  fi
  if [ "$MCP_PREV_MOVED" = true ] && [ -e "$SCRIPTS_DIR/mcp/node_modules.prev" ]; then
    mv "$SCRIPTS_DIR/mcp/node_modules.prev" "$SCRIPTS_DIR/mcp/node_modules" || failed=true
  fi
  if [ "$MCP_OLD_PREV_MOVED" = true ] && [ -e "$TXN_DIR/old-mcp-node_modules.prev" ]; then
    mv "$TXN_DIR/old-mcp-node_modules.prev" "$SCRIPTS_DIR/mcp/node_modules.prev" || failed=true
  fi
  if [ "$UPDATE_STARTED" = true ]; then
    for ((i=${#PATHS[@]}-1; i>=0; i--)); do restore_one "$i" || failed=true; done
  fi
  if [ "$UPDATE_STARTED" = true ]; then
    launchctl load "$DAEMON_PLIST" >/dev/null 2>&1 || failed=true
    launchctl load "$WATCHDOG_PLIST" >/dev/null 2>&1 || failed=true
  fi
  if [ "$failed" = true ]; then
    ROLLBACK_ERRORS=true
    echo "update: failed; rollback was incomplete." >&2
  elif [ "$UPDATE_STARTED" != true ]; then
    echo "update: failed before changing live programs; installation unchanged." >&2
  else
    echo "update: failed; restored the previous programs, dependencies and launchd jobs." >&2
  fi
  return "$status"
}

on_exit() {
  local status=$?
  trap - EXIT
  if [ "$COMMITTED" != true ]; then
    rollback "$status" || true
  fi
  if [ "$ROLLBACK_ERRORS" = true ]; then
    touch "$TXN_DIR/rollback-failed"
    echo "update: rollback had errors; transaction files were kept at $TXN_DIR" >&2
  else
    cleanup
  fi
  release_update_lock
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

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
cp "$SOURCE_SCRIPTS/lib/baileys-compat.mjs" "$SOURCE_SCRIPTS/lib/auth-version-backup.mjs" "$TXN_DIR/payload/lib/"
# Optional module (3.1.3+): attachment saving. Older sources do not have it;
# the daemon then keeps media saving inert instead of failing to start.
if [ -f "$SOURCE_SCRIPTS/lib/media-store.mjs" ]; then cp "$SOURCE_SCRIPTS/lib/media-store.mjs" "$TXN_DIR/payload/lib/"; fi
if [ -f "$SOURCE_SCRIPTS/lib/human-send.mjs" ]; then cp "$SOURCE_SCRIPTS/lib/human-send.mjs" "$TXN_DIR/payload/lib/"; fi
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
  "$SCRIPTS_DIR/lib/baileys-compat.mjs" "$SCRIPTS_DIR/lib/auth-version-backup.mjs" "$SCRIPTS_DIR/lib/media-store.mjs" "$SCRIPTS_DIR/lib/human-send.mjs" "$SCRIPTS_DIR/mcp/mcp-server.mjs"
  "$SCRIPTS_DIR/package.json" "$SCRIPTS_DIR/package-lock.json"
  "$SCRIPTS_DIR/mcp/package.json" "$SCRIPTS_DIR/mcp/package-lock.json"
  "$SCRIPTS_DIR/templates" "$SCRIPTS_DIR/README.md" "$SCRIPTS_DIR/update.sh"
  "$SCRIPTS_DIR/.connector-source" "$SCRIPTS_DIR/.mcp-enabled" "$SCRIPTS_DIR/.gitignore"
  "$DAEMON_PLIST" "$WATCHDOG_PLIST"
)
# Another install's shared launcher or skill is neither snapshotted nor
# restored by this install's rollback.
global_is_foreign "$MCP_LAUNCHER" "$SCRIPTS_DIR" || PATHS+=("$HOME/.claude/whatsapp-mcp.sh")
global_is_foreign "$RECOVERY_SKILL" "$SCRIPTS_DIR" || PATHS+=("$HOME/.claude/skills/whatsapp-recovery/SKILL.md")
for i in "${!PATHS[@]}"; do
  if [ -e "${PATHS[$i]}" ]; then
    cp -Rp "${PATHS[$i]}" "$TXN_DIR/backup/$i"
    printf '%s\n' "$i" >> "$EXISTED"
  fi
done

# Keep a durable copy of the previous programs, launch agents, skill, and lock
# files. It becomes a rollback point only after the new daemon passes health.
PREV_ID="${INSTALLED_VERSION:-unknown}_$(date +%Y%m%d%H%M%S)-$$"
mkdir -p "$SCRIPTS_DIR/.update-prev"
PREV_PENDING="$SCRIPTS_DIR/.update-prev/.pending-$PREV_ID"
mkdir -p "$PREV_PENDING/backup"
cp -Rp "$TXN_DIR/backup/." "$PREV_PENDING/backup/"
python3 - "$PREV_PENDING/manifest.json" "$EXISTED" "${PATHS[@]}" <<'PYEOF'
import json, pathlib, sys
out, exists_file, *paths = sys.argv[1:]
existed = set(pathlib.Path(exists_file).read_text(encoding='utf-8').splitlines())
entries = [{'path': p, 'existed': str(i) in existed} for i, p in enumerate(paths)]
pathlib.Path(out).write_text(json.dumps({'entries': entries}, indent=2) + '\n', encoding='utf-8')
PYEOF


python3 - "$TXN_DIR" "$PREV_PENDING" "$SCRIPTS_DIR/.update-prev/$PREV_ID" "$SCRIPTS_DIR" "$NEED_MAIN_NPM" "$NEED_MCP_NPM" <<'PYEOF'
import json, pathlib, sys
transaction, pending, confirmed, scripts = map(pathlib.Path, sys.argv[1:5])
recovery = json.loads((pending / 'manifest.json').read_text())
recovery.update(pending=str(pending), confirmed=str(confirmed), dependencies=[])
def identity(p):
    try: stat = p.lstat()
    except FileNotFoundError: return None
    return [stat.st_dev, stat.st_ino]
for name, old_prev, changed in zip(('node_modules', 'mcp/node_modules'), ('old-node_modules.prev', 'old-mcp-node_modules.prev'), sys.argv[5:]):
    recovery['dependencies'].append(dict(name=name, old_prev=old_prev, changed=changed == '1', live_identity=identity(scripts / name), prev_identity=identity(scripts / (name + '.prev'))))
(transaction / 'recovery.tmp').write_text(json.dumps(recovery))
(transaction / 'recovery.tmp').replace(transaction / 'recovery.json')
(pending / 'txn-dir').write_text(str(transaction) + '\n')
PYEOF

atomic_copy() {
  local source="$1" target="$2"
  local temp="${target}.update-tmp.$$"
  mkdir -p "$(dirname "$target")"
  if ! cp -p "$source" "$temp"; then rm -f "$temp"; return 1; fi
  if ! mv -f "$temp" "$target"; then rm -f "$temp"; return 1; fi
}

substitute() {
  python3 - "$1" "$2" "$SCRIPTS_DIR" "$LABEL_D" "$LABEL_W" "$SENDER" "$TZ_VALUE" "$SUFFIX" \
    "$ALERT_EMAIL" "$ALERT_COMMAND" "$MAIL_SENDER" "$SOURCE_TO_REGISTER" <<'PYEOF'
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

ensure_gitignore_entries() {
  local entry
  for entry in 'node_modules.prev/' 'mcp/node_modules.prev/' '.update-txn.*/' '.update-prev/' '.update-lock*/' 'baileys_auth_before_*/' '.baileys_auth.restore-*/' '.wa-paused*' '.wa-logged-out' '.wa-logged-out-alerted' '.daemon_heartbeat.tmp-*' '.daemon_heartbeat.logout-*' '.wa-watchdog-reachable' '.wa-fix.lock' '.wa-fix-ok' '.wa-restart-last' '.wa-ipc-failing' '.pairing' '.wa-health.jsonl' '.wa-alert-state' '.wa-mute' '.wa-watchdog-last-run' '.wa-woke-at' 'logs/'; do
    if ! grep -Fqx "$entry" "$SCRIPTS_DIR/.gitignore" 2>/dev/null; then
      printf '%s\n' "$entry" >> "$SCRIPTS_DIR/.gitignore"
    fi
  done
}

touch "$TXN_DIR/started"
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
atomic_copy "$TXN_DIR/payload/lib/auth-version-backup.mjs" "$SCRIPTS_DIR/lib/auth-version-backup.mjs"
if [ -f "$TXN_DIR/payload/lib/media-store.mjs" ]; then atomic_copy "$TXN_DIR/payload/lib/media-store.mjs" "$SCRIPTS_DIR/lib/media-store.mjs"; fi
if [ -f "$TXN_DIR/payload/lib/human-send.mjs" ]; then atomic_copy "$TXN_DIR/payload/lib/human-send.mjs" "$SCRIPTS_DIR/lib/human-send.mjs"; fi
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
ensure_gitignore_entries
chmod +x "$SCRIPTS_DIR/run-daemon.sh" "$SCRIPTS_DIR/wa-watchdog.sh" "$SCRIPTS_DIR/wa-fix.py"
if ! python3 "$SCRIPTS_DIR/wa-fix.py" secure-secrets; then
  echo "update: secret permissions could not be verified; rolling back" >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents"
substitute "$SCRIPTS_DIR/templates/whatsapp-daemon.plist.template" "$TXN_DIR/daemon.plist"
substitute "$SCRIPTS_DIR/templates/whatsapp-watchdog.plist.template" "$TXN_DIR/watchdog.plist"
atomic_copy "$TXN_DIR/daemon.plist" "$DAEMON_PLIST"
atomic_copy "$TXN_DIR/watchdog.plist" "$WATCHDOG_PLIST"

shared_plan # again: another install may have written them during npm ci
MCP_FINAL_NOTE=""
LAUNCHER_BACKUP_FAILED=false
if [ "$MCP_ENABLED" = true ] && [ "$LAUNCHER_WRITE" = true ] && ! global_backup_if_edited "$MCP_LAUNCHER"; then
  echo "update: could not back up $MCP_LAUNCHER; leaving it as it is." >&2
  LAUNCHER_WRITE=false; LAUNCHER_BACKUP_FAILED=true
fi
if [ "$MCP_ENABLED" = true ] && [ "$LAUNCHER_WRITE" = true ]; then
  mkdir -p "$HOME/.claude"
  substitute "$SCRIPTS_DIR/templates/whatsapp-mcp.sh.template" "$TXN_DIR/whatsapp-mcp.sh"
  chmod +x "$TXN_DIR/whatsapp-mcp.sh"
  atomic_copy "$TXN_DIR/whatsapp-mcp.sh" "$HOME/.claude/whatsapp-mcp.sh"
elif [ "$MCP_ENABLED" = true ]; then
  echo "update: $(shared_skip_reason "$MCP_LAUNCHER" "$LAUNCHER_CLASS")" >&2
  MCP_FINAL_NOTE="$(mcp_final_note)"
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
if [ -n "$PLUGIN_SKILL" ] && [ -z "${WA_FORCE_SKILL:-}" ]; then
  :
elif [ "$SKILL_WRITE" != true ]; then
  echo "update: $(shared_skip_reason "$RECOVERY_SKILL" "$SKILL_CLASS")" >&2
elif ! global_backup_if_edited "$RECOVERY_SKILL"; then
  echo "update: could not back up $RECOVERY_SKILL; leaving it as it is." >&2
else
  mkdir -p "$HOME/.claude/skills/whatsapp-recovery"
  substitute "$SCRIPTS_DIR/templates/SKILL.md.template" "$TXN_DIR/recovery-skill.md"
  atomic_copy "$TXN_DIR/recovery-skill.md" "$HOME/.claude/skills/whatsapp-recovery/SKILL.md"
fi

# Replace the currently running updater by renaming a completed temporary file.
atomic_copy "$TXN_DIR/payload/update.sh" "$SCRIPTS_DIR/update.sh"
rm -f "$SCRIPTS_DIR/.daemon_heartbeat"
launchctl load "$DAEMON_PLIST"
launchctl load "$WATCHDOG_PLIST"

python3 - "$PREV_PENDING/manifest.json" "$SCRIPTS_DIR" "$MAIN_PREV_MOVED" "$MCP_PREV_MOVED" "$MAIN_NEW_INSTALLED" "$MCP_NEW_INSTALLED" <<'PYEOF'
import json, pathlib, sys
out, scripts = map(pathlib.Path, sys.argv[1:3])
manifest = json.loads(out.read_text())
manifest['dependencies'] = []
for name, moved, changed in zip(('node_modules', 'mcp/node_modules'), sys.argv[3:5], sys.argv[5:7]):
    pkg = scripts / (name + '.prev') / '@whiskeysockets/baileys/package.json'
    version = json.loads(pkg.read_text())['version'] if moved == 'true' and pkg.is_file() else None
    manifest['dependencies'].append({'name': name, 'moved': moved == 'true', 'changed': changed == 'true', 'baileys_version': version})
out.write_text(json.dumps(manifest, indent=2) + '\n')
PYEOF
wait_for_daemon || { echo "update: daemon health failed; rolling back" >&2; exit 1; }

if ! python3 "$SCRIPTS_DIR/wa-fix.py" secure-secrets; then
  echo "update: secret permissions could not be verified; rolling back" >&2
  exit 1
fi

mv "$PREV_PENDING" "$SCRIPTS_DIR/.update-prev/$PREV_ID"
PREV_PENDING=""

COMMITTED=true
echo "update: complete from $SOURCE_DIR; MCP=$MCP_ENABLED; authentication directory preserved; rollback snapshot .update-prev/$PREV_ID"
if [ -n "${MCP_FINAL_NOTE:-}" ]; then
  # Said last and plainly: the update itself worked, but this install's
  # WhatsApp tools in Claude Code did not get a fresh launcher.
  echo "update: $MCP_FINAL_NOTE" >&2
fi
