---
name: whatsapp-connector
description: |
  Set up, diagnose and repair the WhatsApp vault connector — a Baileys daemon
  that keeps a WhatsApp session alive on this Mac, writes every conversation
  into the user's Obsidian vault as markdown, and exposes MCP tools so Claude
  Code can read and send.

  SETUP TRIGGER — the user wants WhatsApp in their vault and it is not installed
  yet. English: "set up WhatsApp", "connect WhatsApp to my vault", "install the
  WhatsApp connector", "I want Claude to read my WhatsApp".
  Español: "conecta WhatsApp a mi vault", "instala el conector de WhatsApp",
  "quiero que Claude lea mi WhatsApp".

  RECOVERY TRIGGER — the user reports ANY WhatsApp trouble. Run the diagnostic
  FIRST, before replying. English: "WhatsApp isn't working", "messages aren't
  arriving", "stuck on waiting for this message", "I can't send", "nothing new
  in my vault", "it stopped syncing". Español: "el WhatsApp no funciona", "no me
  llegan los mensajes", "se queda en procesando", "no puedo enviar", "está raro
  lo de WhatsApp".

  Do NOT use for sending one specific message once the connector is running
  (use the whatsapp_send MCP tool), or for any other messaging platform.

  Send any requested readable regular file with whatsapp_send_document. Before
  calling it, show filename, size, destination chat, and caption and get the
  user's confirmation. System 3 owns the confirmation policy; the connector
  optionally verifies expected_sha256 and applies WA_DOCUMENT_ALLOWED_DIRS,
  WA_DOCUMENT_MAX_BYTES, and WA_DOCUMENT_BLOCKLIST only when configured. The
  MCP tool resolves the destination first and returns redacted candidates for
  ambiguous names; it never sends until one destination is resolved. The
  connector always blocks its own baileys_auth/, .run/, credential stores, and
  session backups.
---

## Envío conversacional

Al responder a un chat con mensajes entrantes pendientes, el daemon los marca leídos antes del envío. Mientras prepara un texto o documento, el contacto puede ver la presencia «escribiendo»; los envíos quedan en cola y pueden tardar hasta unos 45 segundos más la espera de cola. `wa-fix.py config --read-before-reply off` desactiva la lectura automática; `wa-fix.py config --human-send off` desactiva la presencia y las esperas humanas.

## Incoming attachments

Incoming PDFs, Office documents, text/CSV files, photos and WhatsApp voice notes can be kept under the inbox and linked from their conversation. This leaves those files on this computer, including voice notes. Keep this off unless the person gives an explicit yes. After that yes, run `wa-fix.py config --save-media on`; turn it off with `off`. One option covers every supported type. Videos, forwarded audio and stickers are not saved. Files can be found with `whatsapp_list_attachments` and opened using the returned relative path and local file-reading tools.

If the person asks to transcribe a saved voice note, do it then with whatever tools are already available on the computer. The connector does not install or download a transcription engine or model, and does not transcribe without a request.


# whatsapp-connector

## Incoming decryption failures

If daemon status or `wa-fix doctor` reports many incoming decryption failures,
explain in plain language: “Some messages arriving can't be read; I'm repairing
it. You can keep sending.” Incoming failures do not establish that outbound
sending is broken. Never run `repair`, delete sessions, or alter credentials
because of these failures alone. Baileys checks and replenishes the server
pre-key inventory when appropriate. If the rate has not fallen after 15 minutes
from the repair attempt, explain that the issue persists and ask whether the
user wants to relink. Wait for an explicit yes before any relink or repair.
Status may show individual/group and a short pseudonymous fingerprint; never
repeat a full JID or phone number from diagnostics.

Two jobs: get it installed, and keep it honest afterwards. Both start the same
way — find out whether it is already installed.

## Step 0 — locate the install (always do this first)

```bash
PLIST="$HOME/Library/LaunchAgents/com.whatsapp-connector.daemon.plist"
if [ -f "$PLIST" ]; then
  /usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$PLIST"
else
  echo "NOT_INSTALLED"
fi
```

Never hardcode a path. The install location is the user's choice and lives in
that plist. Call the result `$WA` below.

---

## If it is NOT installed — setup

**Tell the user the risks before anything else. Do not skip this.** This uses
[Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial
reverse-engineered WhatsApp client. **Automating a WhatsApp account can get it
banned**, and there is no appeal worth relying on. Their conversations will be
written to disk as plain text inside their vault. Ask them to confirm they
understand before continuing — this is their account, not yours to risk.

Requirements to check: macOS, Node 18+, Python 3.10+, an Obsidian-style vault
directory, and their phone in hand for a QR scan.

```bash
git clone https://github.com/danilobrando/whatsapp-vault-connector ~/whatsapp-vault-connector
cd ~/whatsapp-vault-connector && bash install.sh
```

`install.sh` is interactive and asks for: vault path, their display name, an
optional filename suffix, **where outage alerts should go**, and a timezone.

Two things to be opinionated about while guiding them:

- **Push them to set an alert destination.** Blank means the only alarm is a
  desktop notification, which is useless when they are away. This connector
  exists because a 28-day outage went unnoticed; detection that delivers
  nowhere reproduces exactly that.
- **After install, prove the alert works**: `bash "$WA/wa-watchdog.sh" --test-alert`.
  An untested alert channel is indistinguishable from a working one right up
  until the outage.

The installer ends by opening a QR code. They scan it with
WhatsApp → Settings → Linked Devices → Link a Device. Then restart Claude Code
so the MCP server is picked up.

---

## If it IS installed — diagnosis and repair

**Run this first, silently, before you reply to the user.** It is read-only.

```bash
python3 "$WA/wa-fix.py" doctor --json
```

Read two fields. Do not parse the prose, and do not invent your own criteria.

| `escalate` | Meaning | What you do |
|---|---|---|
| `none` | Working. May carry warnings that are not yet actionable. | Say it is fine. If the user reported a problem, it is elsewhere — their phone, the network, the other person's WhatsApp. Ask in plain language. |
| `fix` | Broken in a way the tool repairs itself. | Run `python3 "$WA/wa-fix.py" fix`, then say what was fixed in plain words. |
| `repair` | Reception is dead or the Signal session drifted. Only re-pairing clears it. | Ask for their phone, then run `python3 "$WA/wa-fix.py" repair --yes`. |

Exit codes match: `0` healthy · `1` degraded, auto-fixable · `2` needs their
phone · `3` aborted · `4` hard error.

### Silence is a notice

`inbound-freshness` reports `WARN` after 18 hours without a real inbound, and
for low diversity after a complete observation window. `QUIET` / `WARN` is a
notice only: do not run `fix` or `repair` for silence alone. A warning by itself
keeps `escalate: none`; act only when another positive failure cause sets
`escalate` to `fix` or `repair`.

### Re-pairing

`repair` wipes the current session, so between starting it and the user
scanning, the connector is fully down. **Confirm they have their phone in hand
before you start.** It takes about six minutes and opens a QR in Preview.

Messages that arrived during the outage are not recoverable. They are on the
user's phone; they were never delivered to this machine. Say so plainly rather
than implying a repair backfills them.

## Mac 3.1 update and rollback

Run every `update.sh` command (including rollback/restoration) with a tool timeout of **600000 ms**, or in the background; wait for completion and read the final output and exit status.
If it reports `stale lock moved`, let recovery finish, read the result and run `wa-fix.py doctor --json`; preserve any reported recovery directory.

The first update from a registered 2.11/2.12 clone runs its old updater. After
`git pull`, it installs the new lockfile with `npm install` and silently lowers
Baileys from 6.17.x to 6.7.24. When the new daemon starts, it copies the old
`baileys_auth/` bytes to a private
`baileys_auth_backup_<previous-version-or-desconocida>_<date>/` directory (mode `0700`) before
writing the loaded version to `.baileys-version` and opening the socket. The
backup preserves the old credentials, but does not prove that 6.7.24 can use
them without a QR. Recommend a test account before this transition. The
daemon's version backups are kept by `wa-fix repair`.

The new updater's semver guard applies when that updater is run directly from a
Mac ZIP or with `--source`; it does not protect the first clone update performed
by 2.x. Baileys 6.17.x → 6.7.22+ is the supported migration and needs no flag;
the updater backs up the session first. Any other downgrade still needs
`--allow-baileys-downgrade`, after asking the user in chat. The updater observes up to 45 seconds, finishing early after two consecutive fresh heartbeats with `connected=true` and the same PID. It fails on a dead PID
or `LOGGED_OUT`, accepts `connected=false` without logout, and it
keeps a successful update's old programs, plists, skill, and lockfiles under
`.update-prev/`. Set `CLONE_DIR` to the installation’s registered checkout. To return to the latest successful snapshot, run:

```bash
if [ -f "$WA/update.sh" ]; then
  bash "$WA/update.sh" --rollback
else
  bash "$CLONE_DIR/update.sh" --rollback
fi
```

Rollback swaps only the dependency trees recorded as moved by that snapshot,
and only if their Baileys versions match. The snapshot is consumed once and
cannot be reused. Rollback checks the daemon for the same health window; if a
required tree is missing it prints the exact `npm ci` command for the restored
lockfile, and health may fail until dependencies are restored.

There is no terminal prompt. Without a flag, rollback reports the backup and
exact restoration command. **Ask the user in chat before passing
`--restore-auth <directory>` or `--restore-auth-latest`.** The flags can run
with rollback or separately with the new updater; they rename and preserve
the current `baileys_auth/` before copying the backup.

The first legacy 2.11/2.12 clone update has no snapshot and no automatic
rollback to 2.12. If 6.7.24 rejects the session, scan a new QR to stay on 6.7.24,
or return manually to 2.12 using the backup. The new updater's `--rollback`
prints the manual guide without executing it: stop jobs,
`git -C <clone> checkout v2.12.1`, extract that tag's scripts and lock,
`npm ci --omit=dev` in the installed scripts directory, rename current
credentials, copy the backup and restart jobs. Do not run the old updater:
it pulls `main` again. Explain the guide and ask in chat before restoring
credentials. Without `.baileys-version`, 2.12 backups are labeled `desconocida`.
The daemon keeps the newest backup per origin version and requests Time
Machine exclusion; pairing records the loaded Baileys version.

## Language

Speak the user's language. Never make them say "daemon", "Baileys" or "Signal
session" — they asked about WhatsApp, not about a process supervisor.

## What not to do

- Do not paste raw tool output at them. Translate it.
- Do not tell them to restart their computer; the tool handles restarts.
- Do not run `node sync.mjs` or `send.mjs` while the daemon is up — a second
  Signal session on the same credentials is how sessions drift.
- Do not claim reception is fine because a send succeeded. They are independent,
  and conflating them is the original bug this project was built around.
