# whatsapp-vault-connector

Keep a WhatsApp session alive on your Mac, write every conversation into your
Obsidian vault as markdown, and let Claude Code read and send messages through
it — with a health layer that tells you when it breaks instead of failing quietly.

By [Danny Bravo](https://github.com/danilobrando) · MIT · **v3.1.0 — Mac and Windows**

```
   your phone ──QR──▶ ┌─────────────────────────────────────────┐
                      │  daemon.mjs   (Baileys, always running) │
   contacts ─────────▶│    ├── writes ──▶ vault/…/whatsapp-inbox/*.md
                      │    └── IPC ◀───── mcp/mcp-server.mjs ◀── Claude Code
                      └───────────────┬─────────────────────────┘
                                      │ heartbeat + inbound signal
                      ┌───────────────▼─────────────────────────┐
                      │  wa-watchdog.sh  (every 60s)            │
                      │    restarts a hung daemon               │
                      │    detects DEAF (no inbound in 18h)     │
                      │    emails you ───────────────▶ you      │
                      └───────────────┬─────────────────────────┘
                                      │ .wa-health.jsonl heartbeat
                                      ▼
                          an external dead-man check
                          (silence here is itself an alarm)
```

## Read this before you install

**This uses an unofficial library.** [Baileys](https://github.com/WhiskeySockets/Baileys)
is a reverse-engineered WhatsApp Web client. It is not endorsed by WhatsApp, and
automating your account **can get it banned**. There is no appeal process worth
relying on. Do not run this on a number you cannot afford to lose, and do not use
it to send bulk or unsolicited messages. That is the single biggest risk here and
it is not hypothetical.

**Your conversations land on disk as plain text.** Every message becomes markdown
inside your vault. If that vault syncs to a cloud service or is in a git repo, your
private conversations go with it. Check your `.gitignore` and your sync settings
before pairing.

**`baileys_auth/` is a credential.** It authenticates this machine as your WhatsApp.
Anyone who copies that directory can read and send as you. It is created `0700/0600`
and the daemon sets `umask 077`, but back it up accordingly — or rather, don't.

**Sessions drift, and re-pairing needs you.** WhatsApp companion sessions lose sync
every few weeks. When it happens, incoming messages stop decrypting and only a QR
re-pair fixes it. This project cannot automate that away; what it can do is notice
within hours instead of weeks and tell you. See [Why the health layer exists](#why-the-health-layer-exists).

## What it does not do

- Not a bot framework, and no auto-replies. It writes what arrives and sends what you ask.
- **On Windows it is read-only.** The Windows artifact links, reads and writes a
  tray; it cannot send. Sending is macOS-only for now. Linux is not supported on
  either path.
- No multi-account support. One WhatsApp number per install.
- No media download beyond a helper script. Images and audio are recorded as
  `[Image]` / `[Audio]` placeholders in the markdown.
- No history before pairing beyond what WhatsApp itself replays to a new device.
- Not affiliated with WhatsApp, Meta, or Obsidian.

## Status

Alpha, and honestly labelled. It runs in production on one vault (the author's),
where it has handled ~160,000 messages. It has not been tested by anyone else, on
any other vault layout, or on any macOS version other than the author's. Interfaces
follow semver from v2.6.0 onward; before that the history was rewritten (see
[CHANGELOG](CHANGELOG.md)). Expect to read some code if something breaks.

## Why the health layer exists

In August 2026 this connector stopped receiving messages for **28 days** and nobody
noticed. The daemon reported `connected: true` the whole time, sent outbound
messages every day, and the diagnostic tool — run by hand on day 25 — printed
`12 passed, 0 failed`.

Every check measured whether the process was breathing. None asked whether messages
were arriving. Worse, the one freshness signal it did publish was written by both
the send path and the receive path, so the vault's own scheduled reminders kept it
looking fresh through total deafness.

Everything in `wa-fix.py` and `wa-watchdog.sh` is built around not repeating that:

- `inbound-freshness` is the first check and the only one that can veto a healthy
  verdict. Thresholds come from 219 days of real inbox data — the longest legitimate
  quiet gap ever measured was 16.9h, so the alarm sits at 18h with zero historical
  false positives.
- Self-sent messages are excluded from the inbound signal by three independent tests.
- `UNKNOWN` is a distinct status. A check that cannot gather its evidence never
  reports `PASS`.
- Alerts go **out of band** (email or your own command). Alerting over WhatsApp
  would write into the very inbox the detector reads.
- The watchdog writes a heartbeat line every run, so an external check can treat its
  silence as an alarm.

## Requirements

- macOS (uses `launchd` for process supervision)
- Node.js 18+ (`brew install node` if missing)
- Python 3.9+ (the macOS `python3` is sufficient; no third-party Python packages)
- An Obsidian-style vault directory (the connector creates `⚙️ Meta/whatsapp-inbox/` inside it)
- Your phone with WhatsApp installed (for the initial QR pairing)
- ~80 MB free disk for npm dependencies

## Install

### With Claude Code (recommended)

This repository is its own plugin marketplace, so your agent can do the setup
with you:

```
/plugin marketplace add danilobrando/whatsapp-vault-connector
/plugin install whatsapp-vault-connector
```

Then just say **"set up WhatsApp in my vault"**. The plugin's skill walks
through the requirements, states the risks, runs the installer, and holds your
hand through the QR pairing. Afterwards the same skill is what repairs things
when something breaks — you say "WhatsApp isn't working" and it takes it from
there.

### By hand

```bash
git clone https://github.com/danilobrando/whatsapp-vault-connector ~/whatsapp-vault-connector
cd ~/whatsapp-vault-connector
bash install.sh
```

The installer is interactive and asks:

1. Path to your Obsidian vault root (default: `~/second-brain`)
2. Your display name as it appears on outbound messages saved to the vault
3. An optional filename suffix, e.g. `" (WhatsApp)"`, to keep conversation files
   distinguishable from your other notes
4. **Where outage alerts should go** — an email address, or your own command.
   You can leave it blank, but then the only alert is a local desktop
   notification, and `wa-fix.py doctor` will keep reminding you. Detection that
   delivers nowhere is the exact failure this project exists to prevent. Prove
   yours works with `bash wa-watchdog.sh --test-alert`.
5. Timezone

Then it copies scripts and update templates to `<vault>/connectors/whatsapp/`, **writes a
`.gitignore` there** so your Signal keys and `node_modules` cannot be committed
with your vault, installs the pinned dependencies, generates the launchd plists,
and asks whether to install optional MCP support. The default is no; choosing
MCP installs its optional SDK and registers the server. It optionally adds a
session-start hook, and walks you through pairing.

Re-running the installer is safe. It is idempotent and unloads any running
daemon first.

**The two paths do not collide.** If the Claude Code plugin is installed,
`install.sh` and `update.sh` detect it and do **not** write a second skill into
`~/.claude/skills/` — the plugin's copy is the maintained one and updates with
the plugin. A skill left over from a pre-plugin install is retired to
`SKILL.md.superseded-by-plugin` rather than left to compete. Set
`WA_FORCE_SKILL=1` if you want a standalone copy anyway.

### Updating

```bash
bash "<vault>/connectors/whatsapp/update.sh"
```

It uses the checkout registered at install, preserves your settings and MCP
choice, and prepares `npm ci` from the lockfiles before replacing the running
programs. A backup of the previous `node_modules` is kept as `node_modules.prev`.
The updater observes the daemon for up to 45 seconds
(`WA_UPDATE_HEALTH_SECONDS` can change it), finishing early after two consecutive
fresh heartbeats with `connected=true` and the same PID. A dead PID or a newly
logged-out state fails the update. If it was already logged out before the update,
a live daemon with a fresh heartbeat is accepted and the updater reports that
re-pairing is needed. `connected=false` by itself is accepted while offline.
It keeps previous programs, plists, skill, and lockfiles in `.update-prev/`;
run `bash "<vault>/connectors/whatsapp/update.sh" --rollback` to restore the
latest snapshot once. Its manifest records which dependency trees it moved
and their Baileys versions; rollback swaps only matching trees from that
update, marks the snapshot consumed, and checks the daemon for the same window.
If a required previous tree is missing, it prints the exact `npm ci` command
for the restored lockfile; daemon health may fail until that command is run.
Update and rollback share a lock.

Rollback never prompts on a terminal. It reports any credential backup and
the exact restoration command. After confirmation in chat, use
`--restore-auth <directory>` or `--restore-auth-latest`, either with
`--rollback` or separately using the new updater. Restoration renames the
current `baileys_auth/` and preserves it. For the
first update from a Mac ZIP, run that ZIP's `update.sh`; for later ZIP updates,
extract the new package and run the installed updater with
`--source "/path/to/extracted/package"`. A one-off `--source` does not replace an
existing registered git clone, while a new ZIP replaces an older one, so a later
plain update never goes back to it; the updater warns if the source package version
does not advance. ZIP users should pass each new extraction explicitly. If no
source is available, it stops before changing the installation and explains
how to recover.

All 2.11.x and 2.12.x installs have Baileys 6.17.x, which is newer than this
release's pinned 6.7.24. On the first update from a registered clone, the
installed 2.x updater runs: it pulls `main` and runs `npm install`, silently
downgrading Baileys to 6.7.24 without asking. When the new daemon starts, it
detects the version change, copies `baileys_auth/` byte for byte to a private
`baileys_auth_backup_<old-version-or-desconocida>_<date>/` directory with mode `0700`, then
records the loaded version in `baileys_auth/.baileys-version`. The new updater's
semver guard applies when that updater is run directly, such as from a Mac ZIP
or with `--source`; it cannot guard the first clone update performed by 2.x.
The guard treats Baileys 6.17.x → 6.7.22 or later as the supported migration
(6.17.x predates the May 2026 security fix): it continues without a flag, after
the private session backup. Any other move to an older Baileys still stops
unless you pass `--allow-baileys-downgrade`.
The backup protects the old credential bytes, but it cannot guarantee that
6.7.24 can reuse a 6.17.x session without a QR. Test that transition with a
test account before recommending it to others. `wa-fix repair` preserves these
version-transition backups. The daemon retains the newest backup per origin
version and asks Time Machine to exclude it when `tmutil` is available. Pairing
writes `.baileys-version`; 2.12 credentials without that metadata are labeled
`desconocida`.

The first legacy clone update creates no `.update-prev/`, so **there is no
automatic rollback to 2.12**. If 6.7.24 rejects the session, a new QR is needed
to continue on 6.7.24. The backup can instead be used to return manually to
2.12. Run the new updater's `--rollback` to print the guided commands without
executing them: stop the jobs, `git -C <clone> checkout v2.12.1`, extract that
tag's tracked scripts (including its package and lock), run `npm ci --omit=dev`
in the installed scripts directory, rename the current credentials, copy the
backup and restart the jobs. Do not run the old updater during recovery: it
pulls `main` again.

## Windows 10/11 (read-only)

The connector also runs on Windows 10/11 **without administrator rights**, as a
read-only artifact. It pairs with a QR or a phone pairing code, reads
conversations, and writes them to a tray in WhatsApp's Spanish export format. It
**cannot send** — there is no send command, no `whatsapp_send` tool and no
reachable `sendMessage`, and the build fails if one reappears.

- **Node:** the official `win-x64` zip, pinned by version and SHA-256 in
  [`windows/NODE-VERSION`](windows/NODE-VERSION). Nothing is installed machine-wide.
- **State:** connector state lives under `%LOCALAPPDATA%\System3\whatsapp\3.1.0\state\`;
  program files and portable Node stay outside that state directory.
- **Scheduling:** not in the connector. It offers `run` (foreground) and `stop`;
  the product's launcher owns the schedule.
- **Tray:** `contrato.json` declares `dd/mm/aa` and 24-hour time. Each allowed
  chat gets a 16-hex SHA-256 JID folder with `chat.json` and a fresh lote per
  sync; documents stay inside their lote and other media is omitted.

```bat
:: unpack the artifact and portable Node under %LOCALAPPDATA%\System3\whatsapp\3.1.0\
node cli.mjs version
node cli.mjs link --code 57300XXXXXXX
node cli.mjs allow --set allow.json
node cli.mjs sync-once --bandeja "%USERPROFILE%\vault\whatsapp-tray"
node cli.mjs status --json
node cli.mjs logout
```

Exit codes: `0` ok · `2` usage · `3` not linked · `4` no network · `5` invalid
session · `10` internal.

Build the Mac package from the positive production inventory, then install the
Windows production dependencies and build its read-only package:

```bash
node scripts/build-mac.mjs --out ../out
cd scripts && npm ci --omit=dev
cd mcp && npm ci --omit=dev  # only when MCP support is enabled
node build-win-readonly.mjs --out ../out
node check-readonly.mjs ../out/whatsapp-vault-connector-v3.1.0-win-x64.zip
node --test test/build-win.test.mjs test/check-readonly.test.mjs
```

## Pairing

When the installer reaches step 11, a QR code prints to the terminal. On your phone:

- Open WhatsApp
- Settings → Linked Devices → Link a Device
- Point the camera at the QR code on your laptop screen

After "Connected" appears, the script continues to download recent message history. For accounts with thousands of chats this can take several minutes. Let it finish before continuing.

## Daily use

You don't type commands. When you notice something wrong with WhatsApp — messages stuck on "processing", chats not appearing in the vault, can't send — just tell Claude Code in plain language. The `whatsapp-recovery` skill is loaded globally and the agent will run the diagnostic and either auto-repair or guide you through any manual fix.

If you ever want to drive it yourself:

```bash
WA="<vault>/connectors/whatsapp"

python3 "$WA/wa-fix.py" doctor          # read-only diagnostic
python3 "$WA/wa-fix.py" doctor --json   # verdict + escalate, for tooling
python3 "$WA/wa-fix.py" fix             # diagnose, then auto-repair what it can
python3 "$WA/wa-fix.py" pause           # intentional stop for one hour
python3 "$WA/wa-fix.py" pause --hours 4 # pause for 1–24 hours
python3 "$WA/wa-fix.py" resume          # clear the pause and start now
python3 "$WA/wa-fix.py" repair          # full re-pair — needs your phone, ~6 min
python3 "$WA/wa-fix.py" version

bash "$WA/wa-watchdog.sh" --test-alert  # prove your alert channel works
```

`pause` unloads this install's verified daemon job. The watchdog stays loaded but
idle, and starts the daemon again when the pause expires; `resume` starts it
immediately. Outside a pause, the watchdog and the daemon bring each other back
if one of their launchd jobs is unloaded.

Exit codes: `0` healthy · `1` degraded, auto-fixable · `2` needs your phone ·
`3` aborted · `4` hard error.

`repair` wipes the current session before showing you a QR, so the connector is
fully down until you scan. Have your phone in hand before you start, and know
that messages missed during an outage are not recovered — they are on your
phone, they were never delivered here.

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│ Claude Code session                                          │
│   ┌────────────────────────────┐                             │
│   │ whatsapp-recovery skill    │ ← triggers on user phrases  │
│   │ (auto-runs wa-fix on issue)│                             │
│   └────────────────────────────┘                             │
│   ┌────────────────────────────┐                             │
│   │ whatsapp MCP server tools  │ ← whatsapp_send, etc.       │
│   └─────────────┬──────────────┘                             │
└─────────────────┼────────────────────────────────────────────┘
                  │ Unix socket
                  ▼
┌──────────────────────────────────────────────────────────────┐
│ daemon.mjs (long-running, managed by launchd)                │
│   ┌─────────────────────┐  ┌──────────────────────────┐      │
│   │ Baileys connection  │  │ IPC server (.sock)       │      │
│   │ (WhatsApp Multi-Dev)│  │ status / send / search   │      │
│   └─────────────────────┘  └──────────────────────────┘      │
│   ┌─────────────────────┐  ┌──────────────────────────┐      │
│   │ Persistent          │  │ Heartbeat file (30s)     │      │
│   │ messageStore (disk) │  │ for hang detection       │      │
│   └─────────────────────┘  └──────────────────────────┘      │
└──────────────────────────────────────────────────────────────┘
   │                                                       ▲
   │ append messages                                       │ kickstart on hang
   ▼                                                       │
┌─────────────────────────────────────┐  ┌──────────────────────┐
│ <vault>/⚙️ Meta/whatsapp-inbox/      │  │ wa-watchdog.sh (60s) │
│ One markdown file per conversation  │  │ (separate launchd)   │
└─────────────────────────────────────┘  └──────────────────────┘
```

## What the diagnostic checks

Generated from `wa-fix.py` by `scripts/gen-docs.py`, so it cannot drift from the
code. Run `python3 scripts/gen-docs.py --check` to verify.

| Check | If it fails |
|---|---|
| `inbound-freshness` | `repair` — needs your phone |
| `launchd-plist` | reported, manual |
| `auth-dir` | `repair` — needs your phone |
| `daemon-process` | `fix` — automatic |
| `daemon-lock` | `fix` — automatic |
| `heartbeat` | `fix` — automatic |
| `wa-connection` | reported, manual |
| `ipc` | `fix` — automatic |
| `secret-perms` | `fix` — automatic |
| `logs-dir` | `fix` — automatic |
| `session-keys` | `repair` — needs your phone |
| `daemon-state` | `repair` — needs your phone |
| `key-inventory` | `repair` — needs your phone |
| `alert-channel` | reported, manual |
| `send-provenance` | reported, manual |
| `stability` | reported, manual |
| `code-identity` | reported, manual |
| `msgstore` | reported, manual |

18 checks. `inbound-freshness` runs first and is the only one that can veto a healthy verdict.

`python3 wa-fix.py doctor --json` returns a `verdict` and an `escalate` field
(`none` / `fix` / `repair`) so tooling reads a decision instead of parsing
prose. Exit codes: `0` healthy, `1` degraded and auto-fixable, `2` needs your
phone, `3` aborted, `4` hard error.

## Privacy and security

- `baileys_auth/` contains your WhatsApp Signal Protocol identity and session keys. Treat it as your highest-sensitivity secret. Mode is set to `0700/0600` on install and auto-fixed by `wa-fix` if it drifts.
- The IPC socket lives at `<install>/.run/daemon.sock` inside a `0700` directory — deliberately **not** in `/tmp`, which is world-writable. It is mode `0600`, but it **does not authenticate its caller**: any process running as your user can send WhatsApp messages in your name. See [SECURITY.md](SECURITY.md) for the full list of known gaps.
- The installer writes a `.gitignore` into the install directory so your Signal keys, message store and `node_modules` cannot be committed with your vault. **Verify it is there** if your vault is a git repo — this directory sits inside your vault.
- Markdown files in `⚙️ Meta/whatsapp-inbox/` contain plaintext message history. If your vault is synced via Dropbox / iCloud / git, you are placing this content with those providers — that's a decision you make, not a property of the connector. The `.gitignore` in this repo excludes `baileys_auth/`, `node_modules/`, logs, and runtime state files, but does not exclude your vault content (which lives outside the repo).
- For revocation: WhatsApp → Settings → Linked Devices → unlink the daemon entry. That invalidates the keys server-side. Then delete the `baileys_auth/` directory inside `<vault>/connectors/whatsapp/` to remove local state.

## What's inside

```
.
├── .claude-plugin/                               # makes this repo a Claude Code plugin
│   ├── plugin.json                               #   + its own marketplace
│   └── marketplace.json
├── skills/whatsapp-connector/SKILL.md            # the skill your agent installs
├── install.sh                                    # interactive installer
├── update.sh                                     # in-place upgrade, preserves settings
├── README.md · CHANGELOG.md · CHANGELOG.es.md
├── SECURITY.md                                   # assets, controls, known gaps
├── CONTRIBUTING.md
├── LICENSE                                       # MIT
├── .gitignore                                    # excludes runtime state
├── scripts/                                      # connector source code
│   ├── daemon.mjs                                # long-running Baileys process
│   ├── mcp/mcp-server.mjs                        # MCP tools for Claude Code
│   ├── mcp/package.json + package-lock.json      # isolated, opt-in MCP SDK
│   ├── sync.mjs                                  # one-shot QR pairing + history export
│   ├── send.mjs / send-document.mjs              # standalone send helpers
│   ├── download_wa_photo.mjs                     # contact photo helper
│   ├── wa-fix.py                                 # self-healing doctor + fix
│   ├── atomic-auth-state.mjs                     # crash-safe Signal key writes
│   ├── wa-watchdog.sh                            # 60s liveness + reception detector
│   ├── gen-docs.py                               # regenerates the check table
│   ├── hooks/pre-commit                          # blocks real numbers from commits
│   ├── run-daemon.sh                             # launchd entry point (rotates logs)
│   └── package.json                              # Baileys and runtime deps
└── templates/                                    # placeholders substituted at install
    ├── whatsapp-daemon.plist.template
    ├── whatsapp-watchdog.plist.template
    ├── whatsapp-mcp.sh.template
    └── SKILL.md.template
```

## Uninstall

```bash
# Read the labels you used (defaults shown):
DAEMON_LABEL="com.whatsapp-connector.daemon"
WATCHDOG_LABEL="com.whatsapp-connector.watchdog"

# Stop and remove launchd jobs
launchctl unload ~/Library/LaunchAgents/${DAEMON_LABEL}.plist
launchctl unload ~/Library/LaunchAgents/${WATCHDOG_LABEL}.plist
rm ~/Library/LaunchAgents/${DAEMON_LABEL}.plist
rm ~/Library/LaunchAgents/${WATCHDOG_LABEL}.plist

# Remove MCP launcher + skill
rm ~/.claude/whatsapp-mcp.sh
rm -rf ~/.claude/skills/whatsapp-recovery

# If you installed via the plugin, remove it from Claude Code as well:
#   /plugin uninstall whatsapp-vault-connector
#
# Remove the "whatsapp" entry from .mcp.json manually (or with jq)

# Vault scripts dir and inbox can stay (they're your conversation history)
# Uninstalling does NOT remove your WhatsApp credentials. Do it explicitly:
#   rm -rf "<vault>/connectors/whatsapp/baileys_auth" \
#          "<vault>/connectors/whatsapp"/baileys_auth_*
# Then unlink the device from your phone:
#   WhatsApp -> Settings -> Linked Devices -> tap this device -> Log out
# Your conversation markdown at <vault>/⚙️ Meta/whatsapp-inbox/ is your history;
# it stays unless you remove it yourself.
```

On your phone also remove the linked device: WhatsApp → Settings → Linked Devices → tap the daemon entry → Log out.

## Author

[Danny Bravo](https://github.com/danilobrando) — built end-to-end while productizing a personal Obsidian / second-brain stack. Issues and pull requests welcome.

## License

This project's own code is **MIT**. See [LICENSE](LICENSE).

**But read this before you build on it.** The connector cannot run without
`libsignal` (`@whiskeysockets/libsignal-node`), which is **GPL-3.0** and is a
required runtime dependency of Baileys — it is the Signal Protocol
implementation, so there is no version of this that works without it. Baileys is
itself published as MIT while depending on it; the tension is inherited, not
introduced here.

Running it yourself carries no obligation — copyleft attaches to distribution,
not use. **Shipping a product built on this is a different question**: the
combined work you would distribute contains GPL-3.0 code. If that matters to
you, read [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) and take advice
before you ship. An MIT badge on this repository describes its own source, not
the licence of everything you get when you install it.

## Acknowledgements

- [@whiskeysockets/baileys](https://github.com/WhiskeySockets/Baileys) — WhatsApp Web protocol client.
- [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/sdk) — MCP server toolkit.
- [pino](https://github.com/pinojs/pino) — structured logging.
- [qrcode-terminal](https://github.com/gtanner/qrcode-terminal) — QR rendering for pairing.

Baileys is third-party software that interacts with WhatsApp via the same protocol WhatsApp Web uses. WhatsApp has not endorsed this and may change behavior at any time. Use at your own risk and in accordance with WhatsApp's Terms of Service.

### Sending documents

Use the `whatsapp_send_document` conversation tool for any readable regular file. Before calling it, System 3 must show the filename, size, destination chat, and caption and get confirmation. An optional `expected_sha256` checks that the bytes still match that approval. By default there is no folder, size, or filename-pattern restriction; configure any of these daemon options to enable one:

- `WA_DOCUMENT_ALLOWED_DIRS`: colon-separated allowed roots, checked using real paths and path-boundary containment (including symlinks).
- `WA_DOCUMENT_MAX_BYTES`: positive byte limit, checked before and during reading.
- `WA_DOCUMENT_BLOCKLIST`: colon-separated regular-expression patterns matched against the filename.

The connector always protects its own `baileys_auth/`, `.run/`, credential stores, and session backups. The legacy `scripts/send-document.mjs` only directs users to the conversation tool. MCP resolves `to` to one chat before IPC; ambiguous results return redacted `{name, kind, index}` candidates without sending. IPC success includes `msgId`, `bytes`, `sha256`, a sanitized `displayName`, and `kind`. Errors use the causes `not_connected`, `not_found`, `ambiguous`, `sha_mismatch`, `too_large`, `outside_allowed`, `blocked_name`, `read_error`, `send_failed`, or `drift`.
