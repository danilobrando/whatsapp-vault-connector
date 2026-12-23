# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) · Versioning: [SemVer](https://semver.org/)

English is canonical. A fuller Spanish account, written as the work happened,
is kept alongside in [CHANGELOG.es.md](CHANGELOG.es.md).

## [3.1.0] — 2026-11-29

### Added
- One release line for macOS and Windows, deterministic Mac and read-only Windows ZIPs, and a shared Baileys 6.7/6.17 export resolver.
- Optional MCP installation and source-aware in-place updates that preserve authentication state.
- Transactional upgrades with rollback, a Baileys downgrade guard that lets the supported 6.17.x → 6.7.22+ migration through after a session backup, compatibility with older clone updaters, and a separate MCP package.

### Fixed
- macOS now bootstraps this install's verified daemon and watchdog jobs after they are unloaded; `wa-fix.py pause [--hours N]` and `resume` provide an intentional stop that ends by itself, the daemon brings back an unloaded watchdog, and a live update lock prevents session-start repair from interrupting an update. The watchdog retries above its restart breaker every 30 minutes, restarts a long disconnect only when the heartbeat is fresh and WhatsApp web is reachable, and holds a logged-out daemon dormant until credentials change so launchd does not create a relaunch loop. Health now counts unique undecryptable messages, tracks recovered messages and process crashes, and bounds runtime logs. Repair and install share the lock; failed starts are reported, disconnected recovery waits for five continuous minutes of web reachability, and doctor directs logged-out sessions to repair (3.1.5).
- The session-start repair could shut down a healthy connector. `wa-fix.py fix --quiet` runs at every Claude session start; with many sessions opening at once, a single missed probe on a busy Mac ran `kickstart -k`, and the following runs killed the replacement while it was still loading. Repairs now run one at a time and reuse a clean result for a minute; a daemon with a fresh heartbeat or started less than three minutes ago is never restarted, a silent socket needs three minutes of failures, and a stopped daemon is started without `-k` (3.1.5).
- After updating from a ZIP, a later plain `update.sh` (or "update the WhatsApp connector") silently reinstalled the older ZIP it was first installed from. The newest ZIP is now the registered source; a git clone keeps following `main` (3.1.6).
- `wa-fix.py repair` no longer costs you a working session. It checks that WhatsApp is reachable before erasing anything; if no QR appears, nobody scans it, or you interrupt it, the previous session is put back, the pairing process is stopped and the daemon starts again. A pairing left alone stops after 15 minutes (3.1.5).
- A lock left by a power cut no longer blocks the daemon when another program reuses its PID, a damaged logged-out marker no longer keeps a re-paired connector asleep, and a heartbeat that is old only because the Mac slept gets time to resume before any restart (3.1.5).
- An undecryptable message killed the daemon and was lost when the linked phone identifies by LID (for example after re-linking): Baileys 6.7.24 first asks our own number for a copy, WhatsApp answers `bad-request`, the retry receipt was never sent and the unhandled rejection ended the process, which received the same message again on restart. With no session under our own number, the daemon now asks the sender directly; and a failed request inside Baileys is logged without ending the process. Unopened sockets are ended after 120 seconds so they reconnect (3.1.5).
- The first message to a phone number the line has never written to failed with a generic `500`: Baileys 6.7.24 addresses it by phone number, and WhatsApp rejects the device lookup for a number without a LID. Before sending to an individual phone JID, the daemon now asks `onWhatsApp`: a number with no account gets `not_on_whatsapp` and nothing is sent; a number with a LID is sent to that LID (the vault keeps the phone chat). If the lookup itself fails, the send goes to the phone number as before. Failed sends now record the server's code (`serverCode`) and a sanitized reason (`errMsg`, digits masked) in the audit (3.1.4).
- After Baileys 6.7.24 processes a decryptable message and sends its receipt, the daemon ACKs the original message stanza once. `WA_GENERAL_ACK=0` disables this behavior; retry NACKs remain unchanged.
- On Baileys 6.7.24, the macOS daemon now acknowledges the original stanza when a message from a linked device decrypts in a LID chat and its sender receipt lacks a recipient. Set `WA_LID_SENDER_ACK=0` to disable this workaround.
- The daemon (on Baileys 6.7.24; not `sync.mjs` or Windows) now acknowledges the original message after a failed decryption retry receipt, including at the retry limit; `WA_UNDECRYPTABLE_ACK=0` disables the workaround.
- WhatsApp rejected every connection with code 405 from 2026-11-30 19:14 because the web version Baileys publishes had fallen behind. The daemon, `sync.mjs` and the Windows adapter now announce `WA_WEB_VERSION` if set, otherwise the revision web.whatsapp.com serves (5 s limit, `WA_WEB_VERSION_TIMEOUT_MS`), otherwise Baileys' version, and the daemon and sync log which one they used and why.
- Two installs on one Mac (for example a personal and a support account) no longer act on each other's daemon. `wa-fix` (doctor, fix, repair, the session-start hook) and the watchdog accept a PID only if `node` runs `daemon.mjs` from that install's own directory, compared by directory identity (non-ASCII and differently cased paths work, without a locale). They find their launchd job from the plist that points at that directory, not from `WHATSAPP_DAEMON_LABEL` or its default; with no such plist they refuse to kickstart, unload or load anything. If the working directory cannot be read, the doctor warns and nothing restarts. A lock naming a reused PID is treated as stale. `install.sh` and `update.sh` refuse, before changing anything, when a label's plist belongs to another install's folder (for example a second install run without `WHATSAPP_DAEMON_LABEL` / `WHATSAPP_WATCHDOG_LABEL`). They also leave alone the MCP launcher (`~/.claude/whatsapp-mcp.sh`), the recovery skill and the `whatsapp` MCP entry when those belong to another install's folder, or when a hand-edited file no longer shows which install it belongs to (an install's own edited file is regenerated with a `.bak` copy). Rollback and recovery check the current owner before restoring or removing them. An install always renews the files that name its own folder; if either file belongs elsewhere, the missing one is not created, an update whose launcher cannot be renewed keeps MCP on and ends with a plain line that never asks to delete a launcher another install uses (it names that install instead), and an existing `whatsapp` entry that runs something else is kept. A second install keeps its daemon, watchdog and vault, but gets no MCP tools or standalone skill of its own until per-instance names exist.

### Changed
- Pin Baileys to 6.7.24 across both packages. A rehearsal with a real account (30-Nov) moved 6.17.16 credentials to 6.7.24 without a new QR, and `--rollback` returned to 6.17.16 connected.
- Move the MCP SDK to its own opt-in lockfile at 1.32.2; default installs retain platform optional dependencies such as sharp.

## [3.1.3] — In progress

### Added
- The daemon keeps unread inbound message keys in memory by chat and marks them read just before replying; contacts may see “typing” while a send is prepared. Disable these behaviors with `wa-fix.py config --read-before-reply off` and `--human-send off`.
- Incoming approved-chat documents, photos, and voice notes can be privately saved by the connected daemon and read through MCP, with storage disabled until explicitly enabled.
- Documents can be sent through the connected daemon session. Folder, byte-size, and filename-pattern limits are optional daemon settings; own authentication files remain protected.

### Fixed
- Amend S3-1054: inbound decrypt failures degrade reception without blocking sends; a majority signal of at least 10 `Invalid PreKey ID` failures in the last hour forces a Baileys pre-key upload no more than once every six hours, persisted across restarts.
- Send failures no longer expose Baileys exception text over IPC or MCP; callers receive fixed public copy and a bounded error class.
- Long inbound silence remains visible in daemon health but no longer blocks sends; after 18 hours it is a `QUIET` notice even before the first inbound. `wa-fix.py` reports silence and low contact diversity as `WARN`, with `escalate: none` when either is the only signal. `DRIFT_DETECTED` requires 30 steady-state decryption failures in an hour. The daemon reevaluates on real inbound messages, history sync, each health heartbeat, and immediately before a send guard so expired evidence clears without a reconnect. Failed sends write a `send.failed` audit containing only the error class / Boom code and do not affect state. A decrypt-based rejection gives IPC a structured `cause` and the agreed public Spanish text; MCP passes that text through without its internal error prefix. Its `QUIET` status, including a connection with no inbound yet, is not degraded by silence alone. Recovery skills treat silence as a notice; positive failure evidence is required before escalating.
- The watchdog logs silence and low contact diversity as `QUIET` notices without alerting or recommending repair; only decryption failures, excessive restarts, and forced channel tests alert.
- `sync.mjs` uses `umask 077` and prepares `baileys_auth/` as `0700` before loading Baileys, so credentials and key files are born `0600`; it keeps the final pass as defense in depth. `install.sh`, `update.sh` and `wa-fix.py` normalize and remeasure existing secrets without following symbolic links, and a permissions failure prevents a success verdict.

## [3.0.1] — 2026-10-13

### Fixed — Windows only
- Corrected a comment that caused the System 3 verifier to reject the artifact; no behavior changes.

## [3.0.0] — 2026-10-06

The Windows port. The connector now also runs on Windows 10/11 **without
administrator rights** — but as a **read-only** artifact: it links, reads and
writes conversations to a tray in WhatsApp's own Spanish export format. It
cannot send. The macOS connector is unchanged in behaviour.

### Added — Windows only
- **Portable-Node install.** Runs on the official `win-x64` Node zip, pinned by
  version and SHA-256 in [`windows/NODE-VERSION`](windows/NODE-VERSION). No
  administrator, no Windows service, no scheduled task, no machine registry
  key; program files stay under `%LOCALAPPDATA%\System3\whatsapp\<version>\`,
  while connector state lives below its `state\` child.
- **Control contract** (`node cli.mjs <command>`): `version`, `link --qr`,
  `link --code <phone>`, `chats --json`, `allow --set <file>`, `status --json`,
  `run`, `stop`, `sync-once`, `logout`, `uninstall --yes`. Exit codes are part
  of the contract: `0` ok · `2` usage · `3` not linked · `4` no network ·
  `5` invalid session · `10` internal.
- **Read-only artifact** `whatsapp-connector-win-readonly-v3.0.0.zip`, built by
  `scripts/build-win-readonly.mjs`. It carries only the installed production
  dependency closure imported by `win/` and `atomic-auth-state.mjs`: the MCP
  SDK, Express and `proxy-addr` are not shipped. A minimal package manifest,
  lockfile and closure manifest make the tree auditable; `sharp` remains
  excluded as an unused native peer. The `.sha256` and sorted entries with
  fixed timestamps make two builds hash identically.
- **`scripts/check-readonly.mjs`** asserts the artifact has no send surface — no
  `send`, `send-*` or `send_*` entrypoint outside dependencies, no IPC `send`, no
  `whatsapp_send`, no adapter hook, and no reachable `sendMessage(`. It verifies
  a SHA-256 manifest for every production dependency, so legitimate Baileys and
  `ws` `sender*.js` files remain covered.
- **Tray format**: `contrato.json` fixes `dd/mm/aa` and 24-hour time; each
  allow-listed chat gets a 16-hex SHA-256 JID folder with `chat.json` and a new
  `lote-<AAAAMMDDTHHMMSSZ>-<n>` on every sync. Each lote contains the Spanish
  export `chat.txt`, `lote.json`, and its own document attachments; other media
  is `<adjunto omitido>`. Lotes are built below `.tmp\` and renamed atomically.
- **Privacy gates**: `chats --json` is a complete metadata-only inventory, and
  `sync-once` passes the allow-list into the adapter before mapping or downloading
  any message. Pairing material is purged on every link outcome.
- **Scheduling is not in the connector.** It offers `run` (foreground) and
  `stop`; the product's launcher owns the schedule.

### Security
- Attachment path checks reject existing symlinks; a same-user process can race directory replacement because Node lacks component-wise `openat`/`O_NOFOLLOW`.
- **Baileys `6.17.16` → `6.7.24`.** v2.12.0 pinned `6.17.16` believing it
  carried the fix for GHSA-qvv5-jq5g-4cgg. It does not: npm still marks
  `6.17.16` as affected and the package itself is deprecated with that advisory.
  The fix lives on the `6.7.x` line (`>= 6.7.22`) and in `7.0.0-rc12`. Pinned to
  exactly `6.7.24` — an exact pin, because a caret range would resolve back up
  to the affected `6.17.16`. `npm audit` is clean.

### Unchanged — macOS
- The daemon, watchdog, `wa-fix.py`, the MCP server and the installer are
  untouched. Sending from the personal macOS install still works exactly as
  before; the read-only restriction applies to the Windows artifact only.

## [2.12.1] — 2026-09-07

### Fixed
- **The alert dedup key carried its own counter, so the cooldown never applied.**
  Keys looked like `descifrado-79/h`, `-81/h`, `-82/h`: every tick of the counter
  read as a new situation, bypassed the 6-hour cooldown, and sent **27 emails in
  one evening for a single ongoing condition**. The key is a deduplication
  fingerprint, not a message — magnitudes belong in the body and now stay there.
  The same bug affected the inbound-silence, contact-count and restart-count keys.

## [2.12.0] — 2026-09-07

Two live risks a comparison against other WhatsApp connectors surfaced, plus the
fallout from fixing them.

### Fixed — silent data loss
- **Conversation files lost the jid domain.** Only groups got `jid:` in
  frontmatter; everyone else got `phone: "+<digits>"`, and the index rebuilt that
  as `<digits>@s.whatsapp.net`. WhatsApp identifies newer contacts with LIDs
  (~14-16 digits, `@lid`), so those resolved to an address that does not exist —
  and the daemon logged "Outbound message sent + persisted" with no error while
  the message went nowhere. Groups stored with `phone:` had the same problem.

  Measured on a real vault: **822 of 1,659 files were repairable, and 436 of them
  had been resolving to a wrong address.** `scripts/migrate-jids.py` repairs them
  from the jids WhatsApp itself recorded in `baileys_store.json` — ground truth,
  not digit heuristics — and defaults to a dry run.
- The daemon now writes the authoritative `jid:` for every conversation.

### Fixed — 15 known vulnerabilities
- `npm audit` reported **2 critical and 8 high** severity issues, and
  `update.sh` was passing `--no-audit`, hiding all of them on every update. The
  flag is gone.
- **Baileys 6.7.21 → 6.17.16.** The pinned version carried a *critical* advisory:
  message upsert / hist-sync spoofing and app-state corruption via a crafted
  protocolMessage. `protobufjs` was on 7.5.5, which carries an arbitrary
  code execution advisory. With overrides for protobufjs, ws, axios, sharp,
  form-data, ip-address and fast-uri, the tree goes from 15 findings to 4 — none
  critical, and all four fixable only by a 7.0.0 release candidate whose
  remaining issues are in audio parsers this connector does not exercise.
- `async-mutex` is now an explicit dependency; it was a transitive one that
  6.17.x no longer pulls.
- The Baileys imports are version-agnostic: the socket factory moved from default
  to named export, and `proto` moved under `WAProto`. The first upgrade attempt
  died on `makeWASocket is not a function`.

### Fixed — a false positive of our own making
- Decrypt failures within 3 minutes of a process start are recorded but no longer
  vote on the drift verdict. Six controlled restarts during this upgrade produced
  58 failures/hour and put the daemon into `DRIFT_DETECTED`, refusing sends, while
  reception was demonstrably fine (48 messages in the following 10 minutes).
  `WA_DECRYPT_GRACE_MS` tunes the window.

## [2.11.0] — 2026-09-07

### Changed
- **The MIT badge is no longer unqualified.** This connector cannot run without
  `libsignal` (`@whiskeysockets/libsignal-node`), which is **GPL-3.0** and is a
  required runtime dependency of Baileys — it is the Signal Protocol
  implementation. Baileys is itself published as MIT while depending on it; the
  tension is inherited, not introduced here. An unqualified MIT badge told
  adopters something false about what they get when they install this.

  This project's own code stays MIT, which is accurate. The README, `LICENSE`
  and a new **`THIRD-PARTY-LICENSES.md`** now say plainly that running it
  carries no obligation, and that shipping a product built on it is a different
  question because the combined work contains GPL-3.0 code.

### Added
- **`scripts/gen-licenses.py`** generates the inventory from the installed tree.
  A hand-written license list goes stale on the first dependency bump, and a
  stale one is worse than none — it tells an adopter something false about their
  obligations. `--check` fails when a copyleft or undeclared dependency appears
  that the document does not disclose.

### Fixed
- `gen-docs.py --check` now catches hand-written check counts anywhere in the
  README, not just the generated table. A stray "17 checks" line survived three
  releases beside a generated "18 checks" one — exactly the drift that script
  exists to prevent.

## [2.10.1] — 2026-09-07

### Added
- **Audit retention.** `audit.jsonl` grew one line per send with no policy — an
  unbounded file of send metadata that nobody would ever prune, which is a
  privacy problem before it is a disk one. It now rotates at 5 MB into dated
  archives and prunes them after 90 days (`WA_AUDIT_MAX_BYTES`,
  `WA_AUDIT_RETENTION_DAYS`).

  Rotation is by size, retention by age: forensic value here is time-based, not
  volume-based. Archives are dated rather than a single `.1` destroyed each
  cycle — that mistake already cost this project its forensic window once, in
  the daemon log. **Pruning is recorded in the live trail**, because an audit
  log that silently loses entries is indistinguishable from a tampered one.
- `WA_AUDIT_ROTATE_MS` makes the interval configurable, so the policy can be
  exercised in a test instead of taken on faith for an hour at a time.

## [2.10.0] — 2026-09-07

The three security gaps `SECURITY.md` had been declaring. Two are closed; the
third cannot be closed and is now stated as a permanent limit with detection
built around it instead.

### Added
- **Atomic Signal auth store.** Baileys writes key files with a plain
  `writeFile`, so a kill landing mid-write leaves a corrupt credential whose
  only recovery is a full QR re-pair — and killing a wedged daemon is exactly
  what the watchdog does. `atomic-auth-state.mjs` writes to a temp file and
  renames, and sweeps temps left by a previous hard kill. It owns only the I/O:
  credential shape, serialisation and protobuf decoding remain Baileys' own, and
  if it fails to load the daemon falls back to the stock writer rather than
  refusing to start. Verified byte-identical reads against a live auth store.
- **`audit.jsonl`** (mode `0600`): every outbound attempt — accepted, rejected or
  blocked — recorded with the caller's self-reported label, the target, a byte
  count and an 8-char digest. **The message body is never written**, so the trail
  cannot become a second copy of your conversations.
- **`send-provenance` check** (18 checks now). Reports sends from callers you did
  not expect; configure with `WA_EXPECTED_SEND_CLIENTS`.

### Changed
- `SECURITY.md` now says the IPC socket **cannot** authenticate its peer, rather
  than implying a fix is pending. Node exposes no way to read a Unix socket's
  peer uid without a native addon, and any token would be readable by the very
  processes it would need to exclude — so no token is shipped. The `0700` run
  directory is the boundary; attribution and detection are what stand in for a
  gate that is not available.

## [2.9.1] — 2026-09-07

### Changed
- **`install.sh` and `update.sh` detect the Claude Code plugin** and no longer
  write a second skill into `~/.claude/skills/`. Two overlapping sets of
  instructions for the same connector do not conflict outright, but the agent
  has to pick one and one of them goes stale the moment the plugin updates. The
  plugin's copy is the maintained one, so it wins. A skill left from a
  pre-plugin install is retired to `SKILL.md.superseded-by-plugin`.
  `WA_FORCE_SKILL=1` overrides. Detection reads Claude Code's plugin registry
  and falls back to the plugin cache if that format changes.
- Only the skill is conditional: `update.sh` still regenerates the launchd
  plists and the MCP launcher either way, since those carry this install's own
  paths and settings and the plugin does not provide them.

## [2.9.0] — 2026-09-07

Packaged as a Claude Code plugin, and the last of the productization findings.

### Added
- **Installable as a Claude Code plugin.** The repository is its own plugin
  marketplace, so any Claude Code user can add it and let their agent drive the
  rest of the setup.
- `WA_LANG` is not needed: the skill now carries bilingual trigger phrases
  (English and Spanish) with English as the working language.

### Changed
- **English is the project language.** The skill, alert emails and this
  changelog are in English; the original Spanish changelog is preserved as
  `CHANGELOG.es.md`.
- `sync.mjs` reads `WA_INBOX_PATH`, the variable the README documents and the
  daemon already used. It previously read `WA_OUTPUT` and treated it as
  vault-relative, so anyone setting `WA_INBOX_PATH` got their pairing export
  written somewhere other than where live messages landed. `WA_OUTPUT` remains
  as a legacy alias.
- `wa-fix.py repair` passes the daemon's own configuration to the pairing
  export, so the two cannot disagree about where conversations go.
- The skill no longer hardcodes the clone location; the installer substitutes
  the real path.

## [2.8.1] — 2026-09-05

### Fixed
- **`DRIFT_DETECTED` blocked sending because of a flaky network.** The rule was
  "many reconnects AND zero successful sends", and that invariant is false: zero
  successful sends almost always means nobody tried to send, not that sending is
  broken. Observed on 2026-09-05 — five reconnects from transient timeouts
  (codes 408/405), nobody sending, and the daemon began refusing outbound while
  reception was demonstrably fine (447 inbound from 29 contacts that day).

  Drift now requires positive evidence that messages are not getting through:
  `decryptFail1h >= 30`, or 18h+ of inbound silence once a full 24h window has
  actually been observed.
- **New `UNSTABLE` state** for reconnect churn with no evidence of failure.
  Surfaced as a warning, never blocking sends — punishing the user for a flaky
  network fixes nothing.

## [2.8.0] — 2026-09-05

Findings from a productization review before publishing. Three were blocking,
and all three only bite someone who is not the author.

### Fixed
- **`python` → `python3` everywhere.** The proactive auto-recovery hook and the
  skill invoked `python`, which has not existed on a stock macOS since 12.3. The
  headline self-healing feature was dead on arrival for anyone with a clean Mac.
- **The installer now writes a `.gitignore` inside the vault.** It placed
  `baileys_auth/` — the credential that authenticates the machine *as* your
  WhatsApp — plus the message store, logs and ~80 MB of `node_modules` inside
  the user's notes directory with no ignore file there. A `git add -A` in a
  versioned vault published the keys.
- **The daemon can no longer overwrite an existing conversation.**
  `resolveFilePath` wrote frontmatter unconditionally when a jid was missing
  from the index. Combined with the next item, a new user on default settings
  lost their group history on the first incoming group message.
- **`sync.mjs` writes `jid:` for groups**, not `phone:`. The daemon's index maps
  `phone:` to `<digits>@s.whatsapp.net`, which can never match a real `@g.us`,
  so exported groups were invisible to it.
- **`send.mjs` and `send-document.mjs` refuse to run beside the daemon.** They
  opened a second Baileys session against the same `baileys_auth/`; two
  processes writing one Signal store is a direct route to the drift this
  project exists to detect.
- **The MCP launcher carries configuration.** Claude Code spawns it with a bare
  environment, so without `WA_INBOX_SUFFIX` the server resolved contact names
  incorrectly.
- One version number across the release; `wa-fix.py` announced itself as v0.1.0
  while the package was at 2.x.
- Alerts no longer quote the author's vault statistics as if they were the
  reader's.

## [2.7.0] — 2026-09-05

### Fixed
- **No hardcoded alert recipient.** `wa-watchdog.sh` shipped the author's
  personal email as the default: anyone installing this mailed their outage
  alerts to the author's inbox, and the channel read as configured when it was
  not.
- **The alert channel no longer depends on the author's vault.** It previously
  invoked a mail script that exists only on the author's machine, so on a fresh
  install the headline feature of v2.5.0 silently did nothing. Now pluggable:
  `WA_ALERT_COMMAND`, or `ALERT_EMAIL` with a mail sender / `mail` / `sendmail`.
- **Alert settings travel in the watchdog plist.** launchd does not inherit the
  shell environment, so exporting them from a shell profile did nothing.

### Added
- **`alert-channel` check.** Detection that delivers nowhere reproduces the very
  failure this project exists to prevent, so a missing channel is a finding.
- **`wa-watchdog.sh --test-alert`** to prove the escalation path works before
  you need it. It reads the plist, not the shell, so the drill exercises the
  same path the scheduled job will use.
- README leading with the risks, `SECURITY.md` declaring known gaps rather than
  hiding them, `CONTRIBUTING.md`, and issue templates.

## [2.6.0] — 2026-09-05

Twenty-four findings from a five-expert hardening review.

### Security
- `process.umask(0o077)` in the daemon. Baileys rewrites Signal key files every
  few minutes with no mode, so a reactive `chmod` could never win that race — a
  chmod of 145 key files was undone within minutes.
- The IPC socket moved out of `/tmp` (mode 1777, reachable by every process on
  the machine) into a `0700` run directory. It accepts `send` unauthenticated.
- Pairing artifacts moved out of `/tmp` and the QR — a live credential — is
  deleted after use.
- Permission checking covers the whole secret inventory, not just
  `baileys_auth/`: it found **11,541** loose files across the message stores,
  state and historical backups.
- `secret-perms` is `FAIL`, not a warning. As a warning it could never trip an
  alert, because `doctor` exited 0 on warnings.
- `repair` hardens and prunes: backups are created `0700`, excluded from Time
  Machine, and only the two most recent are kept.

### Fixed
- **The reconnect chain could die permanently.** After two consecutive failures
  the inner catch swallowed the error without rescheduling, leaving a live
  process with a fresh heartbeat that every check called healthy.
- `connect()` re-entered without tearing down the previous socket, inflating the
  reconnect counter `DRIFT_DETECTED` is derived from.
- **Log rotation renamed a file with an open descriptor**, so the daemon kept
  writing to the renamed inode and the canonical path never existed — the root
  cause of `session-keys` reporting "clean slate" forever, by absence of input.
- `sync.mjs`, the documented recovery step, no longer overwrites vault history.
- Atomic vault writes; the contact store (~316 MB) is parsed once, not on every
  reconnect.

### Added
- `doctor --json` with `verdict` and `escalate`, and discrete exit codes, so the
  skill reads a field instead of regexing column-aligned prose.
- `daemon-state` and `key-inventory` checks.
- `session-keys` reads an in-process rate. A log grep counted 44 where the real
  number of undecryptable messages was 8 — it was counting stack-trace lines.

## [2.5.0] — 2026-09-05

**The reason this health layer exists.**

From 8 August to 5 September 2026 this connector received nothing for 28 days
and nothing noticed. The daemon reported `connected: true` the whole time, sent
outbound messages every day, and `doctor` — run by hand on day 25 — printed
`12 passed, 0 failed`.

Every check measured whether the process was breathing. None asked whether
messages were arriving. The one freshness field it published was written by both
the send path and the receive path, so the vault's own scheduled reminders kept
it looking fresh through total deafness: the alert channel was feeding the
blindness.

### Added
- **Inbound/outbound signal separation.** `lastInboundRealAt` moves only for a
  third-party message; own echoes and self-sends go elsewhere. Plus
  `inboundReal24h`, `inboundRealJids24h`, `decryptFail1h/24h`,
  `signalWindowComplete`.
- **Signal decrypt-failure capture** via `messageStubType === 2` — the earliest
  drift signal available. In the August incident it would have fired within the
  first hour. The old code discarded it at `if (!text) continue`.
- **`inbound-freshness` check**, first in the list and the only one that can veto
  a healthy verdict. `WARN` at 9h, `FAIL` at 18h — thresholds derived from 219
  days of a real inbox (158,818 inbound events) where the longest legitimate
  quiet gap ever measured was 16.9h, giving zero false positives on the record.
- **`UNKNOWN` status.** Absence of evidence is never `PASS`.
- **The watchdog escalates out of band** (email plus a local notification), with
  a cooldown, an expiring mute, and a remediation budget. It never alerts over
  WhatsApp: doing so writes into the very inbox the detector reads.
- `.wa-health.jsonl`, one line per run, as the dead-man source.
- `WA_INBOX_SUFFIX` for configurable conversation filenames.

### Removed
- `lastMessageAt`. Deleted rather than reinterpreted: while it existed, someone
  would use it again.

## [2.4.1] — 2026-09-05

Republished from a clean tree. The previous history (7 commits, 2026-05-21 to
2026-05-31) carried real third-party phone numbers, a real group id and two
personal names used as examples. None of those people consented. Rewriting
history was not enough — GitHub retains unreachable objects — so the repository
was deleted and recreated.

### Security
- Real identifiers replaced with placeholders; `download_wa_photo.mjs` takes its
  jid and output path from `process.argv`.
- **`scripts/hooks/pre-commit`** blocks any commit containing a WhatsApp JID or a
  real-looking international number.

## Earlier

v2.0–v2.4 predate the rewritten history. See `CHANGELOG.es.md` for what those
releases contained.
