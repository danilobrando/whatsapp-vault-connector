#!/usr/bin/env python3
# whatsapp-vault-connector
# Copyright (c) 2026 Danny Bravo
# MIT License — see LICENSE
# https://github.com/danilobrando/whatsapp-vault-connector

"""
wa-fix.py: self-healing entry point for the WhatsApp connector.

Runs diagnostic checks against the Baileys daemon, applies automatic
fixes where possible, prints explicit manual steps for the rest,
re-verifies, and reports.

Mirrors the UX of ingest-outlook's `fetch.py fix`: this is THE command
to run when anything is wrong with WhatsApp. The orchestrator (the
LLM agent in Claude Code) is expected to invoke this silently when
the user reports any WhatsApp problem.

Subcommands:
  fix       Diagnose + auto-repair (default; runs if no subcommand given)
  doctor    Read-only diagnostic
  version   Print version

Flags:
  --quiet   Suppress normal output; emit a one-line stderr summary only
            when action was needed. Use from session-start hooks.

Exit codes:
  0    System healthy (or auto-healed to healthy)
  1    Manual intervention needed; instructions printed
  2    Hard error
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

# Single source of truth: the package version. Three different version numbers
# in one release (tool 0.1.0, package 2.x, README 2.y) is a small thing that
# makes a stranger doubt everything else.
def _pkg_version() -> str:
    try:
        import json as _j
        return _j.loads((Path(__file__).resolve().parent / "package.json")
                        .read_text(encoding="utf-8"))["version"]
    except Exception:
        return "unknown"


__version__ = _pkg_version()

SCRIPT_DIR = Path(__file__).resolve().parent
LAUNCH_AGENTS = Path.home() / "Library" / "LaunchAgents"
DEFAULT_DAEMON_LABEL = "com.whatsapp-connector.daemon"
DEFAULT_WATCHDOG_LABEL = "com.whatsapp-connector.watchdog"


def _same_path(a, b) -> bool | None:
    """Same file/directory by identity (inode), not by spelling. None if unknown."""
    try:
        return os.path.samefile(a, b)
    except (OSError, ValueError):
        return None


def _discover_plists() -> tuple[tuple[str, Path] | None, tuple[str, Path] | None]:
    """Find THIS install's launchd jobs by what they run, not by their name.

    Several installs can share a Mac (a personal account and a support
    account). The label used to come only from WHATSAPP_DAEMON_LABEL with the
    personal install's label as default, so a second install invoked without
    that variable (session hook, skill, the watchdog alert's own command)
    restarted or unloaded the personal install's daemon. The daemon plist is
    the one whose WorkingDirectory is this scripts dir; the watchdog plist is
    the one that runs this dir's wa-watchdog.sh.
    """
    daemon = watchdog = None
    try:
        plists = sorted(LAUNCH_AGENTS.glob("*.plist"))
    except OSError:
        plists = []
    import plistlib
    for p in plists:
        try:
            d = plistlib.loads(p.read_bytes())
        except Exception:
            continue
        if not isinstance(d, dict) or not isinstance(d.get("Label"), str):
            continue
        args = [a for a in (d.get("ProgramArguments") or []) if isinstance(a, str)]
        wd = d.get("WorkingDirectory")
        if (daemon is None and isinstance(wd, str)
                and any(a.endswith("run-daemon.sh") or a.endswith("daemon.mjs") for a in args)
                and _same_path(wd, SCRIPT_DIR)):
            daemon = (d["Label"], p)
        if (watchdog is None
                and any(a.endswith("wa-watchdog.sh") and _same_path(a, SCRIPT_DIR / "wa-watchdog.sh")
                        for a in args)):
            watchdog = (d["Label"], p)
    return daemon, watchdog


_FOUND_DAEMON, _FOUND_WATCHDOG = _discover_plists()
_ENV_DAEMON_LABEL = os.environ.get("WHATSAPP_DAEMON_LABEL")
# True only when a plist pointing at THIS install backs the label. Every
# launchctl action (kickstart, load, unload) requires it.
DAEMON_LABEL_VERIFIED = _FOUND_DAEMON is not None
if _FOUND_DAEMON is not None:
    DAEMON_LABEL, LAUNCHD_PLIST = _FOUND_DAEMON
else:
    DAEMON_LABEL = _ENV_DAEMON_LABEL or DEFAULT_DAEMON_LABEL
    LAUNCHD_PLIST = LAUNCH_AGENTS / f"{DAEMON_LABEL}.plist"
WATCHDOG_LABEL = (_FOUND_WATCHDOG[0] if _FOUND_WATCHDOG
                  else os.environ.get("WHATSAPP_WATCHDOG_LABEL", DEFAULT_WATCHDOG_LABEL))
WATCHDOG_PLIST = (_FOUND_WATCHDOG[1] if _FOUND_WATCHDOG
                  else LAUNCH_AGENTS / f"{WATCHDOG_LABEL}.plist")


def _label_refusal() -> str | None:
    """Why a launchctl action on DAEMON_LABEL must not run, or None if it may."""
    if DAEMON_LABEL_VERIFIED:
        return None
    where = ""
    unreadable = False
    if LAUNCHD_PLIST.is_file():
        try:
            import plistlib
            wd = plistlib.loads(LAUNCHD_PLIST.read_bytes()).get("WorkingDirectory")
            where = f" It belongs to another install ({wd})." if wd else ""
            unreadable = not wd
        except Exception:
            unreadable = True
    if unreadable:
        advice = (f" {LAUNCHD_PLIST} cannot be read. If it is this install's, move it aside and "
                  "re-run install.sh; if another install on this Mac uses it, leave it and re-run this "
                  "install's install.sh with its own labels.")
    elif where:
        advice = (" Do NOT re-run install.sh without labels: it would take over that install. "
                  "Use this install's own labels: WHATSAPP_DAEMON_LABEL=com.whatsapp-connector.<name>.daemon "
                  "WHATSAPP_WATCHDOG_LABEL=com.whatsapp-connector.<name>.watchdog bash install.sh")
    else:
        advice = " Re-run this install's install.sh to recreate its plist."
    return (f"No launchd job runs this install ({SCRIPT_DIR}); refusing to touch "
            f"'{DAEMON_LABEL}'.{where}{advice}")
HEARTBEAT_FILE = SCRIPT_DIR / ".daemon_heartbeat"
AUDIT_FILE = SCRIPT_DIR / "audit.jsonl"
PAUSE_FILE = SCRIPT_DIR / ".wa-paused"
LOGGED_OUT_FILE = SCRIPT_DIR / ".wa-logged-out"
UPDATE_LOCK_DIR = SCRIPT_DIR / ".update-lock"
FIX_LOCK_FILE = SCRIPT_DIR / ".wa-fix.lock"          # one repair at a time
FIX_OK_FILE = SCRIPT_DIR / ".wa-fix-ok"              # last clean `fix`
RESTART_STAMP_FILE = SCRIPT_DIR / ".wa-restart-last" # shared with wa-watchdog.sh
IPC_FAILING_FILE = SCRIPT_DIR / ".wa-ipc-failing"    # "<daemon pid> <first failure> <last failure> <count>"
LOGGED_OUT_ALERTED_FILE = SCRIPT_DIR / ".wa-logged-out-alerted"
RESTART_GRACE_SECONDS = 180  # a loaded Mac takes minutes to load the message store
FIX_OK_TTL_SECONDS = 60


def _watchdog_label_verified() -> bool:
    return _FOUND_WATCHDOG is not None


def _pause_until() -> int | None:
    """Return a valid future pause expiry. A corrupt or unreadable file is not a pause."""
    try:
        expiry = int(PAUSE_FILE.read_text(encoding="ascii").strip())
        return expiry if expiry > int(time.time()) else None
    except (OSError, ValueError, UnicodeError):
        return None


def _live_update_lock() -> bool:
    """The updater's existing mkdir lock is owned by the recorded live PID."""
    try:
        info = UPDATE_LOCK_DIR.stat()
    except OSError:
        return False
    try: pid = int((UPDATE_LOCK_DIR / "owner-pid").read_text().strip())
    except (OSError, ValueError): pid = 0
    try: started = float((UPDATE_LOCK_DIR / "started-at").read_text().strip())
    except (OSError, ValueError): started = info.st_mtime
    age = time.time() - started
    if age > 2 * 60 * 60:
        return False
    if pid <= 0:
        return age < 5
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except (OSError, ValueError):
        return False


def _acquire_update_lock(action: str) -> bool:
    """Acquire update.sh's mkdir lock, moving only a lock it considers stale."""
    while True:
        created = False
        try:
            UPDATE_LOCK_DIR.mkdir()
            created = True
            (UPDATE_LOCK_DIR / "owner-pid").write_text(f"{os.getpid()}\n")
            (UPDATE_LOCK_DIR / "started-at").write_text(f"{time.time()}\n")
            return True
        except FileExistsError:
            try:
                identity = UPDATE_LOCK_DIR.stat()
                try: owner = int((UPDATE_LOCK_DIR / "owner-pid").read_text())
                except (OSError, ValueError): owner = 0
                try: started = float((UPDATE_LOCK_DIR / "started-at").read_text())
                except (OSError, ValueError): started = identity.st_mtime
                age = time.time() - started
                alive = False
                if owner > 0:
                    try:
                        os.kill(owner, 0)
                        alive = True
                    except ProcessLookupError:
                        pass
                    except PermissionError:
                        alive = True
                if (alive or (owner == 0 and age < 5)) and age <= 2 * 60 * 60:
                    print(f"Cannot {action}: another update, repair, or install holds {UPDATE_LOCK_DIR}.", file=sys.stderr)
                    return False
                if UPDATE_LOCK_DIR.stat().st_ino != identity.st_ino:
                    continue
                stale = UPDATE_LOCK_DIR.with_name(f".update-lock.stale-{time.time_ns()}")
                try:
                    UPDATE_LOCK_DIR.rename(stale)
                except FileNotFoundError:
                    continue
                print(f"Moved stale update lock to {stale.name}; recovering the interrupted transaction.", file=sys.stderr)
            except FileNotFoundError:
                continue
            except OSError as e:
                print(f"Cannot inspect {UPDATE_LOCK_DIR}: {e}", file=sys.stderr)
                return False
        except OSError as e:
            if created:
                for name in ("owner-pid", "started-at"):
                    try: (UPDATE_LOCK_DIR / name).unlink()
                    except OSError: pass
                try: UPDATE_LOCK_DIR.rmdir()
                except OSError: pass
            print(f"Cannot create {UPDATE_LOCK_DIR}: {e}", file=sys.stderr)
            return False


def _release_update_lock() -> None:
    try:
        if int((UPDATE_LOCK_DIR / "owner-pid").read_text().strip()) != os.getpid():
            return
    except (OSError, ValueError):
        return
    for name in ("owner-pid", "started-at"):
        try: (UPDATE_LOCK_DIR / name).unlink()
        except OSError: pass
    try: UPDATE_LOCK_DIR.rmdir()
    except OSError: pass


def _launchctl_status(label: str, verified: bool) -> bool | None:
    """True when loaded, False only for launchctl's explicit not-found result."""
    if not verified:
        return None
    try:
        out = subprocess.run(["launchctl", "print", f"gui/{os.getuid()}/{label}"],
                             capture_output=True, text=True, timeout=5)
        if out.returncode == 0:
            return True
        message = f"{out.stdout}\n{out.stderr}".lower()
        if re.search(r"could not find service|service .* not found|not found|no such process|does not exist", message):
            return False
        return None
    except (OSError, subprocess.TimeoutExpired):
        return None


def _launchctl_loaded(label: str, verified: bool) -> bool:
    return _launchctl_status(label, verified) is True


def _bootstrap_job(label: str, plist: Path, verified: bool, during_pause: bool = False) -> tuple[bool, str]:
    if not verified or not plist.is_file():
        return False, "The job plist is not verified as belonging to this install."
    if not during_pause and _pause_until() is not None:
        return False, "Connector is intentionally paused; run wa-fix.py resume first."
    if _live_update_lock():
        return True, "Skipped launchctl while this install's update transaction is active."
    if _sync_process_running():
        return False, "sync.mjs is running for this install; launchd jobs were not bootstrapped."
    job_state = _launchctl_status(label, verified)
    if job_state is None:
        return False, "launchctl print failed or timed out; job state is unknown, so no action was taken."
    if job_state:
        return True, f"Job {label} is already loaded."
    try:
        subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(plist)],
                       capture_output=True, text=True, timeout=10, check=True)
        return True, f"Loaded {label} from this install's plist."
    except subprocess.CalledProcessError as e:
        if _launchctl_loaded(label, verified):
            return True, f"Job {label} is loaded."
        return False, f"launchctl bootstrap failed: {e.stderr or e.stdout or e}"
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, f"launchctl bootstrap error: {e}"

def _sensitive_paths() -> list[Path]:
    """Everything holding secrets or message content, not just baileys_auth/.

    The permission check used to look only at AUTH_DIR. Meanwhile ~450 MB of
    per-message secrets, sender keys and plaintext conversation content sat in
    the message stores and the state file at 0644, unexamined. Scope was the
    bug, not the threshold.
    """
    out = [AUTH_DIR,
           SCRIPT_DIR / ".message_store.json",
           SCRIPT_DIR / "baileys_store.json",
           SCRIPT_DIR / ".daemon_state.json",
           SCRIPT_DIR / ".run"]
    out += sorted(SCRIPT_DIR.glob("baileys_auth_pre_repair_*"))
    out += sorted(SCRIPT_DIR.glob("baileys_auth_backup_*"))
    out += sorted(SCRIPT_DIR.glob("baileys_auth_sessions_backup_*"))
    # Keep a lexical boundary. lstat below handles symlinks without resolving
    # them; resolving here would let an entry point the scan outside this install.
    safe = []
    for p in out:
        try:
            p.relative_to(SCRIPT_DIR)
        except ValueError:
            continue
        if p not in safe:
            safe.append(p)
    return safe
LOCK_FILE = SCRIPT_DIR / ".daemon.lock"
# The daemon socket moved out of /tmp (mode 1777 — any process on the machine
# could reach a socket that accepts `send` unauthenticated) into a 0700 run
# directory. The legacy path remains as a fallback for a half-updated install.
_SOCKET_CANDIDATES = [
    Path(os.environ["WA_SOCKET_PATH"]) if os.environ.get("WA_SOCKET_PATH") else None,
    SCRIPT_DIR / ".run" / "daemon.sock",
    Path("/tmp/whatsapp-daemon.sock"),
]
SOCKET_PATH = next((p for p in _SOCKET_CANDIDATES if p and p.exists()),
                   SCRIPT_DIR / ".run" / "daemon.sock")
AUTH_DIR = SCRIPT_DIR / "baileys_auth"
LOG_FILE = SCRIPT_DIR / "logs" / "daemon.log"
MSGSTORE_FILE = SCRIPT_DIR / ".message_store.json"

HEARTBEAT_STALE_SECONDS = 60   # 6× the new 10s heartbeat interval (was 90s for 30s interval)
HEARTBEAT_SATURATED_SECONDS = 300  # main loop sluggish but daemon likely still alive
CONNECTED_GRACE_SECONDS = 60   # daemon may be reconnecting; tolerate brief disconnects


# ---------------------------------------------------------------------------
# Logging (best-effort, matches Outlook's log.jsonl convention)
# ---------------------------------------------------------------------------

LOG_PATH = SCRIPT_DIR / "wa-fix.log.jsonl"
LOG_MAX_BYTES = 5 * 1024 * 1024


def _cap_wa_fix_log() -> None:
    """Keep the newest log tail under the cap without making logging fatal."""
    try:
        size = LOG_PATH.stat().st_size
        if size <= LOG_MAX_BYTES:
            return
        with LOG_PATH.open("rb") as stream:
            stream.seek(-4 * 1024 * 1024, os.SEEK_END)
            tail = stream.read()
        boundary = tail.find(b"\n")
        if boundary >= 0:
            tail = tail[boundary + 1:]
        LOG_PATH.write_bytes(tail)
    except OSError:
        pass


def _log_event(command: str, status: str, **fields) -> None:
    try:
        _cap_wa_fix_log()
        event = {
            "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
            "command": command,
            "status": status,
            "version": __version__,
            **fields,
        }
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(json.dumps(event, ensure_ascii=False) + "\n")
        _cap_wa_fix_log()
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Diagnostic checks
# ---------------------------------------------------------------------------

class CheckResult:
    def __init__(self, status, name, detail, fix_auto=None, fix_manual=None):
        self.status = status  # PASS | WARN | FAIL
        self.name = name
        self.detail = detail
        self.fix_auto = fix_auto
        self.fix_manual = fix_manual


# Where lsof lives on every macOS; WA_LSOF_BIN exists so tests can simulate
# a missing or failing lsof.
LSOF_BIN = os.environ.get("WA_LSOF_BIN") or ("/usr/sbin/lsof" if Path("/usr/sbin/lsof").exists() else "lsof")
OURS, NOT_OURS, UNKNOWN_OWNER = "ours", "not_ours", "unknown"


def _pid_cwd(pid: int) -> str | None:
    """Working directory of a process as lsof prints it, or None.

    lsof escapes non-ASCII bytes (\\xe2...) unless it runs with a UTF-8
    locale, and launchd jobs have no LANG. Force one, keep the raw bytes.
    """
    try:
        out = subprocess.run(
            [LSOF_BIN, "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
            capture_output=True, timeout=5,
            env={**os.environ, "LC_ALL": "en_US.UTF-8"},
        )
        for line in out.stdout.splitlines():
            if line.startswith(b"n"):
                return os.fsdecode(line[1:])
    except (OSError, subprocess.TimeoutExpired, ValueError):
        pass
    return None


def _runs_sync_mjs(pid: int) -> list[str] | None:
    """Return sync.mjs argv for a node process, or None when it is not sync."""
    try:
        out = subprocess.run(["ps", "-p", str(pid), "-o", "args="],
                             capture_output=True, text=True, timeout=5,
                             errors="surrogateescape")
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    toks = out.stdout.split()
    if not toks or not os.path.basename(toks[0]).startswith("node"):
        return None
    return toks if any(os.path.basename(t) == "sync.mjs" for t in toks[1:]) else None


def _sync_identity(pid: int) -> str:
    """Return ours only when cwd or an explicit script path proves ownership."""
    args = _runs_sync_mjs(pid)
    if not args:
        return NOT_OURS
    cwd = _pid_cwd(pid)
    if cwd is not None and os.path.exists(cwd):
        if _same_path(cwd, SCRIPT_DIR):
            return OURS
    for token in args[1:]:
        if os.path.basename(token) != "sync.mjs":
            continue
        candidate = Path(token)
        if not candidate.is_absolute():
            if cwd is None:
                continue
            candidate = Path(cwd) / candidate
        try:
            if candidate.resolve() == (SCRIPT_DIR / "sync.mjs").resolve():
                return OURS
        except OSError:
            continue
    return NOT_OURS


def _own_sync_pids() -> list[int]:
    try:
        out = subprocess.run(["pgrep", "-u", str(os.getuid()), "-f", "sync.mjs"],
                             capture_output=True, text=True, timeout=5)
        if out.returncode != 0:
            return []
        candidates = [int(x) for x in out.stdout.split()]
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return []
    return [pid for pid in candidates if _sync_identity(pid) == OURS]


def _sync_process_running() -> bool:
    return bool(_own_sync_pids())


def _runs_daemon_mjs(pid: int) -> bool:
    """True if the process is node running daemon.mjs (not an editor or a tail on it)."""
    try:
        out = subprocess.run(["ps", "-p", str(pid), "-o", "args="],
                             capture_output=True, text=True, timeout=5,
                             errors="surrogateescape")
    except (OSError, subprocess.TimeoutExpired):
        return False
    if out.returncode != 0:
        return False
    toks = out.stdout.split()
    if not toks or not os.path.basename(toks[0]).startswith("node"):
        return False
    return any(t == "daemon.mjs" or t.endswith("/daemon.mjs") for t in toks[1:])


def _daemon_identity(pid: int) -> str:
    """OURS, NOT_OURS or UNKNOWN_OWNER for a PID.

    Several installs can share a Mac (a personal account and a support
    account, each with its own LaunchAgent label and vault). Matching on the
    process name alone made one install's doctor/fix/repair report, kill or
    restart the other install's daemon. The daemon runs with WorkingDirectory
    set to its scripts dir (launchd plist), so its cwd identifies the install,
    compared by identity (samefile), never by spelling: lsof and Path.resolve
    disagree on case and on non-ASCII bytes.

    If the cwd cannot be read, launchd's PID for this install's verified
    label is still proof; otherwise the answer is UNKNOWN_OWNER, which never
    triggers a restart.
    """
    if not _runs_daemon_mjs(pid):
        return NOT_OURS
    cwd = _pid_cwd(pid)
    if cwd is not None and os.path.exists(cwd):
        return OURS if _same_path(cwd, SCRIPT_DIR) else NOT_OURS
    # launchd's PID for this install's verified label is proof on its own; ask
    # it before calling an unreadable or odd cwd someone else's (lsof escapes
    # a backslash or a tab in a path without "\\x").
    if DAEMON_LABEL_VERIFIED and _launchd_pid() == pid:
        return OURS
    if cwd is not None and "\\x" not in cwd:
        # A readable cwd that no longer exists: that install's folder is gone,
        # and this install's folder exists (this file runs from it).
        return NOT_OURS
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return NOT_OURS  # it exited between ps and lsof
    except PermissionError:
        return NOT_OURS  # another user's process
    return UNKNOWN_OWNER


def _is_our_daemon(pid: int) -> bool:
    return _daemon_identity(pid) == OURS


def _launchd_pid() -> int | None:
    """PID launchd reports for this install's own (verified) label, if any."""
    if not DAEMON_LABEL_VERIFIED:
        return None
    try:
        out = subprocess.run(["launchctl", "list", DAEMON_LABEL],
                             capture_output=True, text=True, timeout=5)
        if out.returncode == 0:
            m = re.search(r'"PID"\s*=\s*(\d+)', out.stdout)
            if m:
                return int(m.group(1))
    except (OSError, subprocess.TimeoutExpired, ValueError):
        pass
    return None


def _daemon_scan() -> tuple[int | None, list[int]]:
    """(this install's daemon PID or None, daemon.mjs PIDs of unknown owner).

    Order: the install's own lock file, then launchd's PID for this install's
    label, then any daemon.mjs process. A daemon.mjs belonging to another
    install is never returned.
    """
    candidates: list[int] = []
    try:
        candidates.append(int(LOCK_FILE.read_text().strip()))
    except (OSError, ValueError):
        pass
    lp = _launchd_pid()
    if lp is not None:
        candidates.append(lp)
    try:
        # Only this user's processes: lsof cannot read another user's cwd,
        # and another user's daemon is never this install's.
        out = subprocess.run(["pgrep", "-u", str(os.getuid()), "-f", "daemon.mjs"],
                             capture_output=True, text=True, timeout=5)
        if out.returncode == 0:
            candidates += [int(x) for x in out.stdout.split()]
    except (OSError, subprocess.TimeoutExpired, ValueError):
        pass
    seen: set[int] = set()
    unknown: list[int] = []
    for pid in candidates:
        if pid in seen:
            continue
        seen.add(pid)
        ident = _daemon_identity(pid)
        if ident == OURS:
            return pid, unknown
        if ident == UNKNOWN_OWNER:
            unknown.append(pid)
    return None, unknown


def _daemon_pid() -> int | None:
    """Return THIS install's daemon PID if running, else None."""
    return _daemon_scan()[0]


def _read_heartbeat() -> tuple[dict | None, int | None]:
    """Return (parsed_heartbeat, age_seconds) or (None, None) if missing."""
    if not HEARTBEAT_FILE.is_file():
        return None, None
    try:
        data = json.loads(HEARTBEAT_FILE.read_text(encoding="utf-8"))
        mtime = HEARTBEAT_FILE.stat().st_mtime
        age = int(time.time() - mtime)
        return data, age
    except (OSError, json.JSONDecodeError):
        return None, None


def _ipc_status(timeout: float = 5.0) -> dict | None:
    """Try to ask the daemon for its status via its Unix socket."""
    if not SOCKET_PATH.exists():
        return None
    try:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect(str(SOCKET_PATH))
        sock.sendall(b'{"cmd":"status"}\n')
        buf = b""
        while b"\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        sock.close()
        return json.loads(buf.decode("utf-8").strip())
    except (OSError, json.JSONDecodeError, socket.timeout):
        return None


def _count_recent_disconnects(window_seconds: int = 3600) -> int:
    """Count ALL Connection-closed events in the last N seconds, regardless of
    the disconnect code. Pre-0.2.0 this was scoped to code:408 (server timeout)
    only, missing 500 (server error), 401 (auth), and other codes that also
    indicate session instability and lead to "waiting for this message" drift
    on the user's primary device.
    """
    if not LOG_FILE.is_file():
        return 0
    cutoff_ms = (time.time() - window_seconds) * 1000
    count = 0
    try:
        with LOG_FILE.open("rb") as f:
            try:
                f.seek(-500_000, os.SEEK_END)
            except OSError:
                f.seek(0)
            for line in f.read().decode("utf-8", errors="replace").splitlines():
                if '"Connection closed' not in line:
                    continue
                try:
                    ts = json.loads(line).get("time")
                    if ts and ts >= cutoff_ms:
                        count += 1
                except json.JSONDecodeError:
                    continue
    except OSError:
        pass
    return count


def _daemon_code_identity() -> tuple[str | None, str | None]:
    """Extract the (browser_name, platform) tuple from daemon.mjs's makeWASocket call.

    The browser array tells the WhatsApp server how the companion device identifies
    itself: ['Vault Daemon', 'Chrome', '120.0.0'] vs the legacy ['WhatsApp Vault Daemon',
    'Desktop', '1.0.0']. When the platform is 'Desktop', WhatsApp groups this companion
    with the user's official WhatsApp Desktop app (Mac/Windows). They share a slot and
    one will evict the other under load — observed as 4+ disconnects/hour on Danny's
    setup before the 2026-05-29 fix.

    Returns (browser_name, platform) or (None, None) if the file can't be parsed.
    """
    daemon_mjs = SCRIPT_DIR / "daemon.mjs"
    if not daemon_mjs.is_file():
        return None, None
    try:
        # Find: browser: ['Name', 'Platform', 'Version'],
        # Tolerant of single/double quotes and whitespace.
        import re
        content = daemon_mjs.read_text(encoding="utf-8")
        m = re.search(
            r"browser:\s*\[\s*['\"]([^'\"]+)['\"]\s*,\s*['\"]([^'\"]+)['\"]\s*,\s*['\"][^'\"]+['\"]\s*\]",
            content,
        )
        if not m:
            return None, None
        return m.group(1), m.group(2)
    except OSError:
        return None, None


# ---------------------------------------------------------------------------
# Fix actions
# ---------------------------------------------------------------------------

# `fix --quiet` runs at every Claude session start, dozens at once on a busy
# Mac. Each run used `kickstart -k` on one missed probe: it killed a connected
# daemon, and the next runs killed its replacement while it was still loading
# (22-dic-2026: four outages of 2-3 minutes). A restart now needs evidence that
# lasts, and never touches a daemon that shows life or was just started.
def _daemon_start_time(pid: int | None) -> float | None:
    """Process start as a Unix timestamp, or None when ps cannot say."""
    if pid is None:
        return None
    try:
        out = subprocess.run(["ps", "-p", str(pid), "-o", "lstart="],
                             capture_output=True, text=True, timeout=5,
                             env={**os.environ, "LC_ALL": "C"})
        return datetime.strptime(out.stdout.strip(), "%a %b %d %H:%M:%S %Y").timestamp()
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def _live_daemon_pid() -> int | None:
    """PID of a daemon with a fresh heartbeat and a live process, else None."""
    hb, age = _read_heartbeat()
    if hb is None or age is None or age > HEARTBEAT_STALE_SECONDS:
        return None
    try:
        pid = int(hb.get("pid", 0) or 0)
        if pid <= 0:
            return None
        os.kill(pid, 0)
        return pid
    except PermissionError:
        return None
    except (OSError, TypeError, ValueError):
        return None


IPC_FAILURE_GAP_SECONDS = 300  # failures further apart are separate incidents
IPC_FAILURES_NEEDED = 3


def _read_ipc_failures(pid: int | None) -> tuple[float, float, int] | None:
    """(first, last, count) of this daemon's current run of failures, or None."""
    try:
        old_pid, first, last, count = IPC_FAILING_FILE.read_text().split()
        first_f, last_f = float(first), float(last)
        if int(old_pid) == (pid or 0) and first_f <= last_f and 0 <= time.time() - last_f <= IPC_FAILURE_GAP_SECONDS:
            return first_f, last_f, int(count)
    except (OSError, ValueError):
        pass
    return None


def _note_ipc_probe(pid: int | None, ok: bool) -> bool:
    """Record a probe. True when the failures are many, recent and lasting."""
    if ok:
        try: IPC_FAILING_FILE.unlink()
        except OSError: pass
        return False
    now = time.time()
    first, _, count = _read_ipc_failures(pid) or (now, now, 0)
    try: IPC_FAILING_FILE.write_text(f"{pid or 0} {first} {now} {count + 1}\n")
    except OSError: pass
    return _ipc_stuck(pid)


def _ipc_stuck(pid: int | None) -> bool:
    run = _read_ipc_failures(pid)
    return run is not None and run[2] >= IPC_FAILURES_NEEDED and run[1] - run[0] >= RESTART_GRACE_SECONDS


def _restart_age() -> float | None:
    try:
        age = time.time() - RESTART_STAMP_FILE.stat().st_mtime
        return age if age >= 0 else None
    except OSError:
        return None


def _fix_kickstart_daemon() -> tuple[bool, str]:
    """Load this install's daemon job if needed, otherwise restart it."""
    refusal = _label_refusal()
    if refusal:
        return False, refusal
    if _pause_until() is not None:
        return False, "Connector is intentionally paused; run wa-fix.py resume first."
    if _live_update_lock():
        return True, "Skipped launchctl while this install's update transaction is active."
    if _sync_process_running():
        return False, "sync.mjs is running for this install; the daemon was not kickstarted."
    try:
        uid = os.getuid()
        loaded = _launchctl_status(DAEMON_LABEL, DAEMON_LABEL_VERIFIED)
        if loaded is None:
            return False, "launchctl print failed or timed out; daemon job state is unknown, so no action was taken."
        if not loaded:
            running_pid = _daemon_pid()
            if running_pid is not None:
                hb, age = _read_heartbeat()
                try: heartbeat_pid = int((hb or {}).get("pid", 0) or 0)
                except (TypeError, ValueError): heartbeat_pid = 0
                if hb and age is not None and age <= HEARTBEAT_STALE_SECONDS and heartbeat_pid == running_pid:
                    return False, f"This install's daemon is already running with a fresh heartbeat (PID {running_pid}); leaving it alone."
                # A manually started daemon cannot be adopted by launchd. Stop
                # only the process already verified as this install's, then
                # let bootstrap bring it back under the job's supervision.
                try: os.kill(running_pid, 15)
                except ProcessLookupError: pass
                except OSError as e: return False, f"Cannot stop this install's untracked daemon: {e}"
                for _ in range(10):
                    time.sleep(1)
                    if _daemon_pid() != running_pid:
                        break
                if _daemon_pid() == running_pid:
                    return False, "This install's daemon did not stop for launchd recovery."
            ok, message = _bootstrap_job(DAEMON_LABEL, LAUNCHD_PLIST, DAEMON_LABEL_VERIFIED)
            if not ok:
                return False, message
        else:
            live = _live_daemon_pid()
            if live is not None:
                if not _ipc_stuck(live):
                    return False, f"The daemon shows life (PID {live}, fresh heartbeat); leaving it alone."
                for _ in range(3):
                    if (_ipc_status() or {}).get("ok"):
                        _note_ipc_probe(live, True)
                        return False, f"The daemon (PID {live}) answers again; leaving it alone."
                    time.sleep(2)
            restarted = _restart_age()
            if restarted is not None and restarted < RESTART_GRACE_SECONDS:
                return False, f"The daemon was started {int(restarted)}s ago; giving it time to come up."
            running_pid = _daemon_pid()
            started = _daemon_start_time(running_pid)
            if started is not None and 0 <= time.time() - started < RESTART_GRACE_SECONDS:
                return False, f"The daemon (PID {running_pid}) is still starting; giving it time to come up."
            if running_pid is not None and live is None:
                # Right after the Mac wakes, the heartbeat on disk is as old as
                # the sleep. A working daemon writes a new one within seconds.
                for _ in range(15):
                    if _live_daemon_pid() is not None:
                        return False, f"The heartbeat of PID {running_pid} resumed; leaving it alone."
                    time.sleep(2)
            try: RESTART_STAMP_FILE.touch()
            except OSError: pass
            # -k kills a running job. Without it launchctl starts a stopped job
            # and leaves alone one that came up since the check.
            kill = ["-k"] if running_pid is not None else []
            _log_event("restart-daemon", "hung" if kill else "stopped", daemon_pid=running_pid)
            subprocess.run(
                ["launchctl", "kickstart", *kill, f"gui/{uid}/{DAEMON_LABEL}"],
                capture_output=True, text=True, timeout=10, check=True,
            )
        # Give it a moment to come up
        for _ in range(30):
            time.sleep(1)
            pid = _daemon_pid()
            if pid is not None:
                return True, f"Daemon is running via launchd (PID {pid})."
        return False, "launchctl kickstart returned but daemon did not appear in 30s."
    except subprocess.CalledProcessError as e:
        return False, f"launchctl kickstart failed: {e.stderr or e.stdout or e}"
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, f"launchctl kickstart error: {e}"


def _fix_load_watchdog() -> tuple[bool, str]:
    # Also during a pause: the watchdog is what starts the daemon again when the
    # pause expires, and it takes no launchctl action before that.
    return _bootstrap_job(WATCHDOG_LABEL, WATCHDOG_PLIST, _watchdog_label_verified(), during_pause=True)


def cmd_ensure_watchdog(args) -> int:
    """The daemon runs this periodically, so each job can bring the other back."""
    if not _watchdog_label_verified():
        return 0
    if _launchctl_loaded(WATCHDOG_LABEL, True):
        return 0
    ok, detail = _fix_load_watchdog()
    _log_event("ensure-watchdog", "ok" if ok else "failed", detail=detail)
    return 0 if ok else 1


def cmd_pause(args) -> int:
    hours = int(getattr(args, "hours", 1))
    if hours < 1 or hours > 24:
        print("--hours must be between 1 and 24.", file=sys.stderr)
        return 2
    if _live_update_lock():
        print("Cannot pause while this install's update transaction is active.", file=sys.stderr)
        return 1
    if not DAEMON_LABEL_VERIFIED and not _watchdog_label_verified():
        print(_label_refusal() or "No launchd jobs verified as belonging to this install.", file=sys.stderr)
        return 1
    expiry = int(time.time()) + hours * 3600
    tmp = PAUSE_FILE.with_name(PAUSE_FILE.name + f".tmp-{os.getpid()}")
    try:
        tmp.write_text(f"{expiry}\n", encoding="ascii")
        os.chmod(tmp, 0o600)
        os.replace(tmp, PAUSE_FILE)
    except OSError as e:
        try: tmp.unlink()
        except OSError: pass
        print(f"Cannot write pause marker: {e}", file=sys.stderr)
        return 1

    failed: list[str] = []
    # Only the daemon is unloaded. The watchdog stays, idle, because it is what
    # starts the daemon again when the pause expires.
    if DAEMON_LABEL_VERIFIED and LAUNCHD_PLIST.is_file() and _launchctl_loaded(DAEMON_LABEL, True):
        try:
            subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{DAEMON_LABEL}"],
                           capture_output=True, text=True, timeout=10, check=True)
        except (OSError, subprocess.TimeoutExpired, subprocess.CalledProcessError):
            failed.append(DAEMON_LABEL)
    running_pid = _daemon_pid()
    if running_pid is not None:
        try:
            os.kill(running_pid, 15)
        except ProcessLookupError:
            running_pid = None
        except OSError:
            failed.append(f"{DAEMON_LABEL} PID {running_pid}")
        if running_pid is not None:
            for _ in range(10):
                time.sleep(1)
                if _daemon_pid() != running_pid:
                    running_pid = None
                    break
            if running_pid is not None:
                failed.append(f"{DAEMON_LABEL} PID {running_pid} did not stop after SIGTERM")
    ok, detail = _fix_load_watchdog()
    if not ok:
        print(f"Warning: the watchdog is not loaded, so run resume yourself: {detail}", file=sys.stderr)
    if failed:
        print(f"Pause is recorded until {expiry}, but could not unload: {', '.join(failed)}", file=sys.stderr)
        return 1
    print(f"Connector paused until {datetime.fromtimestamp(expiry).astimezone().isoformat(timespec='minutes')}.")
    return 0


def cmd_resume(args) -> int:
    if _live_update_lock():
        print("Cannot resume while this install's update transaction is active.", file=sys.stderr)
        return 1
    if not DAEMON_LABEL_VERIFIED and not _watchdog_label_verified():
        print(_label_refusal() or "No launchd jobs verified as belonging to this install.", file=sys.stderr)
        return 1
    try:
        PAUSE_FILE.unlink(missing_ok=True)
    except OSError as e:
        print(f"Cannot clear pause marker: {e}", file=sys.stderr)
        return 1
    failures = []
    for label, plist, verified in (
        (DAEMON_LABEL, LAUNCHD_PLIST, DAEMON_LABEL_VERIFIED),
        (WATCHDOG_LABEL, WATCHDOG_PLIST, _watchdog_label_verified()),
    ):
        if not verified or not plist.is_file():
            continue
        ok, detail = _bootstrap_job(label, plist, verified)
        if not ok:
            failures.append(f"{label}: {detail}")
    if DAEMON_LABEL_VERIFIED:
        for _ in range(30):
            if _daemon_pid() is not None:
                break
            time.sleep(1)
        else:
            failures.append("daemon did not appear in 30s")
    if failures:
        print("Resume incomplete: " + "; ".join(failures), file=sys.stderr)
        return 1
    print("Connector resumed.")
    return 0


def _fix_remove_stale_lock() -> tuple[bool, str]:
    try:
        if LOCK_FILE.is_file():
            try:
                pid = int(LOCK_FILE.read_text().strip())
                # Probe the PID
                os.kill(pid, 0)
                # Alive, but PIDs get reused (reboot, crash): a lock naming a
                # process that is not this install's daemon is stale too.
                if _daemon_identity(pid) == NOT_OURS:
                    LOCK_FILE.unlink()
                    return True, (f"Removed stale lock (PID {pid} is now another "
                                  "process, not this install's daemon).")
                return False, f"Lock claims PID {pid} is alive; not removing."
            except (ValueError, ProcessLookupError, PermissionError):
                LOCK_FILE.unlink()
                return True, f"Removed stale lock file (referenced dead PID)."
        return True, "No stale lock to remove."
    except OSError as e:
        return False, f"Cannot inspect lock file: {e}"


def _chmod_secret_path(name: str, mode: int, parent_fd: int) -> None:
    # Open the entry without following its final component, verify that it is
    # still the same object recorded by lstat, and chmod through that handle.
    # chmod(dir_fd=..., follow_symlinks=False) is not implemented by every
    # supported Python/OS pair (notably Linux Python), while fchmod is.
    before = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
    if stat.S_ISLNK(before.st_mode):
        raise OSError("secret entry became a symbolic link")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    if stat.S_ISDIR(before.st_mode):
        flags |= getattr(os, "O_DIRECTORY", 0)
    fd = os.open(name, flags, dir_fd=parent_fd)
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino):
            raise OSError("secret entry changed while setting permissions")
        os.fchmod(fd, mode)
    finally:
        os.close(fd)


def _fix_chmod_auth_dir() -> tuple[bool, str]:
    os.umask(0o077)
    fixed = 0
    chmod_failures = 0
    entries, walk_failures = _walk_sensitive_entries()
    root_fd = None
    try:
        if not hasattr(os, "O_DIRECTORY") or not hasattr(os, "O_NOFOLLOW"):
            chmod_failures += 1
        else:
            try:
                root_fd = os.open(SCRIPT_DIR, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            except OSError:
                chmod_failures += 1
        for _, info, relative_parts in entries:
            if stat.S_ISLNK(info.st_mode):
                continue
            target = 0o700 if stat.S_ISDIR(info.st_mode) else 0o600
            if stat.S_IMODE(info.st_mode) == target:
                continue
            if root_fd is None or not relative_parts:
                chmod_failures += 1
                continue
            parent_fd = None
            try:
                parent_fd = os.dup(root_fd)
                for component in relative_parts[:-1]:
                    child_fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
                    os.close(parent_fd)
                    parent_fd = child_fd
                name = relative_parts[-1]
                _chmod_secret_path(name, target, parent_fd)
                fixed += 1
            except OSError:
                chmod_failures += 1
            finally:
                if parent_fd is not None:
                    try: os.close(parent_fd)
                    except OSError: pass
    finally:
        if root_fd is not None:
            try: os.close(root_fd)
            except OSError: pass

    checked, remaining = _secret_permissions_state()
    success = walk_failures == 0 and chmod_failures == 0 and remaining == 0
    detail = (f"Reviewed {checked} secret entr{'y' if checked == 1 else 'ies'}; "
              f"corrected {fixed}; {remaining} unresolved; "
              f"{chmod_failures} chmod failure(s).")
    return success, detail


def _walk_sensitive_entries() -> tuple[list[tuple[Path, os.stat_result, tuple[str, ...]]], int]:
    """Walk secret paths with short-lived directory descriptors and no-follow operations."""
    entries: list[tuple[Path, os.stat_result, tuple[str, ...]]] = []
    failures = 0
    if not hasattr(os, "O_DIRECTORY") or not hasattr(os, "O_NOFOLLOW"):
        return entries, 1
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        root_fd = os.open(SCRIPT_DIR, flags)
    except OSError:
        return entries, 1
    pending: list[tuple[Path, tuple[str, ...]]] = []
    for p in _sensitive_paths():
        try:
            relative = p.relative_to(SCRIPT_DIR)
        except ValueError:
            failures += 1
            continue
        # All configured roots are direct children. Reject any future scope
        # expansion that would require resolving an unchecked path component.
        if len(relative.parts) != 1 or relative.parts[0] in (".", ".."):
            failures += 1
            continue
        pending.append((p, relative.parts))

    try:
        while pending:
            p, relative_parts = pending.pop()
            parent_fd = None
            try:
                parent_fd = os.dup(root_fd)
                for component in relative_parts[:-1]:
                    child_parent_fd = os.open(component, flags, dir_fd=parent_fd)
                    os.close(parent_fd)
                    parent_fd = child_parent_fd
                name = relative_parts[-1]
                info = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            except OSError:
                failures += 1
                continue
            try:
                entries.append((p, info, relative_parts))
                if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
                    continue
                child_fd = os.open(name, flags, dir_fd=parent_fd)
                try:
                    opened = os.fstat(child_fd)
                    if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
                        failures += 1
                        continue
                    # scandir does not own an fd supplied by the caller. Keep
                    # the open window to one directory and close it explicitly.
                    try:
                        with os.scandir(child_fd) as children:
                            names = [child.name for child in children]
                    except OSError:
                        failures += 1
                        continue
                finally:
                    os.close(child_fd)
                for child_name in names:
                    pending.append((p / child_name, relative_parts + (child_name,)))
            except OSError:
                failures += 1
            finally:
                if parent_fd is not None:
                    try: os.close(parent_fd)
                    except OSError: pass
    finally:
        try: os.close(root_fd)
        except OSError: pass
    return entries, failures


def _secret_permissions_state() -> tuple[int, int]:
    """Return (checked entries, failing entries), with no names in diagnostics."""
    entries, walk_failures = _walk_sensitive_entries()
    failures = walk_failures
    for _, info, _ in entries:
        if stat.S_ISLNK(info.st_mode):
            failures += 1
        elif stat.S_ISDIR(info.st_mode):
            if stat.S_IMODE(info.st_mode) != 0o700:
                failures += 1
        elif stat.S_IMODE(info.st_mode) != 0o600:
            # `.run` can contain the daemon's Unix socket; it is still a
            # non-directory secret entry and must be private to this user.
            failures += 1
    return len(entries), failures


def _secret_permissions_check() -> CheckResult:
    checked, bad = _secret_permissions_state()
    if bad == 0:
        return CheckResult("PASS", "secret-perms", f"all 0o700/0o600 ({checked} entries)")
    return CheckResult(
        "FAIL", "secret-perms",
        f"{bad} secret entr{'y' if bad == 1 else 'ies'} not private or inaccessible "
        "(expected directories 0o700 and files 0o600; links are not followed).",
        fix_auto=_fix_chmod_auth_dir,
    )


def _fix_create_logs_dir() -> tuple[bool, str]:
    try:
        (SCRIPT_DIR / "logs").mkdir(parents=True, exist_ok=True)
        return True, "logs/ directory ensured."
    except OSError as e:
        return False, f"Cannot create logs/: {e}"


# ---------------------------------------------------------------------------
# Check runner
# ---------------------------------------------------------------------------

# Empirically derived from 219 days of this vault's own inbox (158,818 real
# inbound events): median gap between inbound days = 1d, p99 gap = 0.40h, and
# the longest legitimate gap ever observed = 16.9h. Every gap above 18h in that
# window was a real outage. 18h therefore gives zero false positives on the
# historical record, while a 12h threshold would have produced ~12 false
# alarms per year. Re-derive with `wa-fix.py inbound` before changing these.
INBOUND_WARN_HOURS = 18
INBOUND_JIDS_WARN = 8    # low diversity is a notice, not proof of a failure
DECRYPT_WARN_1H = 5
DECRYPT_FAIL_1H = 30


def _fmt_age(seconds: float) -> str:
    """Human duration: '25d 4h', '19h 20m', '8m'."""
    s = int(max(0, seconds))
    d, r = divmod(s, 86400)
    h, r = divmod(r, 3600)
    m = r // 60
    if d: return f"{d}d {h}h"
    if h: return f"{h}h {m}m"
    return f"{m}m"


def _check_inbound_freshness(hb: dict | None) -> CheckResult:
    """Report inbound silence and diversity as notices, never repair evidence.

    Only a positive failure signal such as steady-state decrypt errors can
    justify re-pairing. Quiet accounts must remain sendable.
    """
    PASS, WARN, FAIL, UNKNOWN = "PASS", "WARN", "FAIL", "UNKNOWN"
    if hb is None:
        return CheckResult(UNKNOWN, "inbound-freshness",
                           "No heartbeat file — inbound silence cannot be measured.")
    if "lastInboundRealAt" not in hb:
        return CheckResult(UNKNOWN, "inbound-freshness",
                           "Daemon predates inbound/outbound signal separation (no "
                           "lastInboundRealAt in heartbeat). Reception cannot be verified — "
                           "update the daemon.")

    last = hb.get("lastInboundRealAt")
    jids = hb.get("inboundRealJids24h", 0)
    n24 = hb.get("inboundReal24h", 0)
    quiet_origin = last or hb.get("signalSince") or hb.get("daemonStartedAt")
    if not quiet_origin:
        return CheckResult(UNKNOWN, "inbound-freshness",
                           "No real inbound message or observation start time is available.")
    try:
        ts = datetime.fromisoformat(str(quiet_origin).replace("Z", "+00:00"))
        age = (datetime.now(timezone.utc) - ts).total_seconds()
    except (ValueError, TypeError):
        return CheckResult(UNKNOWN, "inbound-freshness",
                           f"Unparseable inbound observation time: {quiet_origin!r}")

    hrs = age / 3600.0
    if last:
        ctx = f"last real inbound {_fmt_age(age)} ago; {n24} msgs from {jids} contacts in 24h"
    else:
        ctx = f"no real inbound yet; observation started {_fmt_age(age)} ago"
    if not hb.get("signalWindowComplete"):
        ctx += " [24h window still filling]"
    window_ready = bool(hb.get("signalWindowComplete"))
    if hrs >= INBOUND_WARN_HOURS:
        return CheckResult(WARN, "inbound-freshness",
                           f"Quiet — {ctx}. Silence alone does not indicate a failure.")
    # Contact diversity is only meaningful after the full observation window.
    if window_ready and jids < INBOUND_JIDS_WARN:
        return CheckResult(WARN, "inbound-freshness",
                           f"Low inbound diversity ({jids} distinct contacts in 24h; {ctx}).")
    if not last:
        return CheckResult(PASS, "inbound-freshness", f"{ctx}; no 18h silence notice yet.")
    return CheckResult(PASS, "inbound-freshness", f"receiving — {ctx}")


def run_checks() -> list[CheckResult]:
    PASS, WARN, FAIL, UNKNOWN = "PASS", "WARN", "FAIL", "UNKNOWN"
    results: list[CheckResult] = []
    paused_until = _pause_until()

    if paused_until is not None:
        results.append(CheckResult(
            WARN, "service-pause",
            f"Connector intentionally paused until {datetime.fromtimestamp(paused_until).astimezone().isoformat(timespec='minutes')}; run wa-fix.py resume to start it."))

    # 0. Inbound silence and diversity are notices only. See _check_inbound_freshness.
    _hb_for_inbound, _hb_for_inbound_age = _read_heartbeat()
    logged_out = bool(_hb_for_inbound and _hb_for_inbound.get("state") == "LOGGED_OUT")
    results.append(_check_inbound_freshness(_hb_for_inbound))

    # 1. launchd plist
    if not DAEMON_LABEL_VERIFIED and LAUNCHD_PLIST.is_file():
        results.append(CheckResult(
            FAIL, "launchd-plist",
            _label_refusal() or "",
            fix_manual=["Re-run install.sh with this install's own labels: "
                        "WHATSAPP_DAEMON_LABEL=com.whatsapp-connector.<name>.daemon "
                        "WHATSAPP_WATCHDOG_LABEL=com.whatsapp-connector.<name>.watchdog bash install.sh"],
        ))
    elif not LAUNCHD_PLIST.is_file():
        results.append(CheckResult(
            FAIL, "launchd-plist",
            f"{LAUNCHD_PLIST} missing. The daemon won't autostart at login.",
            fix_manual=[
                "Re-run the installer from the repo to regenerate the plist files:",
                "  Re-run install.sh from the repo checkout (it is not copied into this",
                "  directory), or recreate the plist by hand from templates/.",
                f"Or copy a generated plist manually to {LAUNCHD_PLIST} and load it:",
                f"  launchctl load {LAUNCHD_PLIST}",
            ],
        ))
    else:
        results.append(CheckResult(PASS, "launchd-plist", f"{LAUNCHD_PLIST.name} present"))

    if paused_until is not None:
        results.append(CheckResult(WARN, "daemon-job", "intentionally unloaded during the active pause"))
    elif DAEMON_LABEL_VERIFIED:
        job_state = _launchctl_status(DAEMON_LABEL, True)
        if job_state is True:
            results.append(CheckResult(PASS, "daemon-job", "loaded"))
        elif job_state is None:
            results.append(CheckResult(UNKNOWN, "daemon-job", "launchctl print timed out or failed; job state is unknown and no action was taken."))
        else:
            running_pid = _daemon_pid()
            try: heartbeat_pid = int((_hb_for_inbound or {}).get("pid", 0) or 0)
            except (TypeError, ValueError): heartbeat_pid = 0
            fresh_running = bool(running_pid is not None and _hb_for_inbound
                                 and _hb_for_inbound_age is not None
                                 and _hb_for_inbound_age <= HEARTBEAT_STALE_SECONDS
                                 and heartbeat_pid == running_pid)
            if fresh_running:
                results.append(CheckResult(WARN, "daemon-job", f"launchd job is not loaded, but this install's daemon is running with a fresh heartbeat (PID {running_pid}); leaving it alone."))
            else:
                results.append(CheckResult(
                    FAIL, "daemon-job", "this install's daemon plist exists but its launchd job is not loaded.",
                    fix_auto=_fix_kickstart_daemon,
                    fix_manual=[f"launchctl bootstrap gui/{os.getuid()} '{LAUNCHD_PLIST}'"]))
    else:
        results.append(CheckResult(UNKNOWN, "daemon-job", "daemon job ownership could not be verified; no launchctl action taken."))

    # 1b. A verified watchdog can be restored by fix after launchd bootout.
    if _FOUND_WATCHDOG is not None:
        watchdog_state = _launchctl_status(WATCHDOG_LABEL, True)
        if watchdog_state is True:
            results.append(CheckResult(PASS, "watchdog-job", "loaded"))
        elif watchdog_state is None:
            results.append(CheckResult(UNKNOWN, "watchdog-job", "launchctl print timed out or failed; job state is unknown and no action was taken."))
        else:
            results.append(CheckResult(
                FAIL, "watchdog-job", "this install's watchdog plist exists but its launchd job is not loaded.",
                fix_auto=_fix_load_watchdog,
                fix_manual=[f"launchctl bootstrap gui/{os.getuid()} '{WATCHDOG_PLIST}'"]))
    elif WATCHDOG_PLIST.is_file():
        results.append(CheckResult(WARN, "watchdog-job",
                                   "watchdog plist ownership could not be verified; no launchctl action taken."))
    else:
        results.append(CheckResult(UNKNOWN, "watchdog-job", "this install's watchdog plist was not found."))

    # 2. Auth dir
    if logged_out:
        results.append(CheckResult(WARN, "auth-dir", "WhatsApp logged this device out; credentials are dormant until re-pairing."))
    elif not AUTH_DIR.is_dir():
        results.append(CheckResult(
            FAIL, "auth-dir",
            f"{AUTH_DIR} missing. WhatsApp is not paired.",
            fix_manual=[
                f"Pair with your phone (QR scan) by running sync.mjs once:",
                f"  cd '{SCRIPT_DIR}' && node sync.mjs",
                "When the QR appears, scan it from WhatsApp on your phone:",
                "  Settings → Linked Devices → Link a Device.",
                "After pairing, re-run wa-fix.",
            ],
        ))
    else:
        results.append(CheckResult(PASS, "auth-dir", f"{AUTH_DIR.name}/ present"))

    # 3. Daemon process
    pid, unknown_owner = _daemon_scan()
    if pid is None and unknown_owner:
        # Could not read whose daemon.mjs these are (lsof failed). Restarting
        # on a guess could kill a healthy daemon: report, never auto-fix.
        results.append(CheckResult(
            WARN, "daemon-process",
            f"Could not tell whether daemon.mjs PID(s) {', '.join(map(str, unknown_owner))} "
            "belong to this install (lsof gave no working directory). Not restarting.",
            fix_manual=[f"Check by hand: /usr/sbin/lsof -a -p <PID> -d cwd  (this install: {SCRIPT_DIR})"],
        ))
    elif pid is None and paused_until is not None:
        results.append(CheckResult(WARN, "daemon-process", "intentionally stopped during the active pause"))
    elif pid is None:
        results.append(CheckResult(
            FAIL, "daemon-process",
            "Daemon process is NOT running. Outgoing messages will fail.",
            fix_auto=_fix_kickstart_daemon,
        ))
    else:
        results.append(CheckResult(PASS, "daemon-process", f"running as PID {pid}"))

    # 4. Stale lock
    if LOCK_FILE.is_file():
        try:
            lock_pid = int(LOCK_FILE.read_text().strip())
            try:
                os.kill(lock_pid, 0)
                # Lock PID is alive
                lock_owner = OURS if lock_pid == pid else _daemon_identity(lock_pid)
                if lock_owner == NOT_OURS:
                    results.append(CheckResult(
                        FAIL, "daemon-lock",
                        f"Lock names PID {lock_pid}, which is not this install's daemon "
                        "(reused PID or another install); blocks restart.",
                        fix_auto=_fix_remove_stale_lock,
                    ))
                elif lock_pid != pid:
                    running = f"PID {pid}" if pid is not None else "not confirmed running"
                    results.append(CheckResult(
                        WARN, "daemon-lock",
                        f"Lock claims PID {lock_pid} but this install's daemon is {running}.",
                    ))
                else:
                    results.append(CheckResult(PASS, "daemon-lock", f"matches PID {pid}"))
            except (ProcessLookupError, PermissionError):
                results.append(CheckResult(
                    FAIL, "daemon-lock",
                    f"Stale lock pointing to dead PID {lock_pid}; blocks restart.",
                    fix_auto=_fix_remove_stale_lock,
                ))
        except ValueError:
            results.append(CheckResult(
                FAIL, "daemon-lock", "Lock file corrupt (unparseable).",
                fix_auto=_fix_remove_stale_lock,
            ))
    else:
        results.append(CheckResult(PASS, "daemon-lock", "no lock file (daemon may be starting)"))

    # 5. Heartbeat. Three-tier severity:
    #   <=60s   PASS  — main loop healthy
    #   60-300s WARN  — main loop sluggish (typically heavy history-sync processing);
    #                   only escalate if IPC is also unresponsive (next check).
    #   >300s   FAIL  — main loop genuinely stuck; auto-kickstart.
    # Observed twice on 2026-05-31 post-sync: heartbeat hit 190s/232s stale while
    # the daemon kept answering IPC and dispatching messages — that's a sluggish
    # event loop, not a dead daemon. The old FAIL-at-90s threshold triggered
    # unnecessary restarts on top of an already-healthy process.
    hb, age = _read_heartbeat()
    if paused_until is not None:
        results.append(CheckResult(WARN, "heartbeat", "not monitored while the connector is intentionally paused"))
    elif hb is None:
        results.append(CheckResult(
            WARN, "heartbeat",
            "No heartbeat file yet. If daemon just started, this clears in ~10s.",
        ))
    elif age is not None and age > HEARTBEAT_SATURATED_SECONDS:
        results.append(CheckResult(
            FAIL, "heartbeat",
            f"Heartbeat is {age}s stale (> {HEARTBEAT_SATURATED_SECONDS}s). Daemon is hung.",
            fix_auto=_fix_kickstart_daemon,
        ))
    elif age is not None and age > HEARTBEAT_STALE_SECONDS:
        results.append(CheckResult(
            WARN, "heartbeat",
            f"Heartbeat {age}s stale. Main loop sluggish (likely processing a large "
            f"history batch). IPC check next will confirm whether the daemon is still "
            f"alive end-to-end.",
        ))
    else:
        results.append(CheckResult(PASS, "heartbeat", f"fresh ({age}s old)"))

    if hb is None or "crashes24h" not in hb:
        results.append(CheckResult(UNKNOWN, "crash-loop", "daemon does not publish process crash history yet."))
    else:
        crashes_1h = int(hb.get("crashes1h", 0) or 0) if age is not None and age <= 3600 else 0
        crashes_24h = int(hb.get("crashes24h", 0) or 0)
        starts_24h = int(hb.get("starts24h", 0) or 0)
        if crashes_1h >= 6 and hb.get("connected") and age is not None and age <= HEARTBEAT_STALE_SECONDS:
            results.append(CheckResult(WARN, "crash-loop",
                                       f"{crashes_1h} unexpected daemon exits in the last hour ({crashes_24h} in 24h; {starts_24h} starts), but the daemon is connected with a fresh heartbeat."))
        elif crashes_1h >= 6:
            results.append(CheckResult(FAIL, "crash-loop",
                                       f"{crashes_1h} unexpected daemon exits in the last hour ({crashes_24h} in 24h; {starts_24h} starts).",
                                       fix_manual=[f"Review: python3 {Path(__file__).name} doctor",
                                                   f"Inspect logs: tail -n 100 '{SCRIPT_DIR / 'logs' / 'daemon.log'}'"]))
        elif crashes_1h >= 3:
            results.append(CheckResult(WARN, "crash-loop",
                                       f"{crashes_1h} unexpected daemon exits in the last hour ({crashes_24h} in 24h; {starts_24h} starts)."))
        else:
            results.append(CheckResult(PASS, "crash-loop",
                                       f"{crashes_24h} unexpected daemon exits in 24h; {starts_24h} starts."))

    # 6. Connection state (from heartbeat). Trust this only when heartbeat
    # is fresh — a stale heartbeat may report connected=true from a previous
    # daemon run that no longer exists.
    if hb is not None and age is not None and age <= HEARTBEAT_STALE_SECONDS:
        if hb.get("state") == "LOGGED_OUT":
            results.append(CheckResult(FAIL, "wa-connection",
                                       "WhatsApp logged this device out. Re-pairing needs the phone; run wa-fix.py repair."))
        elif hb.get("connected"):
            results.append(CheckResult(PASS, "wa-connection", "daemon reports connected=true"))
        else:
            results.append(CheckResult(
                WARN, "wa-connection",
                "daemon reports connected=false (may be mid-reconnect)",
            ))
    elif hb is not None:
        results.append(CheckResult(
            WARN, "wa-connection",
            "skipped (heartbeat is stale; connection state cannot be trusted)",
        ))

    # 7. IPC socket
    if SOCKET_PATH.exists():
        status = _ipc_status()
        if status and status.get("ok"):
            _note_ipc_probe(pid, True)
            results.append(CheckResult(PASS, "ipc", "socket responds to status query"))
        elif status is None and not _note_ipc_probe(pid, False):
            results.append(CheckResult(
                WARN, "ipc", "Socket did not answer this time; a restart needs three minutes of failures."))
        elif status is None:
            results.append(CheckResult(
                FAIL, "ipc",
                "Socket exists but does not respond. Daemon may be hung.",
                fix_auto=_fix_kickstart_daemon,
            ))
    else:
        if pid is not None and not _note_ipc_probe(pid, False):
            results.append(CheckResult(
                WARN, "ipc", "Daemon is running but its socket is not there yet (it may be starting)."))
        elif pid is not None:
            results.append(CheckResult(
                FAIL, "ipc",
                f"Daemon running but {SOCKET_PATH} missing; IPC unavailable.",
                fix_auto=_fix_kickstart_daemon,
            ))
        else:
            results.append(CheckResult(WARN, "ipc", "socket missing (expected when daemon is down)"))

    # 8. Authentication, backups and message-state permissions. This is
    # present even on a fresh install with no keys yet, so doctor can verify
    # private creation without requiring a prior `fix` pass.
    results.append(_secret_permissions_check())

    # 9. Logs dir
    if not (SCRIPT_DIR / "logs").is_dir():
        results.append(CheckResult(
            FAIL, "logs-dir", "logs/ missing; daemon will fail to start.",
            fix_auto=_fix_create_logs_dir,
        ))
    else:
        results.append(CheckResult(PASS, "logs-dir", "logs/ present"))

    # 10. Signal session health comes from the daemon's in-process counter.
    #
    # This used to grep the stderr log. That was wrong twice over: the log path
    # did not exist (see run-daemon.sh), and grep counts stack-trace lines, so
    # a handful of undecryptable messages read as dozens of "failures". Measured
    # 2026-09-05: log grep said 44, the actual number of undecryptable messages
    # was 8. The daemon now counts CIPHERTEXT stubs directly and publishes a
    # rate, which is the thing worth alarming on — a few failures after a
    # re-pair are normal as stale sessions get renegotiated; a sustained rate
    # is drift.
    hb_dec, _ = _read_heartbeat()
    if hb_dec is None or "decryptFail1h" not in (hb_dec or {}):
        results.append(CheckResult(
            UNKNOWN, "session-keys",
            "daemon does not publish decryptFail1h — cannot assess Signal health. "
            "Update the daemon."))
    else:
        # Prefer the steady-state rate when the daemon publishes it: failures in
        # the first moments after a restart are expected backlog renegotiation,
        # not drift, and counting them turns every maintenance restart into a
        # red doctor for an hour.
        d1h = hb_dec.get("decryptFail1hSteady", hb_dec.get("decryptFail1h", 0))
        d_raw = hb_dec.get("decryptFail1h", d1h)
        d24 = hb_dec.get("decryptFail24h", 0)
        ask_relink = bool(hb_dec.get("preKeyRepairNeedsRelinkQuestion"))
        if d1h >= DECRYPT_FAIL_1H or ask_relink:
            results.append(CheckResult(
                WARN, "session-keys",
                f"Algunos mensajes que te llegan no se pueden leer ({d1h}/h). "
                + ("El problema persiste: ¿quieres revincular?" if ask_relink else "Estoy reparándolo; puedes seguir enviando. Si persiste tras 15 minutos, preguntaré si quieres revincular.")
                + f" ({d24} en 24h)"))
        elif d1h >= DECRYPT_WARN_1H:
            results.append(CheckResult(
                WARN, "session-keys",
                f"{d1h} undecryptable messages in the last hour ({d24} in 24h). "
                f"Normal for a while after a re-pair as stale sessions renegotiate; "
                f"alarming only if it stays above {DECRYPT_FAIL_1H}/h."))
        else:
            results.append(CheckResult(
                PASS, "session-keys",
                f"{d1h} steady-state decrypt failures in the last hour "
                f"({d_raw} including post-restart churn, {d24} in 24h)"))

    # 10b. Daemon state machine. Inbound decrypt failures never block sending.
    # The inbound-freshness check above still reports silence independently.
    _st = _ipc_status() or {}
    _st_hb, _ = _read_heartbeat()
    dstate = _st.get("state") or (_st_hb or {}).get("state")
    recon = _st.get("reconnectsInWindow", (_st_hb or {}).get("reconnectsInWindow", 0))
    sends = _st.get("successfulSendsInWindow", (_st_hb or {}).get("successfulSendsInWindow", 0))
    ddec = _st.get("decryptFail1hSteady", (_st_hb or {}).get("decryptFail1hSteady", "?"))
    if dstate is None:
        results.append(CheckResult(UNKNOWN, "daemon-state", "daemon did not report a state"))
    elif dstate == "DRIFT_DETECTED":
        results.append(CheckResult(WARN, "daemon-state",
                                   f"Recepción degradada (fallos={ddec}/h); puedes seguir enviando."))
    elif dstate == "UNSTABLE":
        # Reconnect churn with no evidence that messages are failing. Worth
        # seeing, not worth alarming on, and explicitly NOT a reason to block
        # sends — that was the old behaviour and it punished flaky networks.
        results.append(CheckResult(
            WARN, "daemon-state",
            f"state: UNSTABLE — {recon} reconnects in the last 5 minutes, but nothing "
            f"indicates messages are failing. Usually a flaky network. Sends still work."))
    elif dstate == "LOGGED_OUT":
        results.append(CheckResult(
            FAIL, "daemon-state",
            "WhatsApp logged this device out. Re-pairing needs the phone.",
            fix_manual=[f"Run: python3 {Path(__file__).name} repair"]))
    elif dstate != "CONNECTED":
        results.append(CheckResult(WARN, "daemon-state",
                                   f"state: {dstate} (reconnects={recon}, sends={sends})"))
    else:
        results.append(CheckResult(PASS, "daemon-state",
                                   f"state: CONNECTED (reconnects={recon} in window)"))

    # 10c. Cryptographic key inventory. Cheap, and the best leading indicator
    # already sitting on disk: a pre-key backlog means newly started sessions
    # cannot be established, which is drift arriving before anyone notices the
    # silence. Calibrated against this install's own re-pair backups, which held
    # 13,357 session files immediately before the Sep-2026 re-pair versus 21
    # right after.
    try:
        creds = json.loads((AUTH_DIR / "creds.json").read_text(encoding="utf-8"))
        backlog = int(creds.get("nextPreKeyId", 0)) - int(creds.get("firstUnuploadedPreKeyId", 0))
        sessions = len(list(AUTH_DIR.glob("session-*.json")))
        detail = f"pre-key upload backlog {backlog}, {sessions} session files"
        if backlog > 200 or sessions > 5000:
            results.append(CheckResult(WARN, "key-inventory",
                                       f"{detail} — inventory local elevated; daemon checks server inventory and may replenish prekeys. Sending remains enabled."))
        elif backlog > 60 or sessions > 2000:
            results.append(CheckResult(WARN, "key-inventory", f"{detail} — watch this."))
        else:
            results.append(CheckResult(PASS, "key-inventory", detail))
    except (OSError, ValueError, KeyError):
        results.append(CheckResult(UNKNOWN, "key-inventory", "could not inspect credential inventory"))

    # 10d. Is there anywhere for an alert to GO?
    #
    # This project exists because a 28-day outage went unnoticed. Detection with
    # no delivery reproduces exactly that failure while looking solved, so a
    # missing alert channel is a finding, not a footnote. launchd jobs do not
    # inherit the shell environment, so the value has to be in the watchdog
    # plist — exporting it from .zshrc silently does nothing.
    wd_plist = WATCHDOG_PLIST
    chan = None
    if wd_plist.is_file():
        try:
            import plistlib
            env = plistlib.loads(wd_plist.read_bytes()).get("EnvironmentVariables", {})
            chan = (env.get("WA_ALERT_COMMAND") or "").strip() and "custom command" \
                or (env.get("ALERT_EMAIL") or "").strip() and f"email to {env.get('ALERT_EMAIL')}" \
                or None
        except Exception:
            chan = None
    if chan:
        results.append(CheckResult(PASS, "alert-channel", f"{chan} (test it: bash wa-watchdog.sh --test-alert)"))
    elif not wd_plist.is_file():
        results.append(CheckResult(UNKNOWN, "alert-channel",
                                   "watchdog plist not found; cannot tell where alerts would go"))
    else:
        results.append(CheckResult(
            WARN, "alert-channel",
            "no durable alert channel configured — an outage would only raise a local "
            "desktop notification, which is lost if you are away from the machine.",
            fix_manual=[
                "Set a destination in the watchdog plist (launchd ignores your shell env):",
                f"    /usr/libexec/PlistBuddy -c 'Set :EnvironmentVariables:ALERT_EMAIL you@example.com' '{wd_plist}'",
                f"    launchctl unload '{wd_plist}' && launchctl load '{wd_plist}'",
                "Then prove it works before you need it:",
                "    bash wa-watchdog.sh --test-alert",
            ]))

    # 10e. Who has been sending?
    #
    # The IPC socket cannot authenticate its peer: Node exposes no way to read a
    # Unix socket's peer uid without a native addon, and any process running as
    # this user could read a token we invented, so a token would be theatre. The
    # 0700 run directory is the real boundary, and within one uid there is none.
    #
    # What we can do is make it VISIBLE. Every send is recorded with the label
    # its caller reported, so traffic from anything other than the expected
    # clients surfaces here instead of going unnoticed. A label is not proof —
    # anything can claim to be the MCP server — but a process that sends without
    # bothering to label itself, or labels itself something new, is exactly what
    # you would want to be told about.
    expected = {c.strip() for c in os.environ.get(
        "WA_EXPECTED_SEND_CLIENTS", "mcp-server,wa-fix,watchdog").split(",") if c.strip()}
    if not AUDIT_FILE.is_file():
        results.append(CheckResult(PASS, "send-provenance", "no outbound sends recorded yet"))
    else:
        cutoff = datetime.now(timezone.utc).timestamp() - 24 * 3600
        counts: dict[str, int] = {}
        try:
            with AUDIT_FILE.open(encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    try:
                        rec = json.loads(line)
                        if not str(rec.get("event", "")).startswith("send."):
                            continue
                        ts = datetime.fromisoformat(
                            str(rec["ts"]).replace("Z", "+00:00")).timestamp()
                        if ts >= cutoff:
                            counts[rec.get("client") or "unknown"] = \
                                counts.get(rec.get("client") or "unknown", 0) + 1
                    except (ValueError, KeyError, TypeError):
                        continue
        except OSError:
            counts = {}
        unexpected = {k: v for k, v in counts.items() if k not in expected}
        total = sum(counts.values())
        if unexpected:
            detail = ", ".join(f"{k}={v}" for k, v in sorted(unexpected.items()))
            results.append(CheckResult(
                WARN, "send-provenance",
                f"{sum(unexpected.values())} of {total} sends in 24h came from unexpected "
                f"callers ({detail}). Anything running as you can use the socket; this is "
                f"how you find out. If it is yours, add it to WA_EXPECTED_SEND_CLIENTS.",
                fix_manual=[
                    f"Inspect the trail:  tail -50 '{AUDIT_FILE}'",
                    "Message bodies are never recorded — only a length and an 8-char digest.",
                ]))
        else:
            results.append(CheckResult(
                PASS, "send-provenance",
                f"{total} send(s) in 24h, all from expected callers"
                + (f" ({', '.join(sorted(counts))})" if counts else "")))

    # 11. Disconnect stability. Tuned 2026-05-29 after observing 4 disconnects/hr
    # was enough to cause user-visible drift ("waiting for this message" on the
    # paired iPhone). The previous threshold of 30/hr was permissive — by the time
    # it tripped, the daemon was effectively dead. Each disconnect is an opportunity
    # for the Signal Protocol Double Ratchet to drift between this companion and
    # the user's primary device, so we care about the rate, not the absolute count.
    disc = _count_recent_disconnects(3600)
    if disc > 4:
        results.append(CheckResult(
            WARN, "stability",
            f"{disc} disconnects in last hour: connection stability is degraded. Check network and competing linked devices. This alone does not mean you should repair or relink.",
        ))
    elif disc > 2:
        results.append(CheckResult(
            WARN, "stability",
            f"{disc} disconnects in last hour. Above the healthy threshold of 2/hr — "
            f"watch for drift symptoms (messages stuck in 'waiting').",
        ))
    else:
        results.append(CheckResult(PASS, "stability", f"{disc} disconnect(s) in last hour"))

    # 12. Code-identity drift. Verifies the daemon source declares itself as a
    # Chrome web session ('Chrome' platform), not the legacy 'Desktop' (which
    # collides with the official WhatsApp Desktop app on macOS/Windows). When
    # they collide, WhatsApp evicts the older companion device, producing the
    # rolling disconnects that drive session drift. Added 2026-05-29.
    browser_name, platform = _daemon_code_identity()
    if browser_name is None:
        results.append(CheckResult(
            WARN, "code-identity",
            "Could not parse browser array from daemon.mjs; identity check skipped.",
        ))
    elif platform == "Chrome":
        results.append(CheckResult(
            PASS, "code-identity",
            f"daemon advertises as '{browser_name}' / Chrome (separate slot from WhatsApp Desktop)",
        ))
    elif platform == "Desktop":
        results.append(CheckResult(
            FAIL, "code-identity",
            f"daemon.mjs declares platform '{platform}' — collides with the official "
            f"WhatsApp Desktop app's companion slot, causing recurring evictions and drift.",
            fix_manual=[
                "Edit daemon.mjs and change the makeWASocket browser line to:",
                "    browser: ['Vault Daemon', 'Chrome', '120.0.0'],",
                "Then re-pair (the platform is set during pairing and is not changed",
                "by an in-flight identity swap):",
                f"  python3 '{Path(__file__).resolve()}' repair",
            ],
        ))
    else:
        results.append(CheckResult(
            WARN, "code-identity",
            f"daemon advertises as '{browser_name}' / {platform}. Non-Chrome platforms "
            f"haven't been validated as conflict-free with the WhatsApp Desktop app.",
        ))

    # 11. messageStore freshness (informational)
    if MSGSTORE_FILE.is_file():
        try:
            size = MSGSTORE_FILE.stat().st_size
            results.append(CheckResult(PASS, "msgstore", f"persisted ({size:,} bytes; getMessage retries work across restarts)"))
        except OSError:
            results.append(CheckResult(WARN, "msgstore", "exists but unreadable"))
    else:
        results.append(CheckResult(WARN, "msgstore",
            f"{MSGSTORE_FILE.name} not yet written (clears after first message exchange)."))

    return results


# ---------------------------------------------------------------------------
# Output helpers
# ---------------------------------------------------------------------------

# Exit codes. Previously `repair` returned 1 both when the user declined and
# when the re-pair worked but left failures — two outcomes an automation must
# tell apart.
EXIT_OK, EXIT_DEGRADED, EXIT_NEEDS_HUMAN, EXIT_ABORTED, EXIT_ERROR = 0, 1, 2, 3, 4

# Checks whose failure cannot be fixed without the user's phone in hand.
_NEEDS_HUMAN = {"session-keys", "daemon-state", "auth-dir", "key-inventory"}


def _verdict(results: list[CheckResult]) -> tuple[str, str, int]:
    """Return (verdict, escalate, exit_code).

    The tool computes this so callers stop reconstructing the criterion by
    regex over column-aligned prose. The recovery skill reads `escalate`.
    """
    bad = [r for r in results if r.status in ("FAIL", "UNKNOWN")]
    if not bad:
        return ("HEALTHY", "none", EXIT_OK) if not any(
            r.status == "WARN" for r in results) else ("DEGRADED", "none", EXIT_OK)
    if any(r.name in _NEEDS_HUMAN and r.status == "FAIL" for r in results):
        return "BROKEN", "repair", EXIT_NEEDS_HUMAN
    return "BROKEN", "fix", EXIT_DEGRADED


def _as_json(results: list[CheckResult]) -> str:
    verdict, escalate, _ = _verdict(results)
    counts = {"pass": 0, "warn": 0, "fail": 0, "unknown": 0}
    for r in results:
        counts[{"PASS": "pass", "WARN": "warn", "FAIL": "fail", "UNKNOWN": "unknown"}[r.status]] += 1
    return json.dumps({
        "version": __version__,
        "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
        "verdict": verdict,
        "escalate": escalate,
        "summary": counts,
        "checks": [{"name": r.name, "status": r.status, "detail": r.detail,
                    "remediation": (r.fix_manual or [None])[0]} for r in results],
    }, ensure_ascii=False, indent=2)


def _print_results(results: list[CheckResult]) -> tuple[int, int, int]:
    passed = warned = failed = unknown = 0
    for r in results:
        print(f"  [{r.status:<7}] {r.name:<18} {r.detail}")
        if r.status == "PASS": passed += 1
        elif r.status == "WARN": warned += 1
        elif r.status == "UNKNOWN": unknown += 1
        else: failed += 1
    tail = f", {unknown} unknown" if unknown else ""
    print(f"\nSummary: {passed} passed, {warned} warning, {failed} failed{tail}.")
    if unknown:
        print("UNKNOWN means a check could not gather its evidence. That is not health.")
    # UNKNOWN is folded into `failed` for the caller so that no code path can
    # report success while a check was blind.
    return passed, warned, failed + unknown


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

def cmd_doctor(args) -> int:
    results = run_checks()
    verdict, escalate, code = _verdict(results)
    if getattr(args, "json", False):
        print(_as_json(results))
    else:
        print(f"whatsapp doctor (v{__version__})\n")
        passed, warned, failed = _print_results(results)
        if escalate == "repair":
            print(f"\nNeeds your phone: python3 {Path(__file__).name} repair")
        elif escalate == "fix":
            print(f"\nTo auto-repair, run: python3 {Path(__file__).name} fix")
    # Persist WHICH checks were not clean, not just how many. A log line saying
    # "warned: 1" made the 2026-09-02 run impossible to interpret afterwards.
    _log_event("doctor", "success" if code == EXIT_OK else "failure",
               verdict=verdict, escalate=escalate,
               not_ok=[r.name for r in results if r.status != "PASS"])
    return code


def cmd_fix(args) -> int:
    quiet = bool(getattr(args, "quiet", False))
    if quiet:
        try: ok_age = time.time() - FIX_OK_FILE.stat().st_mtime
        except OSError: ok_age = -1.0
        if 0 <= ok_age < FIX_OK_TTL_SECONDS and _live_daemon_pid() is not None:
            return 0
    try:
        lock = open(FIX_LOCK_FILE, "a")
    except OSError:
        return _cmd_fix(args, quiet)
    with lock:
        deadline = time.time() + (0 if quiet else 90)
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if quiet:
                    return 0  # another session's repair is already on it
                if time.time() >= deadline:
                    print("Another repair is still running; try again in a minute.", file=sys.stderr)
                    return 2
                time.sleep(1)
        code = _cmd_fix(args, quiet)
        if code == 0:
            try: FIX_OK_FILE.touch()
            except OSError: pass
        return code


def _cmd_fix(args, quiet: bool) -> int:

    def out(msg: str = ""):
        if not quiet:
            print(msg)

    out(f"whatsapp fix (v{__version__})\n")
    out("Step 1/3: Running diagnostics...\n")
    results = run_checks()
    if not quiet:
        _print_results(results)

    issues = [r for r in results if r.status in ("WARN", "FAIL", "UNKNOWN")]
    if not issues:
        out("\nNothing to fix. WhatsApp connector is healthy.")
        _log_event("fix", "success", issues_found=0, quiet=quiet)
        return 0

    out(f"\nStep 2/3: Addressing {len(issues)} issue(s)...\n")
    auto_fixed_names: list[str] = []
    manual_names: list[str] = []
    for i, issue in enumerate(issues, 1):
        if "daemon-job" in auto_fixed_names and issue.fix_auto is _fix_kickstart_daemon:
            out(f"[{i}/{len(issues)}] {issue.name}\n    Skipped: daemon-job recovery already ran; re-verification follows.\n")
            continue
        out(f"[{i}/{len(issues)}] {issue.name}")
        out(f"    Problem: {issue.detail}")
        if issue.fix_auto is not None:
            try:
                success, msg = issue.fix_auto()
            except Exception as e:
                success, msg = False, f"Fix raised {type(e).__name__}: {e}"
            mark = "+" if success else "x"
            out(f"    Auto-fix: [{mark}] {msg}")
            if success:
                auto_fixed_names.append(issue.name)
            else:
                manual_names.append(issue.name)
                if issue.fix_manual:
                    out("    Manual steps:")
                    for step in issue.fix_manual:
                        out(f"      {step}")
        elif issue.fix_manual:
            out("    Cannot auto-fix. Manual steps:")
            for step in issue.fix_manual:
                out(f"      {step}")
            manual_names.append(issue.name)
        else:
            out("    (No remediation defined; informational.)")
        out("")

    out("Step 3/3: Re-verifying...\n")
    results2 = run_checks()
    if not quiet:
        _print_results(results2)
    final_verdict, final_escalate, final_code = _verdict(results2)
    pending2 = sum(1 for r in results2 if r.status in ("FAIL", "UNKNOWN"))

    out("")
    if final_code == EXIT_OK:
        if final_verdict == "HEALTHY":
            out(f"WhatsApp connector healthy. Auto-fixed {len(auto_fixed_names)} issue(s).")
        else:
            warning_count = sum(1 for r in results2 if r.status == "WARN")
            out(f"WhatsApp connector has {warning_count} warning(s). Auto-fixed {len(auto_fixed_names)} issue(s).")
        if quiet and auto_fixed_names:
            print(
                f"whatsapp fix: auto-repaired {len(auto_fixed_names)} ({', '.join(auto_fixed_names)})",
                file=sys.stderr,
            )
        _log_event("fix", "success",
                   verdict=final_verdict, escalate=final_escalate,
                   auto_fixed=len(auto_fixed_names), manual=len(manual_names), quiet=quiet)
        return 0
    else:
        out(f"{pending2} issue(s) still need attention. Follow the manual steps printed above.")
        if quiet:
            pending_names = [r.name for r in results2 if r.status in ("FAIL", "UNKNOWN")]
            print(
                f"whatsapp fix: checks still {', '.join(pending_names)} need attention. "
                f"Run: python3 {Path(__file__).resolve()} fix",
                file=sys.stderr,
            )
        _log_event("fix", "partial", verdict=final_verdict, escalate=final_escalate,
                   auto_fixed=len(auto_fixed_names), manual=len(manual_names), remaining=pending2,
                   quiet=quiet)
        return final_code


def cmd_version(args) -> int:
    print(f"wa-fix v{__version__}")
    return 0


def cmd_config(args) -> int:
    """Persist validated media storage and size limits for the daemon."""
    options = (args.save_media, args.media_max_mb, args.media_daily_mb, args.read_before_reply, args.human_send, args.max_per_hour, args.max_new_recipients_per_hour)
    if all(value is None for value in options):
        print("Indica al menos una opción de configuración.", file=sys.stderr)
        return 2
    target = SCRIPT_DIR / ".media_config.json"
    try:
        config = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}
    except (OSError, ValueError):
        config = {}
    if args.save_media is not None:
        config["saveMedia"] = args.save_media == "on"
    for arg, key in ((args.read_before_reply, "readBeforeReply"), (args.human_send, "humanSend")):
        if arg is not None:
            config[key] = arg == "on"
    for arg, key in ((args.media_max_mb, "mediaMaxMb"), (args.media_daily_mb, "mediaDailyMb")):
        if arg is not None:
            if arg <= 0 or arg > 10240:
                print("Los límites deben ser enteros positivos, máximo 10240 MiB.", file=sys.stderr)
                return 2
            config[key] = arg
    for arg, key in ((args.max_per_hour, "maxPerHour"), (args.max_new_recipients_per_hour, "maxNewRecipientsPerHour")):
        if arg is not None:
            if arg < 0:
                print("Los topes deben ser cero o enteros positivos.", file=sys.stderr)
                return 2
            config[key] = arg
    value = json.dumps(config, sort_keys=True) + "\n"
    tmp = target.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        stream.write(value)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(tmp, target)
    os.chmod(target, 0o600)
    print("Configuración guardada.")
    return 0


def cmd_secure_secrets(args) -> int:
    connector_dir = os.environ.get("WA_CONNECTOR_DIR")
    if not connector_dir:
        success, detail = _fix_chmod_auth_dir()
        print(f"Secret permissions: {'PASS' if success else 'FAIL'} ({detail})")
        return 0 if success else 1

    # install.sh runs this package copy before replacing an existing install.
    # Scope only this command to that install; other doctor/fix paths continue
    # to use the directory containing the running script.
    global SCRIPT_DIR, AUTH_DIR
    previous_script_dir, previous_auth_dir = SCRIPT_DIR, AUTH_DIR
    SCRIPT_DIR = Path(connector_dir)
    AUTH_DIR = SCRIPT_DIR / "baileys_auth"
    try:
        success, detail = _fix_chmod_auth_dir()
        print(f"Secret permissions: {'PASS' if success else 'FAIL'} ({detail})")
        return 0 if success else 1
    finally:
        SCRIPT_DIR, AUTH_DIR = previous_script_dir, previous_auth_dir


# ---------------------------------------------------------------------------
# repair: full end-to-end re-pair flow
# ---------------------------------------------------------------------------

# Pairing artifacts contain a live credential: anyone who scans the QR while it
# is valid links their own device to the account. /tmp is mode 1777, so these
# were world-readable for the ~2 minutes they mattered, and the rendered PNG was
# never deleted. They live in a 0700 run directory now.
PAIR_DIR = SCRIPT_DIR / ".pair"
PAIR_LOG = PAIR_DIR / "pair.log"
QR_RAW_FILE = PAIR_DIR / "qr-raw.txt"
SYNC_SCRIPT = SCRIPT_DIR / "sync.mjs"


def _wait_for_file_nonempty(path: Path, timeout_s: int) -> bool:
    """Spin until the file exists and has size > 0, or timeout."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if path.is_file() and path.stat().st_size > 0:
                return True
        except OSError:
            pass
        time.sleep(0.5)
    return False


def _wait_for_log_marker(path: Path, marker: str, timeout_s: int) -> bool:
    """Spin until `marker` appears in the file, or timeout."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if path.is_file():
                with path.open("rb") as f:
                    if marker.encode("utf-8") in f.read():
                        return True
        except OSError:
            pass
        time.sleep(1)
    return False


def _daemon_env() -> dict:
    """Read the daemon's configured environment from its launchd plist.

    A shell does not inherit what launchd injects, so any helper we spawn by
    hand (the pairing export, most importantly) would otherwise run with
    different settings than the daemon — writing conversation files to another
    directory, or without the configured filename suffix.
    """
    keys = ("WA_INBOX_PATH", "WA_INBOX_SUFFIX", "WA_SENDER_NAME", "WA_TZ", "VAULT_ROOT")
    try:
        import plistlib
        env = plistlib.loads(LAUNCHD_PLIST.read_bytes()).get("EnvironmentVariables", {})
        return {k: str(env[k]) for k in keys if k in env}
    except Exception:
        return {}


def _ensure_pair_dir() -> None:
    os.umask(0o077)
    PAIR_DIR.mkdir(mode=0o700, exist_ok=True)
    try:
        os.chmod(PAIR_DIR, 0o700)
    except OSError:
        pass


def _purge_pair_artifacts() -> None:
    """Delete the live credential once pairing is done. Nothing here is
    diagnostic after the fact, and a stale QR image is a standing invitation."""
    for f in (PAIR_DIR.glob("*.png"), [QR_RAW_FILE]):
        for p in f:
            try:
                p.unlink()
            except OSError:
                pass


def _prune_repair_backups(keep: int = 2) -> str:
    """Keep the N most recent re-pair backups, delete the rest.

    Each re-pair snapshots baileys_auth/ and nothing ever removed the snapshot.
    By Sep-2026 that was 369 MB across 8 directories of historical Signal
    identities going back to April — every one of them a full credential for
    this account, and all of them inside Time Machine's scope.

    Version-transition backups are deliberately excluded. They are the only
    recovery path for a Baileys downgrade, so repair must never prune them.
    """
    backups = sorted(
        [d for d in SCRIPT_DIR.glob("baileys_auth_pre_repair_*") if d.is_dir()]
        + [d for d in SCRIPT_DIR.glob("baileys_auth_sessions_backup_*") if d.is_dir()],
        key=lambda d: d.stat().st_mtime)
    removed = []
    for d in backups[:-keep] if len(backups) > keep else []:
        try:
            subprocess.run(["rm", "-rf", str(d)], check=True, timeout=120)
            removed.append(d.name)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError):
            pass
    return ", ".join(removed) if removed else "none"


def _render_qr_png(raw_qr: str) -> Path | None:
    """Render the raw QR string as a PNG. Returns the path, or None if the
    qrcode library is unavailable. The terminal ASCII version is always still
    visible in the pair log as a fallback."""
    try:
        import qrcode  # type: ignore
        ts = datetime.now().strftime("%H%M%S")
        _ensure_pair_dir()
        out_path = PAIR_DIR / f"qr-{ts}.png"
        img = qrcode.make(raw_qr, box_size=12, border=4)
        img.save(out_path)
        return out_path
    except ImportError:
        return None
    except Exception:
        return None


def cmd_repair(args) -> int:
    """End-to-end re-pair: backup, stop, wipe, sync.mjs QR, daemon restart, verify.

    What this fixes that `fix` cannot:
    - Session-key drift (Bad MAC / PreKeyError loops)
    - 'waiting for this message' stuck on the paired phone
    - Wrong companion-device platform (legacy 'Desktop' vs current 'Chrome')
    - Any state where baileys_auth/ is intact but the peer no longer trusts it

    The flow:
      1. Snapshot baileys_auth/ to baileys_auth_pre_repair_<ts>/ for rollback
      2. Unload daemon launchd plist (clean stop)
      3. Wipe baileys_auth/, lock, heartbeat
      4. Launch sync.mjs in background — pulls a QR from WhatsApp
      5. Render the QR as PNG + open Preview (fallback: terminal ASCII)
      6. User scans QR with phone
      7. Wait for "Connected. Receiving history..." (sync.mjs handshake done)
      8. Allow 5s for creds.update events to persist to disk
      9. SIGTERM sync.mjs (we don't need its full history pass for the repair itself;
         user can re-run `node sync.mjs` separately if they want to backfill)
     10. launchctl load daemon plist
     11. Wait for daemon to report connected=true on IPC
     12. Run doctor; report
    """
    print(f"whatsapp repair (v{__version__})\n")
    refusal = _label_refusal()
    if refusal:
        # Repair unloads and reloads the daemon's launchd job. Without a
        # plist that points at this install it would stop someone else's.
        print(refusal)
        return 2
    print("This will re-pair the daemon with your phone. You'll need to scan a QR code.")
    print(f"Backup: baileys_auth_pre_repair_<timestamp>/  (rollback by restoring this dir)")
    print()

    if not args.yes:
        try:
            resp = input("Proceed? [y/N] ").strip().lower()
        except EOFError:
            resp = ""
        if resp not in ("y", "yes"):
            print("Aborted.")
            return 1

    if not _acquire_update_lock("repair"):
        return 2
    try:
        if _pause_until() is not None:
            try:
                PAUSE_FILE.unlink()
            except OSError as e:
                print(f"Cannot clear active pause: {e}", file=sys.stderr)
                return 2
            print("Cleared the active pause; repair will restart the daemon when pairing finishes.")
        return _cmd_repair_locked(args)
    finally:
        _release_update_lock()


def _registered_creds() -> bool:
    try:
        me = json.loads((AUTH_DIR / "creds.json").read_text(encoding="utf-8")).get("me") or {}
        return bool(str(me.get("id") or "").strip())
    except (OSError, ValueError, AttributeError):
        return False


def _stop_process(pid: int, still_ours, seconds: int = 15) -> bool:
    """SIGTERM, then SIGKILL, a process that still_ours() keeps confirming."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try: os.kill(pid, sig)
        except ProcessLookupError: return True
        except OSError: return False
        for _ in range(seconds):
            if not still_ours():
                return True
            time.sleep(1)
    return not still_ours()


def _daemon_held_down() -> bool:
    """Unload the job and stop the daemon; True when neither is left.

    A watchdog run that began just before repair took the lock can load the job
    again, so repair calls this right before each step that needs it down.
    """
    for _ in range(3):
        pid = _daemon_pid()
        if pid is None and _launchctl_status(DAEMON_LABEL, DAEMON_LABEL_VERIFIED) is not True:
            return True
        try:
            subprocess.run(["launchctl", "unload", str(LAUNCHD_PLIST)], capture_output=True, timeout=15)
        except (OSError, subprocess.TimeoutExpired):
            pass
        pid = _daemon_pid()
        if pid is not None:
            _stop_process(pid, lambda: _daemon_pid() == pid)
    return _daemon_pid() is None and _launchctl_status(DAEMON_LABEL, DAEMON_LABEL_VERIFIED) is not True


def _whatsapp_reachable() -> bool:
    try:
        out = subprocess.run(["curl", "-L", "-s", "-o", "/dev/null", "-w", "%{http_code}",
                              "--connect-timeout", "10", "--max-time", "20", "https://web.whatsapp.com/"],
                             capture_output=True, text=True, timeout=25)
        return out.stdout.strip() not in ("", "000")
    except (OSError, subprocess.TimeoutExpired):
        return False


def _finish_repair(state: dict) -> None:
    """Whatever ended repair: no orphan sync.mjs, a usable session, a daemon."""
    sync_proc = state.get("sync")
    if sync_proc is not None and sync_proc.poll() is None:
        sync_proc.terminate()
        try:
            sync_proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            sync_proc.kill()
            sync_proc.wait(timeout=10)
    if not state.get("down") or state.get("loaded"):
        return
    backup = state.get("backup")
    if state.get("wiped") and not _registered_creds() and backup is not None and backup.is_dir():
        try:
            if AUTH_DIR.is_dir():
                shutil.rmtree(AUTH_DIR)
            backup.rename(AUTH_DIR)
            print("      The previous session was put back; nothing was lost.")
        except OSError as e:
            print(f"      Could not put the previous session back: {e}")
            print(f"      Do it by hand: rm -rf baileys_auth && mv {backup.name} baileys_auth")
    if not _registered_creds():
        return  # nothing to connect with: the watchdog and doctor ask for repair
    _release_update_lock()
    try:
        subprocess.run(["launchctl", "load", str(LAUNCHD_PLIST)], capture_output=True, timeout=15)
        print("      Daemon started again.")
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f"      Could not start the daemon ({e}); the watchdog will.")


def _cmd_repair_locked(args) -> int:
    state: dict = {}

    def interrupt(_signum, _frame):
        raise KeyboardInterrupt

    previous = {}
    for sig in (signal.SIGTERM, signal.SIGHUP):
        try: previous[sig] = signal.signal(sig, interrupt)
        except (OSError, ValueError): pass
    try:
        return _repair_steps(args, state)
    except KeyboardInterrupt:
        print("\nRepair interrupted.")
        return 130
    finally:
        # A second Ctrl-C must not cut the cleanup short.
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            try: previous.setdefault(sig, signal.signal(sig, signal.SIG_IGN))
            except (OSError, ValueError): pass
        try:
            _finish_repair(state)
        finally:
            for sig, handler in previous.items():
                try: signal.signal(sig, handler)
                except (OSError, TypeError, ValueError): pass


def _repair_steps(args, state: dict) -> int:
    if not _whatsapp_reachable():
        print("WhatsApp is not reachable from this Mac right now, so no QR could appear.")
        print("Nothing was changed. Check the internet connection and run repair again.")
        return 2
    _ensure_pair_dir()
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_dir = SCRIPT_DIR / f"baileys_auth_pre_repair_{ts}"

    # 1. Backup
    print(f"[1/7] Backing up baileys_auth/ → {backup_dir.name}/...")
    if AUTH_DIR.is_dir():
        try:
            subprocess.run(["cp", "-R", str(AUTH_DIR), str(backup_dir)],
                          check=True, capture_output=True, timeout=120)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as e:
            print(f"      FAILED: {e}")
            return 2
        # The snapshot is a complete Signal identity. Lock it down immediately —
        # two of the historical backups were world-readable — and exclude it from
        # Time Machine so the credential is not replicated to every backup disk.
        try:
            os.chmod(backup_dir, 0o700)
            for q in backup_dir.rglob("*"):
                os.chmod(q, 0o700 if q.is_dir() else 0o600)
        except OSError:
            pass
        subprocess.run(["tmutil", "addexclusion", str(backup_dir)],
                       capture_output=True, timeout=15)
        print(f"      OK ({subprocess.run(['du', '-sh', str(backup_dir)], capture_output=True, text=True).stdout.split()[0]}, mode 0700, excluded from Time Machine)")
    else:
        print("      No auth dir to back up (first-time pairing).")

    # 2. Stop daemon, and any sync.mjs an interrupted repair left behind: two of
    # them would write the same credentials and QR file.
    print("[2/7] Stopping daemon...")
    state["down"] = True
    for pid in _own_sync_pids():
        _stop_process(pid, lambda: pid in _own_sync_pids())
    if _own_sync_pids() or not _daemon_held_down():
        print("      FAILED: the daemon or a previous pairing is still running. Nothing was erased.")
        return 2
    print("      Daemon: stopped")

    # 3. Wipe
    print("[3/7] Wiping baileys_auth/, lock, heartbeat...")
    state["backup"] = backup_dir if backup_dir.is_dir() else None
    state["wiped"] = True
    try:
        if AUTH_DIR.is_dir():
            subprocess.run(["rm", "-rf", str(AUTH_DIR)], check=True, timeout=60)
        for p in (LOCK_FILE, HEARTBEAT_FILE, PAIR_LOG, QR_RAW_FILE):
            try: p.unlink()
            except (OSError, FileNotFoundError): pass
    except subprocess.CalledProcessError as e:
        print(f"      FAILED: {e}")
        return 2
    print("      Cleared.")

    # 4. Launch sync.mjs
    print(f"[4/7] Launching sync.mjs (QR will appear shortly)...")
    if not _daemon_held_down():
        print("      FAILED: the daemon came back and would not stop.")
        return 2
    sync_proc = state["sync"] = subprocess.Popen(
        ["node", str(SYNC_SCRIPT)],
        cwd=str(SCRIPT_DIR),
        # Inherit the daemon's own inbox configuration, or the pairing export
        # lands somewhere other than where live messages are written.
        env={**os.environ, **_daemon_env()},
        stdout=PAIR_LOG.open("wb"),
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )

    # 5. Wait for raw QR and render
    if not _wait_for_file_nonempty(QR_RAW_FILE, timeout_s=90):
        print("      FAILED: sync.mjs did not produce a QR within 90s.")
        return 2

    raw_qr = QR_RAW_FILE.read_text(encoding="utf-8").strip()
    png = _render_qr_png(raw_qr)
    if png is not None:
        subprocess.run(["open", "-a", "Preview", str(png)], capture_output=True)
        print(f"      QR ready: {png}  (also opened in Preview)")
    else:
        print("      QR rendered in pair log (no python qrcode lib available for PNG):")
        print(f"      Run: less {PAIR_LOG}  — or `pip install qrcode[pil]` and re-run repair.")

    print()
    print(f"[5/7] WAITING FOR SCAN — On your phone:")
    print( "        WhatsApp → Settings → Linked Devices → Link a Device")
    print( "      (QR rotates every ~20s; if it expires, repair regenerates automatically)")
    print()

    # 6. Wait for pair success
    if not _wait_for_log_marker(PAIR_LOG, "Connected. Receiving history", timeout_s=300):
        print("      FAILED: pair did not complete within 5 minutes.")
        return 2

    print("      Paired successfully.")

    # 7. Allow creds to persist, then stop sync.mjs and start daemon
    print("[6/7] Persisting credentials...")
    time.sleep(5)
    try:
        sync_proc.terminate()
        sync_proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        sync_proc.kill()
        sync_proc.wait(timeout=10)

    # The new session replaces the one WhatsApp closed. A marker that cannot be
    # read must not keep the daemon dormant after a good pairing.
    for p in (LOGGED_OUT_FILE, LOGGED_OUT_ALERTED_FILE):
        try: p.unlink()
        except OSError: pass

    protected, protection_detail = _fix_chmod_auth_dir()
    if protected:
        print(f"      Credential permissions: {protection_detail}")
    else:
        print(f"      WARNING: could not secure credential permissions: {protection_detail}")

    print("[7/7] Starting daemon + verifying...")
    # The final load must be able to pass the same lock guard used by fix and
    # the watchdog; all destructive pairing work is complete at this point.
    _release_update_lock()
    try:
        subprocess.run(["launchctl", "load", str(LAUNCHD_PLIST)],
                      capture_output=True, timeout=15, check=True)
        state["loaded"] = True
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as e:
        print(f"      FAILED to start daemon: {e}")
        return 2

    # Wait for daemon connected
    deadline = time.time() + 60
    connected_via_ipc = False
    while time.time() < deadline:
        status = _ipc_status()
        if status and status.get("connected"):
            connected_via_ipc = True
            break
        time.sleep(1)

    if not connected_via_ipc:
        print("      Daemon started but did not report connected=true within 60s.")
        print("      Run `python3 wa-fix.py doctor` in a minute.")
        return 1

    # Run doctor for final report
    print()
    print("─" * 60)
    print()
    results = run_checks()
    passed, warned, failed = _print_results(results)

    _log_event("repair", "success" if failed == 0 else "partial",
               passed=passed, warned=warned, failed=failed, backup=str(backup_dir))

    _purge_pair_artifacts()
    pruned = _prune_repair_backups(keep=2)
    _log_event("repair-prune", "success", removed=pruned)
    if pruned != "none":
        print(f"\nPruned old identity backups: {pruned}")
    if failed == 0:
        print()
        print(f"Re-pair complete. Backup at: {backup_dir}")
        print("(Safe to delete after 24h of stable operation.)")
        return 0
    else:
        print()
        print(f"Re-pair completed but {failed} check(s) still failing. See above.")
        return 1


def main() -> int:
    parser = argparse.ArgumentParser(
        description="WhatsApp connector: self-healing entry point. Run this when anything is wrong.",
    )
    sub = parser.add_subparsers(dest="command")
    p_config = sub.add_parser("config", help="Persist connector options")
    p_config.add_argument("--save-media", choices=("on", "off"))
    p_config.add_argument("--media-max-mb", type=int)
    p_config.add_argument("--media-daily-mb", type=int)
    p_config.add_argument("--read-before-reply", choices=("on", "off"))
    p_config.add_argument("--human-send", choices=("on", "off"))
    p_config.add_argument("--max-per-hour", type=int)
    p_config.add_argument("--max-new-recipients-per-hour", type=int)
    p_config.set_defaults(media_max_mb=None, media_daily_mb=None)
    p_config.set_defaults(func=cmd_config)
    p_doc = sub.add_parser("doctor", help="Read-only diagnostic")
    p_doc.add_argument("--json", action="store_true", help="Machine-readable output with verdict + escalate")
    p_doc.set_defaults(func=cmd_doctor)
    p_fix = sub.add_parser("fix", help="Diagnose + auto-repair (default)")
    p_fix.add_argument("--quiet", action="store_true",
                       help="Suppress normal output; one-line stderr summary only.")
    p_fix.set_defaults(func=cmd_fix)
    p_pause = sub.add_parser("pause", help="Stop this install's daemon temporarily")
    p_pause.add_argument("--hours", type=int, default=1, help="Pause duration from 1 to 24 hours (default: 1)")
    p_pause.set_defaults(func=cmd_pause)
    p_resume = sub.add_parser("resume", help="Clear an intentional pause and load this install's jobs")
    p_resume.set_defaults(func=cmd_resume)
    p_ensure = sub.add_parser("ensure-watchdog", help="Load this install's watchdog job if it is not loaded")
    p_ensure.set_defaults(func=cmd_ensure_watchdog)
    p_secure = sub.add_parser("secure-secrets", help="Normalize and verify connector secret permissions")
    p_secure.set_defaults(func=cmd_secure_secrets)
    p_rep = sub.add_parser("repair", help="Full re-pair flow (QR scan + Signal session reset)")
    p_rep.add_argument("--yes", "-y", action="store_true",
                       help="Skip the confirmation prompt.")
    p_rep.set_defaults(func=cmd_repair)
    p_ver = sub.add_parser("version", help="Print version")
    p_ver.set_defaults(func=cmd_version)

    args = parser.parse_args()
    if args.command is None:
        args = parser.parse_args(["fix"])
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
