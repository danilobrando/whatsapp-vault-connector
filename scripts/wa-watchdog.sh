#!/bin/bash
# whatsapp-vault-connector
# Copyright (c) 2026 Danny Bravo
# MIT License — see LICENSE
# https://github.com/danilobrando/whatsapp-vault-connector
#
# wa-watchdog.sh — liveness restarter AND reception detector.
#
# History: until 2026-09-05 this script only checked that the daemon process
# existed and its heartbeat was fresh. Both were true for the entire 28-day
# outage in which not a single incoming message reached the vault. Liveness is
# not correctness; a watchdog that only measures breathing will watch a patient
# go deaf and report all clear.
#
# Runs every 60s under launchd. Three jobs, in order:
#   1. Restart the daemon if it is dead or frozen (with a remediation budget —
#      1,954 pointless kickstarts happened over 4 days in Jul-2026 with zero
#      human output).
#   2. Record inbound silence as a health notice and alert on positive failure
#      evidence out of band. WhatsApp is never used as the alert channel:
#      alerting through the daemon writes to the very inbox the detector reads,
#      so the alert would feed the blindness it is reporting.
#   3. Append one line to .wa-health.jsonl on EVERY run. That file is the
#      dead-man source: its silence is itself an alarm for pipeline-watchdog.
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HEARTBEAT="$SCRIPT_DIR/.daemon_heartbeat"
HEALTH_LOG="$SCRIPT_DIR/.wa-health.jsonl"
ALERT_STATE="$SCRIPT_DIR/.wa-alert-state"
MUTE_FILE="$SCRIPT_DIR/.wa-mute"
LAST_RUN="$SCRIPT_DIR/.wa-watchdog-last-run"
LOCK_FILE="$SCRIPT_DIR/.daemon.lock"
UPDATE_LOCK_DIR="$SCRIPT_DIR/.update-lock"
PAUSE_FILE="$SCRIPT_DIR/.wa-paused"
LOGGED_OUT_ALERTED="$SCRIPT_DIR/.wa-logged-out-alerted"
REACHABLE_SINCE="$SCRIPT_DIR/.wa-watchdog-reachable"
RESTART_STAMP="$SCRIPT_DIR/.wa-restart-last"   # shared with wa-fix.py
RESTART_GRACE_SECONDS=180
LOGFILE="$SCRIPT_DIR/logs/watchdog.log"
# >>> install-identity (kept as one block: scripts/test/instance-pid-f3.test.mjs runs it)
# This install's launchd jobs, found by what they run, not by their name.
# Several installs can share a Mac; the label used to come only from
# WHATSAPP_DAEMON_LABEL with the personal install's label as default, so a
# second install's watchdog run by hand kickstarted the personal daemon.
# Line 1: daemon label whose plist WorkingDirectory is this dir.
# Line 2: plist that runs this dir's wa-watchdog.sh.
_FOUND="$(python3 -c '
import os, sys, glob, plistlib
d = sys.argv[1]; la = os.path.join(os.path.expanduser("~"), "Library", "LaunchAgents")
def same(a, b):
    try: return os.path.samefile(a, b)
    except (OSError, ValueError): return False
dl = wp = dp = ""
for p in sorted(glob.glob(os.path.join(la, "*.plist"))):
    try: x = plistlib.load(open(p, "rb"))
    except Exception: continue
    if not isinstance(x, dict) or not isinstance(x.get("Label"), str): continue
    args = [a for a in (x.get("ProgramArguments") or []) if isinstance(a, str)]
    wd = x.get("WorkingDirectory")
    if not dl and isinstance(wd, str) and any(a.endswith(("run-daemon.sh", "daemon.mjs")) for a in args) and same(wd, d):
        dl = x["Label"]; dp = p
    if not wp and any(a.endswith("wa-watchdog.sh") and same(a, os.path.join(d, "wa-watchdog.sh")) for a in args):
        wp = p
print(dl); print(wp); print(dp)
' "$SCRIPT_DIR" 2>/dev/null || true)"
_FOUND_LABEL="$(printf '%s\n' "$_FOUND" | sed -n 1p)"
_FOUND_WD_PLIST="$(printf '%s\n' "$_FOUND" | sed -n 2p)"
_FOUND_DAEMON_PLIST="$(printf '%s\n' "$_FOUND" | sed -n 3p)"
if [ -n "$_FOUND_LABEL" ]; then
  DAEMON_LABEL="$_FOUND_LABEL"; DAEMON_LABEL_VERIFIED=1; DAEMON_PLIST="$_FOUND_DAEMON_PLIST"
else
  DAEMON_LABEL="${WHATSAPP_DAEMON_LABEL:-com.whatsapp-connector.daemon}"; DAEMON_LABEL_VERIFIED=0; DAEMON_PLIST=""
fi
# <<< install-identity

# Unified with wa-fix.py's STALE_SECONDS. Two watchdogs disagreeing about what
# "stale" means is worse than one.
STALE_SECONDS="${WA_STALE_SECONDS:-300}"
DEAF_HOURS="${WA_DEAF_HOURS:-18}"          # zero real inbound for this long => notice
DECRYPT_FAIL_1H="${WA_DECRYPT_FAIL_1H:-30}"
KICKSTART_BUDGET="${WA_KICKSTART_BUDGET:-6}"    # per 24h before we complain
KICKSTART_BREAKER="${WA_KICKSTART_BREAKER:-10}" # per 24h before we stop trying
COOLDOWN_SECONDS="${WA_ALERT_COOLDOWN:-21600}"  # 6h between identical alerts
SLEEP_GAP_SECONDS=1800                          # >30min between runs => machine slept
BREAKER_BACKOFF_SECONDS=1800                    # one retry per 30 minutes above the breaker

VAULT_ROOT="${VAULT_ROOT:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"

# ── Alert channel ────────────────────────────────────────────────────────────
# There is NO default recipient. A hardcoded address would mean every stranger
# who installs this mails their outage alerts to the author's inbox, and it
# would also read as configured when it is not. Configure one of:
#
#   WA_ALERT_COMMAND  A command run as: <cmd> "<subject>"  with the body on
#                     stdin. The general escape hatch — pipe it to ntfy,
#                     Pushover, Telegram, Slack, sendmail, anything.
#   ALERT_EMAIL       An address, delivered with whatever mailer is found:
#                     WA_MAIL_SENDER (a node script taking --to/--subject/--body),
#                     then `mail`, then `sendmail`.
#
# With neither set, only the local macOS notification fires — which is lost if
# nobody is at the machine. `wa-fix.py doctor` reports that as a real finding,
# because a detector whose alert goes nowhere is the failure this project
# exists to prevent.
ALERT_TO="${ALERT_EMAIL:-}"
ALERT_CMD="${WA_ALERT_COMMAND:-}"
MAIL_SENDER="${WA_MAIL_SENDER:-}"

# When run by hand (notably `--test-alert`) none of the above are set, because
# launchd injects them from the watchdog plist and a shell does not. Reading the
# plist here means a manual test exercises the SAME channel the scheduled job
# will use — otherwise the drill proves nothing about the real path.
WATCHDOG_PLIST="${WA_WATCHDOG_PLIST:-${_FOUND_WD_PLIST:-$HOME/Library/LaunchAgents/${DAEMON_LABEL%.daemon}.watchdog.plist}}"
if [ -z "$ALERT_TO$ALERT_CMD" ] && [ -f "$WATCHDOG_PLIST" ]; then
  _plist_env() {
    /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:$1" "$WATCHDOG_PLIST" 2>/dev/null || echo ''
  }
  ALERT_TO="$(_plist_env ALERT_EMAIL)"
  ALERT_CMD="$(_plist_env WA_ALERT_COMMAND)"
  [ -z "$MAIL_SENDER" ] && MAIL_SENDER="$(_plist_env WA_MAIL_SENDER)"
fi

# `wa-watchdog.sh --test-alert` fires one alert through the configured channel
# so you can prove the escalation path works BEFORE you need it. An untested
# alert channel is indistinguishable from a working one right up to the outage.
if [ "${1:-}" = "--test-alert" ]; then
  export WA_FORCE_VERDICT=DEAF
  rm -f "$SCRIPT_DIR/.wa-alert-state" "$SCRIPT_DIR/.wa-mute"
  echo "Firing a test alert through the configured channel..."
fi

mkdir -p "$(dirname "$LOGFILE")"
rotate_small_log() {
  [ -f "$LOGFILE" ] || return 0
  python3 - "$LOGFILE" <<'PYEOF' >/dev/null 2>&1 || true
import os, shutil, sys
p=sys.argv[1]; limit=5*1024*1024
try:
    if os.path.getsize(p) <= limit: raise SystemExit(0)
    previous=p+'.1'
    try:
        if os.path.exists(previous): os.unlink(previous)
        with open(p,'rb') as f:
            f.seek(-limit, os.SEEK_END); tail=f.read()
        with open(previous,'wb') as f: f.write(tail)
    except OSError: pass
    try:
        with open(p, 'w'): pass
    except OSError: pass
except OSError: pass
PYEOF
}
log() { rotate_small_log; echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> "$LOGFILE" 2>/dev/null || true; }
now_epoch() { date +%s; }
NOW="$(now_epoch)"

PAUSED=0
PAUSE_UNTIL="$(python3 - "$PAUSE_FILE" <<'PYEOF' 2>/dev/null || echo 0
import pathlib,sys,time
try: u=int(pathlib.Path(sys.argv[1]).read_text().strip())
except Exception: u=0
print(u if u>int(time.time()) else 0)
PYEOF
)"
[ "$PAUSE_UNTIL" -gt "$NOW" ] 2>/dev/null && PAUSED=1

# Read again right before acting: a repair or an update can take the lock while
# this run is still looking for the PID.
update_lock_live() {
  local owner started now age
  [ -d "$UPDATE_LOCK_DIR" ] || return 1
  owner="$(cat "$UPDATE_LOCK_DIR/owner-pid" 2>/dev/null || echo '')"
  started="$(cat "$UPDATE_LOCK_DIR/started-at" 2>/dev/null || stat -f %m "$UPDATE_LOCK_DIR" 2>/dev/null || stat -c %Y "$UPDATE_LOCK_DIR" 2>/dev/null || echo 0)"
  started="${started%%.*}"
  case "$started" in ''|*[!0-9]*) started=0 ;; esac
  now="$(date +%s)"; age=$(( now - started ))
  case "$owner" in
    ''|*[!0-9]*) [ "$age" -ge 0 ] && [ "$age" -lt 5 ] ;;
    *) [ "$age" -le 7200 ] && kill -0 "$owner" 2>/dev/null ;;
  esac
}
UPDATE_LOCK_LIVE=0
update_lock_live && UPDATE_LOCK_LIVE=1

job_loaded() {
  [ "$1" = 1 ] || return 1
  launchctl print "gui/$(id -u)/$2" >/dev/null 2>&1
}

hb() {  # hb <key> [default] — read a field from the heartbeat
  python3 -c "
import json,sys
try: print(json.load(open('$HEARTBEAT')).get('$1', '${2:-}') or '${2:-}')
except Exception: print('${2:-}')
" 2>/dev/null || echo "${2:-}"
}

CONNECTED="$(hb connected false)"
DAEMON_STATE="$(hb state '')"
DISCONNECTED_SINCE="$(hb disconnectedSince '')"

# ── Sleep detection ──────────────────────────────────────────────────────────
# A closed laptop is not a broken connector. Killing the daemon after a sleep
# forces a fresh Signal renegotiation for nothing, and each renegotiation is a
# chance for the session state to drift — the exact failure we are hunting.
SLEPT=0
if [ -f "$LAST_RUN" ]; then
  PREV="$(cat "$LAST_RUN" 2>/dev/null || echo "$NOW")"
  case "$PREV" in ''|*[!0-9]*) PREV="$NOW" ;; esac
  GAP=$(( NOW - PREV ))
  [ "$GAP" -gt "$SLEEP_GAP_SECONDS" ] && { SLEPT=1; log "gap ${GAP}s since last run — machine slept"; echo "$NOW" > "$SCRIPT_DIR/.wa-woke-at"; }
fi
echo "$NOW" > "$LAST_RUN"

# ── Kickstart budget ─────────────────────────────────────────────────────────
KICKSTARTS_24H=0
LAST_KICKSTART_EPOCH=0
if [ -f "$HEALTH_LOG" ]; then
  _KS="$(python3 - "$HEALTH_LOG" <<'PYEOF' 2>/dev/null || echo '0|0'
import json, os, pathlib, sys, time
p=pathlib.Path(sys.argv[1]); now=time.time(); cut=now-86400; keep_cut=now-7*86400; rewrite_cut=now-8*86400
count=last=0; oldest=None; records=[]
try:
    with p.open('r',encoding='utf-8',errors='replace') as f:
        for line in f:
            try: d=json.loads(line); epoch=float(d.get('epoch',0) or 0)
            except Exception:
                records.append((line,None)); continue
            if oldest is None: oldest=epoch
            records.append((line,epoch))
            if d.get('kickstarted') and epoch > cut:
                count+=1; last=max(last,int(epoch))
    if oldest is not None and oldest < rewrite_cut:
        retained=[line for line,epoch in records if epoch is not None and epoch >= keep_cut]
        mode=p.stat().st_mode & 0o777
        tmp=p.with_name(p.name+f'.tmp-{os.getpid()}')
        try:
            with tmp.open('w',encoding='utf-8') as f: f.writelines(retained)
            os.chmod(tmp,mode)
            os.replace(tmp,p)
        except OSError:
            try: tmp.unlink()
            except OSError: pass
except OSError: pass
print(f'{count}|{last}')
PYEOF
)"
  KICKSTARTS_24H="${_KS%%|*}"
  LAST_KICKSTART_EPOCH="${_KS#*|}"
fi

# ── Job 1: liveness ──────────────────────────────────────────────────────────
KICKED=0
REASON="ok"
# >>> pid-resolution (kept as one block: scripts/test/instance-pid-f3.test.mjs runs it)
# A PID is this install's daemon only if it is node running daemon.mjs from
# THIS scripts dir (launchd sets WorkingDirectory). Several installs can share
# a Mac; a name-only match let one install's watchdog SIGTERM the other's
# daemon. Directories are compared by identity (-ef), never by spelling: lsof
# escapes non-ASCII bytes without a UTF-8 locale (launchd sets none) and
# reports case differently from pwd.
LSOF_BIN="${WA_LSOF_BIN:-/usr/sbin/lsof}"
[ -x "$LSOF_BIN" ] || LSOF_BIN="lsof"
launchd_pid() {
  [ "$DAEMON_LABEL_VERIFIED" = 1 ] || return 0
  launchctl list "$DAEMON_LABEL" 2>/dev/null | sed -n 's/.*"PID" = \([0-9][0-9]*\);.*/\1/p' | head -1
}
# Prints ours | other | unknown. "unknown" (cwd unreadable) never restarts.
daemon_identity() {
  local p="$1" args first cwd
  case "$p" in ''|*[!0-9]*) echo other; return 0;; esac
  args="$(ps -p "$p" -o args= 2>/dev/null)" || { echo other; return 0; }
  first="${args%% *}"; first="${first##*/}"
  case "$first" in node*) ;; *) echo other; return 0;; esac
  case " $args " in *" daemon.mjs "*|*"/daemon.mjs "*) ;; *) echo other; return 0;; esac
  cwd="$(LC_ALL=en_US.UTF-8 "$LSOF_BIN" -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
  if [ -n "$cwd" ] && [ -e "$cwd" ]; then
    if [ "$cwd" -ef "$SCRIPT_DIR" ]; then echo ours; else echo other; fi
    return 0
  fi
  # launchd's PID for the verified label is proof on its own: ask it first.
  if [ "$(launchd_pid)" = "$p" ]; then echo ours; return 0; fi
  # A readable cwd that no longer exists belongs to a removed install.
  case "$cwd" in ''|*'\x'*) ;; *) echo other; return 0 ;; esac
  # Exited between ps and lsof: not a daemon of anyone's any more.
  kill -0 "$p" 2>/dev/null || { echo other; return 0; }
  echo unknown
}
PID=""
CWD_UNKNOWN=""
for _cand in "$(head -c 32 "$LOCK_FILE" 2>/dev/null | tr -cd '0-9')" $(launchd_pid) $(pgrep -u "$(id -u)" -f daemon.mjs 2>/dev/null); do
  case "$(daemon_identity "$_cand")" in
    ours) PID="$_cand"; break ;;
    unknown) CWD_UNKNOWN="${CWD_UNKNOWN:+$CWD_UNKNOWN }$_cand" ;;
  esac
done
# <<< pid-resolution

sync_running() {
  local p args first cwd
  for p in $(pgrep -u "$(id -u)" -f sync.mjs 2>/dev/null); do
    args="$(ps -p "$p" -o args= 2>/dev/null)" || continue
    first="${args%% *}"; first="${first##*/}"
    case "$first" in node*) ;; *) continue ;; esac
    case " $args " in *" sync.mjs "*|*"/sync.mjs "*) ;; *) continue ;; esac
    cwd="$(LC_ALL=en_US.UTF-8 "$LSOF_BIN" -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
    if [ -n "$cwd" ] && [ -e "$cwd" ] && [ "$cwd" -ef "$SCRIPT_DIR" ]; then return 0; fi
    # An explicit path is enough; a relative script name needs a readable cwd.
    case "$args" in *"$SCRIPT_DIR/sync.mjs"*) [ -f "$SCRIPT_DIR/sync.mjs" ] && return 0 ;; esac
    if [ -n "$cwd" ] && [ -e "$cwd" ] && [ -f "$cwd/sync.mjs" ] && [ "$cwd/sync.mjs" -ef "$SCRIPT_DIR/sync.mjs" ]; then return 0; fi
  done
  return 1
}

# Seconds since a process started ([[dd-]hh:]mm:ss); 999999 when unreadable.
process_age() {
  ps -p "$1" -o etime= 2>/dev/null | awk '
    { gsub(/ /, ""); if ($0 !~ /^([0-9]+-)?([0-9]+:)?[0-9]+:[0-9]+$/) { print 999999; exit }
      d=0; if (split($0, p, "-") == 2) { d=p[1]; $0=p[2] }
      n=split($0, t, ":"); s=0; for (i=1; i<=n; i++) s=s*60+t[i]; print d*86400+s; exit }
    END { if (NR == 0) print 999999 }'
}

restart_daemon() {
  if [ "$PAUSED" -eq 1 ]; then
    REASON="paused"; log "intentional pause is active; not loading or restarting jobs"
    return 1
  fi
  if [ "$UPDATE_LOCK_LIVE" -eq 1 ] || update_lock_live; then
    UPDATE_LOCK_LIVE=1
    REASON="update_locked"; log "update transaction is active; not loading or restarting daemon"
    return 1
  fi
  if sync_running; then
    REASON="pairing"; log "sync.mjs is running for this install; not loading or restarting daemon"
    return 1
  fi
  if [ "$KICKSTARTS_24H" -ge "$KICKSTART_BREAKER" ] && \
     [ $(( NOW - LAST_KICKSTART_EPOCH )) -lt "$BREAKER_BACKOFF_SECONDS" ]; then
    REASON="circuit_breaker"
    log "CIRCUIT BREAKER BACKOFF: ${KICKSTARTS_24H} kickstarts in 24h; next retry in $(( BREAKER_BACKOFF_SECONDS - NOW + LAST_KICKSTART_EPOCH ))s"
    return 1
  fi
  if [ "$DAEMON_LABEL_VERIFIED" != 1 ] || [ -z "$DAEMON_PLIST" ] || [ ! -f "$DAEMON_PLIST" ]; then
    # No plist points at this install: the label (env or default) may be
    # another install's. Kickstarting it would restart someone else's daemon.
    REASON="label_unverified"
    log "no launchd job runs $SCRIPT_DIR; refusing to kickstart '$DAEMON_LABEL'"
    return 1
  fi
  if [ -n "${1:-}" ] && [ "$(process_age "$1")" -lt "$RESTART_GRACE_SECONDS" ]; then
    # Loading the message store takes minutes on a busy Mac, and until then the
    # heartbeat on disk is the previous process's.
    REASON="starting"; log "PID $1 started less than ${RESTART_GRACE_SECONDS}s ago; giving it time"
    return 1
  fi
  : > "$RESTART_STAMP" 2>/dev/null || true
  if [ -n "${1:-}" ]; then
    # Give the daemon its SIGTERM handler a chance: it persists state, the
    # message store and releases the lock. SIGKILL skipped all of that.
    kill -TERM "$1" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      ps -p "$1" >/dev/null 2>&1 || break
      sleep 1
    done
    ps -p "$1" >/dev/null 2>&1 && { log "PID $1 ignored SIGTERM; SIGKILL"; kill -KILL "$1" 2>/dev/null; }
  fi
  if update_lock_live; then
    UPDATE_LOCK_LIVE=1
    REASON="update_locked"; log "an update or repair started meanwhile; it loads the daemon itself"
    return 1
  fi
  KICKED=1
  if ! job_loaded "$DAEMON_LABEL_VERIFIED" "$DAEMON_LABEL"; then
    launchctl bootstrap "gui/$(id -u)" "$DAEMON_PLIST" >/dev/null 2>&1 || {
      REASON="bootstrap_failed"; log "could not bootstrap this install's daemon job from its verified plist"; return 1;
    }
  else
    # With no PID found, do not pass -k: it would kill a daemon that is only
    # slow to appear. Without it, launchctl starts a stopped job and leaves a
    # running one alone.
    local kill_flag=""
    [ -n "${1:-}" ] && kill_flag="-k"
    launchctl kickstart $kill_flag "gui/$(id -u)/$DAEMON_LABEL" >/dev/null 2>&1 || {
      REASON="bootstrap_failed"; log "could not kickstart this install's daemon job"; return 1;
    }
  fi
  RESTART_SUCCEEDED=1
  return 0
}

KICKED=0
RESTART_SUCCEEDED=0
if [ "$PAUSED" -eq 1 ]; then
  REASON="paused"; log "intentional pause active until $PAUSE_UNTIL; no launchctl action"
elif [ "$UPDATE_LOCK_LIVE" -eq 1 ]; then
  REASON="update_locked"; log "update transaction active; no launchctl action"
elif [ "$DAEMON_STATE" = LOGGED_OUT ]; then
  REASON="logged_out"; log "daemon is dormant after LOGGED_OUT; no launchctl action"
elif [ -z "$PID" ] && [ -n "$CWD_UNKNOWN" ]; then
  REASON="cwd_unknown"; log "cannot tell whether daemon.mjs PID(s) $CWD_UNKNOWN are this install's (lsof gave no cwd); not restarting"
elif [ -z "$PID" ]; then
  REASON="daemon_dead"; log "daemon NOT running; restart"; restart_daemon ""
elif [ -f "$HEARTBEAT" ]; then
  MTIME="$(stat -f %m "$HEARTBEAT" 2>/dev/null || stat -c %Y "$HEARTBEAT" 2>/dev/null || echo 0)"
  AGE=$(( NOW - MTIME ))
  if [ "$AGE" -gt "$STALE_SECONDS" ]; then
    if [ "$SLEPT" -eq 1 ]; then
      REASON="slept"; log "heartbeat ${AGE}s stale but machine slept — not restarting"
    else
      # After a nap shorter than SLEEP_GAP_SECONDS the heartbeat is as old as
      # the nap, and a working daemon renews it within seconds.
      sleep 25
      MTIME_NOW="$(stat -f %m "$HEARTBEAT" 2>/dev/null || stat -c %Y "$HEARTBEAT" 2>/dev/null || echo 0)"
      if [ "$MTIME_NOW" -gt "$MTIME" ]; then
        REASON="heartbeat_resumed"; log "heartbeat was ${AGE}s stale and resumed — not restarting"
      else
        REASON="heartbeat_stale"; log "PID $PID alive but heartbeat ${AGE}s stale; restart"
        restart_daemon "$PID"
      fi
    fi
  fi
fi

# ── Job 2: reception ─────────────────────────────────────────────────────────
LAST_IN="$(hb lastInboundRealAt '')"
JIDS="$(hb inboundRealJids24h 0)"
DECFAIL="$(hb decryptFail1h 0)"
CRASHES_1H="$(hb crashes1h 0)"
_CURRENT_HB_MTIME="$(stat -f %m "$HEARTBEAT" 2>/dev/null || stat -c %Y "$HEARTBEAT" 2>/dev/null || echo 0)"
if [ $(( NOW - _CURRENT_HB_MTIME )) -gt 3600 ]; then CRASHES_1H=0; fi
WINDOW_OK="$(hb signalWindowComplete False)"
IN_AGE_H="$(python3 -c "
import datetime
s='''$LAST_IN'''.strip()
if not s: print(-1)
else:
    try:
        t=datetime.datetime.fromisoformat(s.replace('Z','+00:00'))
        print(round((datetime.datetime.now(datetime.timezone.utc)-t).total_seconds()/3600,2))
    except Exception: print(-1)" 2>/dev/null || echo -1)"

# A fresh heartbeat with a long disconnection is different from a process
# failure. Probe the public WhatsApp web endpoint for at most five seconds; a
# local network outage is not a reason to restart a healthy daemon.
if [ "$CONNECTED" = true ] || [ "$DAEMON_STATE" = LOGGED_OUT ] || [ "$PAUSED" -eq 1 ] || [ "$UPDATE_LOCK_LIVE" -eq 1 ] || [ "$SLEPT" -eq 1 ]; then
  rm -f "$REACHABLE_SINCE" 2>/dev/null || true
fi
if [ "$PAUSED" -eq 0 ] && [ "$UPDATE_LOCK_LIVE" -eq 0 ] && [ "$KICKED" -eq 0 ] && \
   [ -n "$PID" ] && [ -f "$HEARTBEAT" ] && [ "$CONNECTED" = false ] && \
   [ "$DAEMON_STATE" != LOGGED_OUT ]; then
  _HB_MTIME="$(stat -f %m "$HEARTBEAT" 2>/dev/null || stat -c %Y "$HEARTBEAT" 2>/dev/null || echo 0)"
  _HB_AGE=$(( NOW - _HB_MTIME ))
  _DISCONNECTED_AGE="$(python3 - "$DISCONNECTED_SINCE" <<'PYEOF' 2>/dev/null || echo -1
import datetime,sys,time
s=sys.argv[1].strip()
try:
    t=datetime.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()
    print(int(time.time()-t))
except Exception: print(-1)
PYEOF
)"
  if [ "$_HB_AGE" -ge 0 ] && [ "$_HB_AGE" -le "$STALE_SECONDS" ] && \
     [ "$_DISCONNECTED_AGE" -ge 900 ] 2>/dev/null && [ "$SLEPT" -eq 0 ] && command -v curl >/dev/null 2>&1; then
    _HTTP_CODE="$(curl -L -s -o /dev/null -w '%{http_code}' --connect-timeout 2 --max-time 5 https://web.whatsapp.com/ 2>/dev/null || true)"
    case "$_HTTP_CODE" in
      ''|000) rm -f "$REACHABLE_SINCE" 2>/dev/null || true; log "WhatsApp web endpoint unreachable; leaving the disconnected daemon alone" ;;
      *)
        _REACHABLE_AT="$(cat "$REACHABLE_SINCE" 2>/dev/null || echo '')"
        case "$_REACHABLE_AT" in ''|*[!0-9]*) _REACHABLE_AT="$NOW"; printf '%s\n' "$_REACHABLE_AT" > "$REACHABLE_SINCE" ;; esac
        if [ $(( NOW - _REACHABLE_AT )) -ge 300 ] && [ "$_DISCONNECTED_AGE" -ge 900 ] 2>/dev/null; then
          REASON="connected_false_15m"; log "heartbeat fresh and disconnected for ${_DISCONNECTED_AGE}s; web reachable for $(( NOW - _REACHABLE_AT ))s, restart"; restart_daemon "$PID"
        else
          log "WhatsApp web endpoint reachable; waiting for five continuous minutes before restart"
        fi
        ;;
    esac
  fi
fi

LOGGED_OUT_ALREADY_ALERTED=0
if [ "$DAEMON_STATE" = LOGGED_OUT ]; then
  [ -f "$LOGGED_OUT_ALERTED" ] && LOGGED_OUT_ALREADY_ALERTED=1
else
  rm -f "$LOGGED_OUT_ALERTED" 2>/dev/null || true
fi

VERDICT="HEALTHY"; FAIL_KEYS=""; NOTICE_KEYS=""
# The key is the DEDUPLICATION fingerprint, not the message. It must never carry
# a changing magnitude: on 2026-09-07 the decrypt-failure key embedded its own
# counter ("descifrado-79/h", "-81/h", "-82/h"...), so every tick looked like a
# new situation, bypassed the 6h cooldown, and sent 27 emails in one evening for
# a single ongoing condition. Magnitudes belong in the body.
add_fail() { FAIL_KEYS="${FAIL_KEYS}${1},"; VERDICT="DEAF"; }
add_notice() {
  NOTICE_KEYS="${NOTICE_KEYS}${1},"
  [ "$VERDICT" = "HEALTHY" ] && VERDICT="QUIET"
}

if [ "${WA_FORCE_VERDICT:-}" = "DEAF" ]; then
  add_fail "forced-test"
elif [ "$PAUSED" -eq 1 ]; then
  add_notice "service-pause"
elif [ "$DAEMON_STATE" = LOGGED_OUT ]; then
  add_notice "logged-out"
  [ "$LOGGED_OUT_ALREADY_ALERTED" = 0 ] && add_fail "logged-out"
else
  awk -v a="$IN_AGE_H" -v d="$DEAF_HOURS" 'BEGIN{exit !(a>=0 && a>=d)}' && add_notice "sin-entrantes"
  [ "$DECFAIL" -ge "$DECRYPT_FAIL_1H" ] && add_fail "descifrado-alto"
  [ "$CRASHES_1H" -ge 6 ] && add_fail "caidas-seguidas"
  if [ "$WINDOW_OK" = "True" ] && [ "$JIDS" -lt 3 ]; then
    awk -v a="$IN_AGE_H" 'BEGIN{exit !(a>=9)}' && add_notice "pocos-contactos"
  fi
fi
if [ "$PAUSED" -eq 0 ] && [ "$DAEMON_STATE" != LOGGED_OUT ] && [ "$KICKSTARTS_24H" -ge "$KICKSTART_BUDGET" ]; then
  FAIL_KEYS="${FAIL_KEYS}reinicios-altos,"
  if [ "$VERDICT" = "HEALTHY" ] || [ "$VERDICT" = "QUIET" ]; then VERDICT="THRASHING"; fi
fi
if [ -z "$PID" ] && [ "$RESTART_SUCCEEDED" -eq 0 ]; then
  if [ "$PAUSED" -eq 1 ] || [ "$UPDATE_LOCK_LIVE" -eq 1 ] || [ "$REASON" = pairing ]; then
    add_notice "servicio-en-mantenimiento"
  else
    add_fail "servicio-no-carga"
  fi
fi
# ── Job 3: health line, every run, no exceptions ─────────────────────────────
python3 - "$HEALTH_LOG" "$VERDICT" "$LAST_IN" "$JIDS" "$DECFAIL" "$KICKED" "$REASON" "$KICKSTARTS_24H" "$IN_AGE_H" "${FAIL_KEYS%,}" "${NOTICE_KEYS%,}" "$DAEMON_STATE" "$CRASHES_1H" <<'PYEOF' 2>/dev/null
import json, sys, time, datetime
p,v,last,jids,dec,kicked,reason,ks,age,keys,notices,state,crashes = sys.argv[1:14]
rec = {"ts": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
       "epoch": int(time.time()), "verdict": v, "lastInboundRealAt": last or None,
       "inboundAgeHours": float(age), "inboundRealJids24h": int(jids),
       "decryptFail1h": int(dec), "kickstarted": kicked == "1",
       "kickstarts24h": int(ks), "reason": reason,
       "state": state or None, "crashes1h": int(crashes),
       "failKeys": keys or None, "noticeKeys": notices or None}
with open(p, "a") as f: f.write(json.dumps(rec, ensure_ascii=False) + "\n")
PYEOF

# ── Escalation ───────────────────────────────────────────────────────────────
if [ -z "$FAIL_KEYS" ]; then
  if [ -n "$NOTICE_KEYS" ]; then
    log "quiet notice keys=${NOTICE_KEYS%,} (inbound ${IN_AGE_H}h ago, ${JIDS} contacts)"
  else
    log "healthy (inbound ${IN_AGE_H}h ago, ${JIDS} contacts, ${DECFAIL} decrypt fails)"
  fi
  exit 0
fi

# Mute, with a hard ceiling. An indefinite mute is how a monitoring channel
# dies quietly, so this one always expires — 7 days maximum, and every alert
# states that it is muted rather than hiding the fact.
if [ -f "$MUTE_FILE" ]; then
  MUTE_UNTIL="$(python3 -c "
import json,time
try:
    d=json.load(open('$MUTE_FILE')); u=int(d.get('until',0))
    print(min(u, int(time.time())+604800))
except Exception: print(0)" 2>/dev/null || echo 0)"
  if [ "$NOW" -lt "$MUTE_UNTIL" ]; then
    log "verdict=$VERDICT but muted until $MUTE_UNTIL"; exit 0
  fi
fi

PREV_KEYS=""; PREV_EPOCH=0
[ -f "$ALERT_STATE" ] && { PREV_EPOCH="$(sed -n 1p "$ALERT_STATE" 2>/dev/null || echo 0)"; PREV_KEYS="$(sed -n 2p "$ALERT_STATE" 2>/dev/null || echo '')"; }
SINCE=$(( NOW - PREV_EPOCH ))
SEND=0
[ "$SINCE" -ge "$COOLDOWN_SECONDS" ] && SEND=1                       # cooldown elapsed
[ "${FAIL_KEYS%,}" != "$PREV_KEYS" ] && SEND=1                        # situation changed
[ "$SEND" -eq 0 ] && { log "verdict=$VERDICT suppressed by cooldown (${SINCE}s of ${COOLDOWN_SECONDS}s)"; exit 0; }

if [ "${WA_FORCE_VERDICT:-}" = "DEAF" ]; then
  HEADLINE="TEST ALERT — forced-test"
elif [[ "$FAIL_KEYS" == *logged-out* ]]; then
  HEADLINE="LOGGED OUT — re-pairing needs your phone"
elif [[ "$FAIL_KEYS" == *servicio-no-carga* ]]; then
  HEADLINE="DAEMON DID NOT START"
elif [[ "$FAIL_KEYS" == *caidas-seguidas* ]]; then
  HEADLINE="DAEMON CRASH LOOP"
elif [[ "$FAIL_KEYS" == *descifrado-alto* ]]; then
  HEADLINE="DECRYPTION FAILURES — ${DECFAIL} in the last hour"
else
  HEADLINE="UNSTABLE — ${KICKSTARTS_24H} daemon restarts in 24h"
fi
SUBJECT="WhatsApp connector: ${HEADLINE}"
if [ "${WA_FORCE_VERDICT:-}" = "DEAF" ]; then
  BODY="${HEADLINE}

This is a forced test of the configured WhatsApp alert channel.
"
elif [[ "$FAIL_KEYS" == *logged-out* ]]; then
  BODY="WhatsApp logged this device out. Re-pairing needs the phone. Run:
    python3 '$SCRIPT_DIR/wa-fix.py' repair

Open Linked Devices in WhatsApp and scan the QR. Existing credentials were kept."
elif [[ "$FAIL_KEYS" == *servicio-no-carga* ]]; then
  BODY="The daemon is not running and the watchdog could not start it.

Check System Settings > General > Login Items & Extensions, then run:
    python3 '$SCRIPT_DIR/wa-fix.py' fix
"
elif [[ "$FAIL_KEYS" == *caidas-seguidas* ]]; then
  BODY="The daemon has exited unexpectedly several times.

Evidence
  unexpected exits       ${CRASHES_1H} in the last hour
  daemon starts          $(hb starts24h 0) in 24h
  daemon restarts        ${KICKSTARTS_24H} in 24h

Review the diagnosis and recent logs:
    python3 '$SCRIPT_DIR/wa-fix.py' doctor
    tail -n 100 '$LOGFILE'
"
else
  BODY="$(cat <<EOF
${HEADLINE}

Positive evidence met the watchdog escalation threshold.

Evidence
  decrypt failures       ${DECFAIL} in the last hour
  unexpected exits       ${CRASHES_1H} in the last hour
  daemon restarts        ${KICKSTARTS_24H} in 24h
  connected              ${CONNECTED}
  signals                ${FAIL_KEYS%,}

What to do — one command:

    python3 '$SCRIPT_DIR/wa-fix.py' repair

It needs your phone in hand to scan a QR and takes about 6 minutes. To confirm
the diagnosis first:

    python3 '$SCRIPT_DIR/wa-fix.py' doctor

To mute alerts for up to 7 days (never indefinitely):
    echo '{"until": '\$(( \$(date +%s) + 86400 ))', "reason": "travelling"}' > '$MUTE_FILE'
EOF
)"
fi

# Try channels in order of durability. A desktop notification nobody is
# present to see is not an alert, so it is the last resort, never the only one.
sent="none"
if [ -n "$ALERT_CMD" ]; then
  if printf '%s' "$BODY" | sh -c "$ALERT_CMD \"\$1\"" _ "$SUBJECT" >>"$LOGFILE" 2>&1; then
    sent="command"
  fi
fi
if [ "$sent" = "none" ] && [ -n "$ALERT_TO" ]; then
  if [ -n "$MAIL_SENDER" ] && [ -n "$NODE_BIN" ] && [ -f "$MAIL_SENDER" ]; then
    if (cd "$(dirname "$MAIL_SENDER")" && "$NODE_BIN" "$MAIL_SENDER" \
          --to "$ALERT_TO" --subject "$SUBJECT" --body "$BODY") >>"$LOGFILE" 2>&1; then
      sent="mail-sender"
    fi
  fi
  if [ "$sent" = "none" ] && command -v mail >/dev/null 2>&1; then
    printf '%s' "$BODY" | mail -s "$SUBJECT" "$ALERT_TO" >>"$LOGFILE" 2>&1 && sent="mail"
  fi
  if [ "$sent" = "none" ] && [ -x /usr/sbin/sendmail ]; then
    printf 'To: %s\nSubject: %s\n\n%s\n' "$ALERT_TO" "$SUBJECT" "$BODY" \
      | /usr/sbin/sendmail -t >>"$LOGFILE" 2>&1 && sent="sendmail"
  fi
fi
local_sent=0
if osascript -e "display notification \"${HEADLINE}\" with title \"WhatsApp connector\"" 2>/dev/null; then
  local_sent=1
fi
if [ "$sent" = "none" ]; then
  if [ "$local_sent" -eq 1 ]; then
    log "WARNING: no durable alert channel configured (set ALERT_EMAIL or WA_ALERT_COMMAND); only a local notification was delivered"
  else
    log "ERROR: neither a durable alert channel nor the local notification delivered the alert"
  fi
fi

printf '%s\n%s\n' "$NOW" "${FAIL_KEYS%,}" > "$ALERT_STATE"
if [[ ",$FAIL_KEYS," == *,logged-out,* ]] && { [ "$sent" != none ] || { [ -z "$ALERT_CMD$ALERT_TO" ] && [ "$local_sent" -eq 1 ]; }; }; then
  : > "$LOGGED_OUT_ALERTED"
fi
log "ALERT sent (channel=${sent}) verdict=$VERDICT keys=${FAIL_KEYS%,}"
rotate_small_log
exit 0
