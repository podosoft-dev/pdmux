# Contracts (agent ↔ server ↔ browser)

The source of truth is **the code** — the zod schema in `packages/protocol/src/index.ts`.
This document explains *why* the contract has that shape and the rules for changing it. If
the schema and this document disagree, **the schema is right** (and this document gets
fixed).

---

## C0. The evolution rule — **additions only**

Agents are installed on machines that cannot be upgraded today. Renaming or removing a
field breaks those machines immediately.

- New fields are added **optional, or with a default** — never any other way.
- The **meaning** of an existing field never changes (including units and polarity).
- Unknown fields are **silently ignored** → a new agent still talks to an old server.
- If something genuinely must break, raise `PROTOCOL_VERSION` and **keep the old reader**.
- The set of top-level keys is frozen by a test (`TC-PDPROTO-007`). If that test breaks,
  the change was not an addition.

---

## C1. Authentication and connection

| | |
|---|---|
| Agent endpoint | `GET /agent/ws` (WebSocket upgrade) |
| Browser terminal | `GET /terminal/ws` (session-cookie auth; the server relays to the agent) |
| Agent credential | `x-api-key: pdmux_…` — the server stores **only a hash** and shows the plaintext once, at issue |

The agent **always dials out**. The server never opens a connection to an agent — that is
what lets a machine behind NAT or a firewall take part unchanged. On disconnect it
reconnects with jittered exponential backoff, queueing readings locally in the meantime and
resending them (bounded, dropping the oldest at the cap rather than growing forever).

**The key travels as a header** (`x-api-key`), not in a query string. A URL is written into
the access log of every proxy between here and the server, and a credential in such a log
becomes somebody else's log rotation's problem.

### C1-1. Enrollment — exchanging a one-time code for a token

`POST /api/agent/enroll` — a **public endpoint**. A machine mid-installation has no session
and no credential, because **the code is the credential**.

```
request   { code, hostname?, os?, arch?, agentVersion? }
response  { hostId, hostLabel, token, tokenId, tokenName }
```

| | |
|---|---|
| Code format | `pdmxe_` + 20 Crockford base32 symbols (dashes are decoration) = **100 bits** |
| Lifetime | **15 minutes**, **single use**, **at most one per host** (enforced by a partial unique index) |
| Rate limit | **10 per minute** per client address |
| Refusal | malformed, unknown, expired, spent, revoked — **all the same 401 `ENROLL_CODE_INVALID`** |

- **Why a code and not a token**: that one line gets pasted into chat, lands in shell
  history, and gets photographed off a screen. If a long-lived token made that journey, every
  copy would be a permanent fleet credential. A code dies in minutes.
- **Why the alphabet has no `I·L·O·U`**: this is a value read off a screen and typed into
  another machine. Removing the confusable letters means misreading `0`/`O` **cannot produce a
  different valid code** — it either normalises to the same code or to nothing. Having no
  shell metacharacters matters too (it goes through `sh -s -- --code …` unquoted).
- **Why failures are not distinguished**: distinguishing them turns the endpoint into an
  oracle that says "this code exists, it is merely expired". An operator sees the real state
  (`live`/`consumed`/`revoked`/`expired`) at `GET /hosts/:id/enrollments/current`.
- **The code goes in the body, not a header.** The web tier forwards only a **fixed header
  allowlist** to the API, so a custom header never arrives at all — the API sees a request
  with no credential whatsoever and answers 401 to a perfectly good code.
- **The `POST` does not follow redirects.** curl and HTTP clients resend the body on 307/308,
  so following one delivers the code to a different host.

⚠ **The fields the installer sends are "optional, additive only", and that rule is made by
the pipeline, not the DTO.** The API runs
`ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })` — a property
`EnrollAgentDto` does not declare is **not quietly dropped, it is a 400**. So a new installer
that starts sending a sixth field **fails completely** against an API that has not shipped
yet. The order is always **add the field to the DTO → deploy → then start sending it**.
`hostname`/`os`/`arch`/`agentVersion` are for the audit record and are **not authoritative**
— the host row's values come from `hello` once the agent attaches.

`POST /hosts` **returns a code alongside the created host** (`enrollment`). If issuing the
code fails, host creation still stands (`enrollment: null`) — an operator must not lose a
host over one code.

---

## C2. Envelopes

```
agent → server : hello | heartbeat | repos | terminal | pong
server → agent : welcome | config | terminal | ping | collect | commitDetail | detailAck
```

- `hello` carries protocol and agent versions, OS, architecture and capabilities, because the
  card has to be able to show **what is actually running** (this prevents a recurrence of an
  earlier incident where the code changed and the old loop kept running).
- `welcome` gives `hostId` and **the configuration the server owns** (`AgentConfig`).
  Collection intervals, git roots and probe targets have to be changeable without getting back
  onto the host.
- `collect` requests one immediate collection (so pressing "refresh" does not mean waiting two
  minutes).
- `commitDetail` requests **a commit patch that is not there yet, on the spot** — the server
  sends it when a lookup falls through to uncollected, and the agent answers with a
  `partial: true` snapshot (details only). The lookup does not wait for the answer (the patch
  arrives through the ordinary ingest path). To stop polling from multiplying, the same
  (host, repoPath, sha) is sent once until an answer arrives, forgotten after 30 seconds,
  capped at 50 in flight per host (= the per-frame sha cap), and nothing at all is sent to a
  disconnected host.
- `detailAck` tells the agent **which shas the server already has**. Details are immutable per
  sha, so this keeps a restarted agent from spending its pass budget reproducing patches that
  are already stored.

---

## C3. Heartbeat (`heartbeat`)

Carries resources, sessions, agent usage and service probes in one frame.

- Percentages are **integers 0–100**. The UI needs no more resolution than that.
- **Absolute bytes travel alongside** (`memUsedBytes`/`memTotalBytes`, same for disk and swap)
  — the tooltip's `12Gi/30Gi` cannot be produced from a percentage.
- A failed measurement is **`null`**. Substituting `0` makes it look like "healthy but idle".
- ⚠ **Swap has a third state the other two do not, and it is not an exception to the rule
  above.** A host with swap turned off — every container, every server built without it —
  reports `SwapTotal: 0`, and that is a **successful measurement**: nothing is swapped
  because there is nowhere to swap to. So it sends `swapPct: 0` with `swapUsedBytes: 0` and
  `swapTotalBytes: 0`, while all three `null` keeps meaning what it means everywhere else:
  nobody could look — which is also what an agent older than `0.1.16` produces, since the
  keys default to `null`. The two must stay distinguishable, or upgrading such an agent
  appears to change nothing. On the card both read `0%` and the byte hint separates them:
  `0B/0B` has nowhere to swap to, `0B/8Gi` has somewhere and has not needed it.
- With no multiplexer, the session list is an **empty array**, not an error, and with no tmux
  server running it has no tmux sessions. ⚠ **A tmux list that fails otherwise is not empty** (it
  timed out, the socket refused): the agent carries the last tmux list it read until tmux answers,
  because a tmux session missing from a heartbeat ends what was chosen for its automated input, its
  lease and what is queued for it. A replaced tmux server shows as one heartbeat without tmux sessions before the new server's. A
  heartbeat received after a dispatch result carries sessions read after that result; a list
  carried from before it has no `activity`.
- `aiPrograms` (optional, in `hello` and `heartbeat`) lists the AI CLIs installed on the host
  and their versions, and for opencode its models. `offPath: true` marks a CLI that pdmux
  installed and linked into `~/.local/bin` while the PATH of that shell does not find it; the
  key is absent otherwise. The agent looks them up on the PATH of the
  user's login shell, started interactive as a terminal starts it, because the service's own
  PATH misses per-user installs. A look runs a shell and each CLI's `--version`, so it is not
  in the first `hello` after a start; it happens at start and then hourly, and a heartbeat
  carries it **only when it is news** (a look this connection has not been given). A reader
  keeps the last one it got — absence in a heartbeat is "nothing new", not "uninstalled".
  opencode writes into its settings folders even when it is only asked for its models, so the
  agent asks it with copies of the settings files, in a folder of its own state directory that
  is readable by its account only and is deleted after the look. `models` is absent when the
  person's settings cannot be copied that way (`OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`).
  It is a field and not a frame of its own because an unknown frame type fails the
  discriminated union on an older server, while an unknown field is stripped.
- `nativeListed` (optional, in `heartbeat` only, agent 0.1.54) is `true` when the session engine
  answered for this report, so that `sessions[]` holds every native session there is, none
  included. On it the server ends the notes and claims of a native session the list does not name.
  `false` says that one of the host's engines did not answer (an update can leave several running):
  `sessions[]` may lack native sessions, and none ends, whatever the list names. Absent, from an
  older agent or from one whose only engine did not answer, it says nothing, and a list without
  native sessions then ends nothing.
- `hookState` (optional, in `heartbeat` only) says whether each coding CLI the agent supports
  hooks for (`claude`, `codex`, `opencode`) has the hooks pdmux relies on:
  `{ checkedAt, programs: [{ id, state, found?, expected?, version }] }`. `state` is `installed`,
  `partial`, `absent` or `unknown` (the settings file could not be read); it is an open string,
  and a reader takes a value it does not know as `unknown`. `found` and `expected` count hook
  events for the CLI's version and are left out where there is nothing to count (opencode has one
  plugin file). `version` is what the CLI printed, or null when no CLI answered. Only these leave
  the host: the settings files are read there and never sent. A heartbeat carries it when the
  first reading of a connection is not yet known to it, and after each reading that differs from
  the one before; a reader keeps the last one it got. From agent 0.1.51 a program also carries
  `by` (`agent`, `person` or `both`), `at`, `reason` (why the agent did not install: a short code,
  open like `state`, and a reader shows a general sentence for one it does not know) and `seenAt`,
  and the state carries `bin`, the agent's own file, for the one command a person is shown. A
  server keeps `bin` only when it is an absolute path of `[A-Za-z0-9._/+@-]` and `by` and `reason`
  only when they are lower-case words; the dashboard checks `bin` again before it prints a command.
  A refusal only goes the other way: `config.hooks.auto: false` (organization setting
  `agentHooks`) stops installing and has the agent take its own hooks out; `true` or no key turns
  nothing on. **Absent is "unknown", never "not
  installed"**: an older agent sends nothing, and an older server strips the key.
- `notices` (optional) carries notifications programs in terminals raised: OSC 9, OSC 777
  `notify`, OSC 99 and the bell (see [`NATIVE-SESSIONS.md`](NATIVE-SESSIONS.md), "Program
  notifications"). Each is `{ session, at, source, title?, body? }`: `session` is the key the
  session has in `sessions[]` (`sessionId` for a native session, `tmuxId` for tmux), `at` is
  milliseconds on the host, `source` is an **open string** (`osc9`, `osc777`, `osc99`, `bell`
  today) so a new source is data to an older server, not a rejected beat. At most 16 per
  heartbeat (`SESSION_NOTICE_CAPS`); title at most 120 and body at most 400 code points, plain
  text with control characters removed. A notice triggers an early heartbeat. The agent keeps
  it until a heartbeat carrying it was written to the socket and drops it after two minutes
  unsent, so delivery is **at least once** and a reader dedupes. A server built before the
  field strips it (checked with a real parse against the 0.20.1 contract) and keeps the rest
  of the beat, so the agent sends it to every server without a capability in `welcome`.

### Usage windows

Providers split between reporting **what is left** and reporting **what was used**. The
contract carries both (`usedPct`/`remainingPct`), the card always draws **what is left**, and
the tooltip shows the same number the provider's own UI does.

- An unsupported window **produces no row** (an empty gauge promises data that is not coming).
- A window whose `resetsAt` has passed is **discarded** — its numbers describe a window that
  already reset.
- `ts` is **when the numbers were taken**, not when the heartbeat left. A reading of three days
  ago says three days ago.
- **`resetAt` says that nothing is left to discard**: every window the source last reported has
  reset, the last of them then. It comes with `windows: []` and the `ts` of that measurement, also
  when no process runs. Without it `windows: []` says only that no budget was read.
  - It is absent while a window is open, when the numbers could not be read, when the CLI never
    ran, from an older agent, and when the source reported only a short window (half a day or
    less), because it may have left the weekly one out. It also ends 30 days after that reset: a
    source silent for that long no longer speaks for the account.
  - ⚠ **It is as old as `ts`.** Another host may have spent from the account since, so a limit of the
    same account that is still open wins ([`USAGE-COLLECTION.md`](USAGE-COLLECTION.md), "One account on
    several hosts"). `ts` is never after `resetAt`; it is `null` when the source did not say when it measured.
  - ⚠ **It is the provider's time.** An agent whose clock runs ahead sends it early, so hold it
    against the reader's own clock: a time still ahead means "not yet".
  - An older server strips the field and reads the row as one with no budget, so nothing is
    negotiated.
- Process counts use **exact process-name matching** (grepping the command line over-counted
  8 versus 4 in measurement).

#### What the host side needs (⚠ the installer does not create it)

Each provider is collected differently, and **both need preparation on the host**. This
requirement was written down nowhere, and as a result one deployment was silently dead
end-to-end — the card said only "no budget reported", with no reason in any log, diagnostic
or API response.

| Provider | Method | What the host needs |
|---|---|---|
| `claude` | **snapshot file** | a statusline wrapper writes `~/.claude/pdmux-usage.json`. The agent spawns no process (to avoid touching credentials). |
| `codex` and similar | **JSON-RPC** | the CLI binary must be executable **and able to find its own runtime on PATH**. |
| anything else | snapshot file | a wrapper writes `~/.config/pdmux/usage/<id>.json`. |

Two traps found by measurement:

1. **A snapshot filename outlives the deployment that chose it.** A previous tool's wrapper was
   writing a perfectly good snapshot every few seconds under an old name while the agent read
   `pdmux-usage.json`. So the agent **also reads known legacy names as candidates** (the current
   name always wins).
2. **Finding the binary is not enough.** These CLIs are `#!/usr/bin/env node` scripts and look
   up their runtime on PATH at execution time. `systemd --user`'s PATH has no nvm, so codex ran
   under the distribution's node 12 and died with a `SyntaxError`. The agent therefore
   **prepends the discovered binary's real directory to the child's PATH** (following symlinks).

⚠ **Processes running with zero windows is not normal.** That combination is now caught by the
`usage.unavailable` diagnostic and left in the agent's log along with the paths it tried.
Previously it counted as "reporting" merely because a row had been drawn, and passed silently.

---

## C4. Repository snapshots (`repos`)

- **Rows and details are separated.** A commit row carries no body and no patch key at all
  ([`ARCHITECTURE.md`](ARCHITECTURE.md) §4).
- Details are **immutable per sha**, so once stored they are never rebuilt. A commit whose
  patch is **empty** — a merge seen through `--first-parent`, for instance — is stored too, as
  `empty: true`; not storing it means recomputing it every pass and eating the whole budget.
- The caps (`DIFF_CAPS`) are applied **by the agent**: 200 KB per commit · 800 lines per file ·
  **500 characters per line**. Limiting only the line count lets one enormous line from a lock
  file through and produces a multi-megabyte payload (measured).
- Coverage is **the whole visible window**; filling is **a per-pass budget**. What remains is
  reported as `pending` so the UI can say "still collecting (N left)".
- One repository's failure ends as that repository's `error` — no effect on the others or on
  other hosts.
- The server announces shas it has already stored via `detailAck`. Details are immutable, so
  without it **a restarted agent spends every pass's budget rebuilding patches that already
  exist**.
- A click is answered with a `partial: true` snapshot carrying **details only** (it does not
  rebuild the whole graph).
- `gone` (a vanished upstream) and `submodules` (moved submodule pointers) let the UI describe
  the state where a tree looks clean but committing drags something along.

---

## C5. Terminal frames

```
open(termId, target{kind,session,cols,rows}) → ready(pid) | error
input(termId, data) / resize(termId, cols, rows) / close(termId)
mouse(termId, button, x, y)                     only after ready(mouse: true)
                                   ← output(termId, data) … exit(code)
```

- **Every `open` has a `termId` of its own**, never that of a terminal before it on the same
  connection. A closed terminal still sends its last output and its `exit`, and a late `ready`;
  under a reused id those would be applied to the next terminal. The server does the same towards
  the agent (`<connection>:<termId>:<number>`), so a client that reuses ids is covered there too.
- The default target is a **persistent session**, because work has to survive a dropped
  connection; the non-persistent (`shell`) case is warned about in the UI.
- Session names allow `A-Za-z0-9_-` only, **1–32 characters**. This value becomes a command
  argument on the host.
- When output outruns consumption (a build log, `yes`), the agent **drops the oldest bytes at
  the buffer cap (`terminalBufferBytes`) and reports how many via `output.dropped`** — it does
  not silently corrupt the stream.
- The server is both relay and **authorisation point**: it checks that the session's user may
  see that host, and records opening a terminal in the audit log.

Native sessions negotiate `hello.terminal.{nativeSessions,screenProtocol}` and
`welcome.terminalScreenProtocol` (legacy default: disabled/0). A native target carries
`backend: "native"`, an initial `intent: "create" | "attach" | "ensure"`, and after
`ready` its stable `sessionId` UUID. `ensure` is reserved for idempotent local bootstrap.
An absent backend preserves the tmux adapter. Names alone never switch engines.

An agent answers a native `open` with the error `NATIVE_SESSIONS_UNSUPPORTED` until it has read the `welcome`,
the same words as one that has no native sessions. The server therefore opens no terminal of any kind on a
connection before its `welcome`, and no native one before the `hello`; a pane waits for both. A client that
holds a `sessionId` of that host asks again a few times before it takes the answer for the last word.

Native viewers receive `screen` frames containing rendered ANSI rows, sequence,
viewport dimensions, canonical dimensions, offsets and cursor-follow state. They send
`viewport` frames to pan, follow or move through history. Host-scoped `session-control`
requests retrieve history or explicitly terminate a UUID and receive `session-result`.
Its `error` is `SESSION_NOT_FOUND` when every engine of the host said so (ending such a session
is then done, with no error), and `SESSION_CONNECTION_LOST` when an engine that may run the
session gave no answer: it was not ended, renamed or read, and asking again is right. An `open`
of a session answers the same two.

`untyped: true` on a `terminate` ends the session **only while nobody has typed in it**. The engine
looks and ends under one lock, so nothing typed after the server's last report is lost with the
session. The `error` is then `SESSION_TYPED`, and the session goes on. Typing is what moves
`humanInputAt`: a person's keys and pastes through a viewer, and the keys an MCP client sends through a
terminal. A `dispatch` is none, nor are wheel, mouse and focus reports or a terminal's own answers.

- ⚠ **The server sends it only to an agent with `hello.terminal.endUntyped`.** An older agent ignores
  the field and would end the session, so there the server goes by its last report alone, as before.
- An engine can be older than its agent. The agent asks it with a request of another name, which such
  an engine refuses, and answers `SESSION_ENGINE_UPDATE_REQUIRED` with nothing ended.
- An end a person asks for never carries it: it ends the session, whatever was typed.
`clipboard(termId, text)` is text a program copied with OSC 52: 1 to 262,144 characters, sent
once and only to the viewer a person has just used (see [Native sessions](NATIVE-SESSIONS.md)).
The server does not pass it to a view-only pane, and nothing on the way may log or store it.
A reader that does not know the frame drops it and keeps the connection, so it is sent for a
plain shell pane (`kind: "shell"`) as well, whatever the peer negotiated. The other additive
variants are sent only to peers that negotiated screen protocol 1.
Reattachment uses the UUID and attach intent; a lost session is an error, not creation —
except a session recorded in an earlier boot, which the helper reopens under the same UUID.
A tmux target carries `tmuxId` together with its `session` name, so the agent can tell a
reused id after a restart from the saved session. A session reopened after a restart
answers `ready.restored: { reason: "reboot" }` (optional; older agents never send it and
older servers strip it). `hello.bootId` (optional) is the host's boot identity.
See [Native sessions](NATIVE-SESSIONS.md) for lifecycle, limits and the local CLI.

`mouse(termId, button, x, y)` is one mouse report in the older encoding (`ESC [ M` and three
bytes), for a program that asked for the mouse without SGR (mode 1006). `button` is 0 to 223,
`x` and `y` are 1 to 223, counted in the viewer's terminal; the program reads each as one byte,
32 above the value. From column 96 on such a byte is no text, so `input` cannot carry the report.

- **Only for a pane whose `ready` said `mouse: true`.** The agent says so for a plain shell, and
  for a native session whose engine takes the report: an engine outlives agent updates, so it may
  be older than the agent that speaks for it. A pane of tmux never says it, because tmux asks its
  viewer for SGR and writes the older encoding for its programs itself.
- It passes every check the same report passes as `input`: a view-only pane sends none, and a
  program that does not ask for the mouse gets none. It is never typing, it does not take the
  size, and a button somebody presses counts as use of the pane.
- A sender that was not told drops a report that is no text, and the connection stays. An older
  agent drops the frame itself, an older server answers it with an `error` that names no pane,
  and an older browser or app does not know the flag.

---

## C6. Service probes

A host's registered services (label, port, probe method, URL template) are **server data**. The
agent probes the list of ids the server gave it and returns `up|down|unknown`.

Collection intervals, probe timeouts, status caps, body lengths and terminal buffers are
**server settings** (range-bounded, so a bad value cannot abuse a host). Nothing is hard-coded
in the agent.

- The card's shortcut list comes from this data — the dashboard keeps no separate list (in an
  earlier tool the constants in a tunnel script were the source of truth, so it could not be
  changed from the UI).
- `unknown` means "not probed" and is different from `down`. It is fine to open, but no
  response is promised.

---

## C6-1. Remote update frames

```
server → agent : update(commandId, version, artifactPath, sha256, bytes, os, arch, force, probationSec)
agent → server : updateStatus(commandId, phase, progressPct, currentVersion, targetVersion,
                              code, message, shellPanes, sessionPanes)
```

**`hello.update` — can this host be updated at all?**

```ts
{ canRestart: boolean, restartMode: 'systemd' | 'launchd' | 'none' }
```

A remote update ends with the agent replacing its own binary and **exiting**, so something has
to bring it back. Under systemd (`Restart=always`) or launchd (`KeepAlive`) that is free and
needs no privileges. With no supervisor (run straight from a terminal, or a `--no-service`
install) exiting is **a hole it cannot come back out of**, so the server must not offer the
button in the first place.

A Windows agent under its supervisor says `canRestart: true` with `restartMode: 'none'`. The enum
has no word for it on purpose: a server that does not know a new value refuses the whole `hello`.
The agent refuses an update by `canRestart`, never by the mode.

⚠ **Why a new object rather than a member of `capabilities`**: `capabilities` is a zod `enum`.
If a new agent sends a member an old server does not know, the element fails → the array fails
→ **the whole `hello` fails.** That host vanishes from the dashboard silently. An unknown
**field** is dropped; an unknown **enum value** is fatal.

**`update` — "replace yourself with this build"**

This frame **grants no new power**. That is not an assumption but a property to keep defending,
and two choices are what create it.

1. **`artifactPath` is a path, never a URL.** The agent joins it onto the origin in its own 0600
   configuration — the origin it authenticated against. Accepting an absolute URL would make one
   frame able to "have the entire fleet fetch bytes from an arbitrary host", which is not a
   convenience but **a new power (SSRF)**. The pattern is in the contract: it must start with
   `/`, **the second character must not be `/`** (`//evil.example/x` is a protocol-relative URL
   and resolves to another host), and `:`, `?`, `#`, `@` and whitespace are excluded. **No
   lookahead is used** — Go's RE2 has none, and a pattern the two runtimes read differently is
   worse than a slightly clumsier one.
2. **There is no install-path field.** The agent replaces `os.Executable()` and nothing else. If
   the server chose the destination, that would be an arbitrary-file-write primitive.

`sha256` pins the bytes. **Be honest about what that buys**: the side declaring the hash and the
side serving the bytes are the same server, so this defends against **a corrupted or swapped
static object**, not against a compromised pdmux. A signature field is better **absent** than
half-done, and adding `sig`/`sigAlg` later is an addition.

`bytes` is both the exact size and **the agent's read cap** (a truncated body and an endless one
both stop there). `probationSec` is 30–1800, default 300. `force` skips **the version comparison
only** (a deliberate downgrade) — verification and probation still happen, and the version named
still has to be one that server actually holds, which on a container deployment is one version
([VERSIONING.md](VERSIONING.md) §7-1).

**`updateStatus` — progress and outcome in one type**

`accepted → downloading → verifying → swapping → restarting → done | failed | rolledBack`

- **Who sends what**: `done` comes from **the new binary** after it completes its own handshake;
  `rolledBack` comes from **the old binary** after it restores itself. Every outcome arrives from
  **a connected agent**, so the server never infers failure from silence — that inference turns a
  slow host into a false alarm.
- `commandId` is an **idempotency key**. Re-sending the same id is not a second download but **a
  re-report of the current phase**, which is what makes the server's retries safe.
- `code` is a **stable reason code** (`NOT_NEWER`, `SHA_MISMATCH`, `ARCH_MISMATCH`, `BUSY`,
  `EXE_NOT_WRITABLE`, `NO_RESTART_SOURCE`, `RATE_LIMITED`, `VERIFY_FAILED`, `SWAP_FAILED`,
  `STATE_UNWRITABLE`, `PROBATION_EXPIRED`, `PROBATION_ATTEMPTS`, `SWAP_INCOMPLETE`,
  `ROLLBACK_FAILED`), so the UI can group without matching prose. **Adding is an addition;
  renaming breaks a filter somebody built.**
- `currentVersion` is **what is running right now** — the stored row can be stale, so this value
  is authoritative.
- `shellPanes`/`sessionPanes` travel with `accepted`. They are what lets the confirmation dialog
  speak in numbers, and an attached terminal is **a warning, not a refusal** (a development fleet
  always has something attached, so refusing would make the button never work and send people
  looking for `force` — at which point the safeguard is just noise).
- **Sessions that would end are a refusal.** Where the restart would end the host's open sessions and
  the new binary cannot change the service that does it, the new binary fails its trial and the old
  agent goes on. Agents of every version report that as `VERIFY_FAILED`, with a `message` that ends in
  `(service.<reason>). <why>. <unit> needs [OOMPolicy=continue and ]KillMode=process.` Automatic updates do not count it as a
  failure of the version ([`OPERATIONS.md`](OPERATIONS.md) §2-3), and neither do they count
  `DOWNLOAD_FAILED`, which they send again later ([`VERSIONING.md`](VERSIONING.md) §7, step 5).

**The verification dial**: a candidate binary, and `pdmux-agent doctor`, connect to
`/agent/ws?mode=verify` (at most 15 times in ten minutes for a host). Authentication
is exactly identical (same token, same disabled-host rule) and it receives the same `welcome`, but
it **leaves nothing in the registry, the host row or the ack ledger.** Connecting normally would
make the gateway's "one socket per host" rule close the existing connection with code 4000 and
**invalidate every PTY on that host** — this mode exists so that verifying is not itself an
incident. ⚠ This flag is **not a security control, because a client can leave it off**. That is
why the credential side (token resolution, revocation check, `lastUsedAt`) is identical in both
modes and only **the fleet-state side** is skipped.

---

## C6-2. Command execution frames (`exec` / `execResult`)

Run one command on a host and get the result back. It is **the only thing in this contract that
is not a measurement** — it changes the machine — so its limits live in the shape of the frame
rather than in the agent's good intentions.

```
server -> agent   { type: 'exec', exec: { commandId, command, args[], cwd|null, timeoutMs, stdin?,
                                         context?: { runId, workflowId, nodeId, attempt?, cause? },
                                         stream? } }
agent  -> server  { type: 'execResult', result: { commandId, exitCode, stdout, stderr,
                                                  truncated, timedOut, code|null, message } }
```

⚠ **The executable and its arguments are separate, and no shell is involved.** A single string
would have to reach `sh -c`, and at that moment one unquoted argument becomes a second command.
The agent execs the binary directly, so `;`, `&&` and `$(…)` stay characters inside an argument.
When a real shell is genuinely needed, the caller says `command: "sh"` explicitly and takes on
the quoting.

`stdin`, when present, is written to the command's standard input, which is then closed; it is
at most 64,000 characters (`EXEC_STDIN_MAX`). Absent means the command gets no standard input,
as before. It is how a caller hands a command a long text (a prompt, a patch) without putting it
in an argument. ⚠ **It is never logged**, since it can carry a prompt, and it does not bring a
shell back: `command` and `args` are still executed directly. A command that never reads its
input still finishes; the agent stops writing when the process exits or the timeout fires.

`context`, when present, is the workflow run the command is for: two GUIDs and a node id of 1 to
64 characters. The agent gives them to the command as `PDMUX_RUN_ID`, `PDMUX_WORKFLOW_ID` and
`PDMUX_NODE_ID`. Two optional fields say which attempt of the step this is: `attempt`, from 1, and
`cause`, why it was sent. The command gets them as `PDMUX_ATTEMPT` and `PDMUX_ATTEMPT_CAUSE`, and
neither where the server does not say. The agent removes those five names from what the command would
inherit whether or not there is a context, so a command asked for by a person or through MCP has none
of them. ⚠ **The names are fixed and the frame carries no others**: a frame with an environment of its
own could set the loader's or the shell's variables. An agent older than 0.1.51 ignores `context` and
runs the command as before, without the variables; one older than `attempt` and `cause` gives the
first three. `jobStart` carries the same `context`.

| `cause` | The attempt runs because |
|---|---|
| `first` | nothing ran for this step before |
| `retry` | an attempt before ran, and the step runs again by itself: it failed, was stopped half way at its time limit, or had one of several questions answered (a judge with `votes`) |
| `lost` | a command was sent and no answer came, so it may have run, in part or whole. Said of every attempt after it until one answers that it is not finished yet, or a person runs the step again |
| `not-sent` | no attempt before has run: its host was away or had no place for it, or never had the job it was sent |
| `manual` | a person ran the step again, or continued an ended run in which it had begun. How it ended before is not said: it may have been lost |
| `pending` | the command said that it is not finished yet, and is called again to look; `attempt` stays |

An attempt that never reached its host told no command its cause, so the next one carries it: after a failure, an attempt that could not
be sent is followed by `retry` and not by `not-sent`. The server tells the cause from the step as it is stored, so a restart of it changes
nothing, and says `lost` where the step does not show how the attempt before ended. A judge that answers a CLI's questions gets neither
field: the attempt would be that of the step whose questions they are.

⚠ **`cause` is a word, not an enum** (`[a-z][a-z0-9-]*`, at most 32 characters; the words above are
`EXEC_CAUSES`). An agent drops a frame it cannot validate and the server gets no answer, so a closed
list would keep every installed agent from running a command whose cause was added later. The agent
hands an unknown word on, and a script treats one it does not know as `lost`, the careful reading.

⚠ **Only `first` and `not-sent` say that nothing has run.** A script that must not do its work twice looks for what it did before on every
other word, on `retry` too: the attempt before may have been stopped half way through it.

A command does not inherit the variables that configure the agent itself (the list is in
[`AGENT_GO.md`](AGENT_GO.md), "What a terminal inherits"). Everything else of the agent's
environment passes through, with `PATH` replaced by the login shell's, and with the host's
credentials of kind `env` (C6-10) on top. `tmux` itself is given none: a server it starts would keep
them for every later session.

⚠ **The executable is RESOLVED, not merely looked up on `PATH`.** A service manager's
environment is not a person's: launchd passes neither homebrew prefix and systemd omits
whatever a user installed under their home, so `tmux` or `node` can be plainly present and
still miss. The agent applies the same resolution its session collector uses (an absolute
path is honoured as given, `PATH` wins first, a small set of well-known bin directories is
searched last). A genuinely absent binary still comes back as `COMMAND_NOT_FOUND`.

⚠ **The terminal frames (C5) cannot substitute for this.** A PTY gives a stream mixing prompts,
echo and ANSI, and **carries no exit code** — the caller cannot tell success from failure. This
frame gives up interactivity in exchange for an answer.

**Reading the result**

| Field | Meaning |
|---|---|
| `exitCode` | the verdict. `-1` means it died or never started |
| `timedOut` | **we stopped it** — different from it failing |
| `code` | why it was refused before running (`COMMAND_NOT_FOUND`, `EXEC_BUSY`). `null` if it actually ran |
| `truncated` | a stream was longer than `EXEC_OUTPUT_MAX` (64,000 bytes) and was cut |

A stream longer than the cap keeps **its start and its end**: the first part, a line
`… N bytes cut …`, and the last part, within the cap. The start holds a command's first
complaint and the end its verdict (a test suite's summary, a hook's `failed to push`), so
neither is the one to drop. Older agents kept only the start, and their `truncated`
stayed `false` even when they cut, because the stream reached the check already held to the
cap.

The output cap is **deliberately different** from the agent's internal cap (32 MiB): the latter is
a number about output the agent consumes itself, this one is about output put on a WebSocket and
sent to a caller.

⚠ **`exec` is declared as a capability in `hello`.** An agent built before it **silently ignores**
the frame, so the server reads the capability before sending — otherwise the caller waits for an
answer that is not coming. `MIN_SUPPORTED_AGENT` is not raised (an old agent is not incompatible;
it just lacks this feature).

### Output while the command runs (`execOutput`)

An `execResult` comes when the command has ended, so a step that takes minutes shows nothing for
minutes. `exec.stream: true` asks for the output as it comes.

```
agent  -> server  { type: 'execOutput', output: { commandId, seq, stdout, stderr,
                                                  stdoutCut, stderrCut } }
```

- Each frame carries **the new text** of both streams since the last one, at most 64,000 bytes of
  each (`EXEC_OUTPUT_MAX`). When more than that piled up, the newest is kept and `stdoutCut` or
  `stderrCut` says that text before it was dropped. A character is never split over two frames.
- `seq` counts 0, 1, 2 … for one command. **0 begins again**: the reader replaces what it had
  instead of adding to it. That happens when the agent of a job restarted.
- ⚠ **It is to look at, not to decide by.** A frame can be lost with its connection and none
  comes after the result. `execResult` is the record, and it is the same bytes whether or not the
  output was asked for.
- ⚠ **It can hold what the result can**: whatever the command printed. It goes only to somebody
  who may read the step's output.

⚠ **`hello.commands.{execOutput,jobs}` says what the agent has**, in an object of its own for the
reason `hello.update` is one ([C6-1](#c6-1-remote-update-frames)): as members of `capabilities`
the two would fail the whole `hello` at an older server. An agent from before has neither, ignores
`stream`, and drops a job frame without an answer, so the server reads this before it asks.

---

## C6-3. Host file frames (`fsList` / `fsRead` → `fsDir` / `fsFile`)

List one directory, or read one file, under the agent account's home.

```
server -> agent   { type: 'fsList', requestId, path }
server -> agent   { type: 'fsRead', requestId, path }
server -> agent   { type: 'fsGet',  requestId, path, offset, length }
agent  -> server  { type: 'fsDir',   dir:   { requestId, path, home, entries[], dropped,
                                              truncated, error } }
agent  -> server  { type: 'fsFile',  file:  { requestId, path, lines[], binary, truncated,
                                              bytes, error } }
server -> agent   { type: 'fsPut',    requestId, path, offset, data, create }
server -> agent   { type: 'fsDelete', requestId, path, recursive }
agent  -> server  { type: 'fsChunk',  chunk:   { requestId, path, offset, data, size, eof,
                                                 error } }
agent  -> server  { type: 'fsWrote',  wrote:   { requestId, path, written, size, error } }
agent  -> server  { type: 'fsRemoved', removed: { requestId, path, removed, error } }
```

⚠ **`fsRead` AND `fsGet` ARE DIFFERENT QUESTIONS, NOT A FLAG.** `fsRead` answers with
LINES for a viewer — capped, and reporting binary content as a fact rather than sending it.
`fsGet` answers with BYTES (base64, `FS_CHUNK_BYTES` at a time) for a download or an
`<img>`, and has no opinion about what is in them. One function with a mode would have caps,
truncation and binary handling all depending on that mode, which is how a caller ends up
with lines it cannot use or bytes it never asked for.

⚠ **`offset` IS WHY RESUME NEEDS NO MACHINERY.** Nothing is held between slices — the agent
opens and closes the file inside each request — so an abandoned download leaves nothing on
the host to time out, and a resumed one just asks for the next offset. It is also what lets
the server answer an HTTP `Range` without reading the bytes in front of it. `length: 0`
means "as much as you allow"; the agent caps anything larger regardless. `eof` and an empty
`data` past the end are answers, not errors.

⚠ **`path` IS RELATIVE TO THE HOME, ALWAYS.** The agent opens that directory once as an `os.Root`
handle and resolves every name through it, so `..`, an absolute path and a symlink leaving the tree
are refused **by construction** (`ARCHITECTURE.md` §4-1). An absolute path in a request would leave
the handle with nothing to be relative to.

⚠ **AN ENTRY'S `size`, `modified` AND `mode` USE `0` FOR "NOT REPORTED".** A stat that failed leaves
all three at zero, and so does an agent built before `mode` existed — every object here strips unknown
keys and defaults missing ones (`TC-PDPROTO-007`), which is exactly what lets a new server keep talking
to an old agent. So a column renders `—` rather than a date in 1970 or a `---------` nobody measured. A
`size` of `0` is the one that is genuinely ambiguous and is read as a real empty file, because that is
overwhelmingly what it is.

`mode` is the low nine permission bits as an octal number (`0o644`). setuid/setgid/sticky are **not**
carried: in Go they live in that language's own `FileMode` layout rather than the operating system's, so
sending them would mean translating one convention into another for a column about who can read and
write. And the agent **reports** the mode without ever enforcing it — the kernel already decided, and a
second opinion about permissions could only ever be weaker (`ARCHITECTURE.md` §4-1).

⚠ **`home` travels one way only.** It is the absolute home the listing is relative to, sent so a
path bar can print what `pwd` would print and so a pasted absolute path can be understood. Nothing
accepts it back as an address. It is `''` from an agent built before the field existed, which reads
as "not told" — an account with no usable home announces no `files` capability at all, so there is
no third case.

⚠ **Correlation is by `requestId`, not by path** — the difference from a git tree. A tree at a sha
is immutable, so any answer for that sha is the right one; a directory is true for an instant, and
two reads of the same path a second apart are different answers. Matching on the path would let a
stale one settle a newer request.

**A refusal travels in the frame**, not as a dropped message: `error` carries the operating system's
own words (a permission denial is the OS answering correctly), and the caps in `FS_CAPS` report
themselves — `dropped` counts entries left out, `truncated` says the file was cut. Bytes are
truncated **before** lines are split, so a huge file is never fully materialised on the way to being
refused.

⚠ **`files` is declared as a capability in `hello`**, for the reason `exec` is: an older agent
ignores the frame silently, so the server reads the capability first and answers
`HOST_FILES_UNSUPPORTED` rather than waiting out a timeout.

### Writing (`fsPut` / `fsDelete`)

⚠ **THESE ARE THE FIRST FRAMES THAT CHANGE A MACHINE ON PURPOSE** (`exec` aside), and that
is a different axis from §4's read-only git rather than an exception to it — see
`ARCHITECTURE.md` §4-1.

- **`create` belongs to the first slice only.** It truncates. On every slice it would leave a
  file containing nothing but its last megabyte, with nothing anywhere reporting a problem.
- **`recursive` is never inferred from the path being a directory.** The screen asks "delete
  this folder" or "delete this folder and everything in it", and it can only ask honestly
  because the agent refuses the second without being told.
- **A new file is created 0600.** Something arriving from a browser is not handed to the rest
  of the machine by default; widening it is a deliberate act in the terminal beside the panel.
- **A symlink is unlinked as a link, never followed.** The link is inside the home, so
  following it is what `os.Root` would allow — and it would delete a target that may be
  anywhere.
- **`fsWrote` and `fsRemoved` carry no content, ever.** Not the bytes, not a preview: an
  upload is the surface most likely to carry a secret, which is the rule §MCP already states
  for command arguments. The audit entry records that a file was written or removed and
  where, and nothing else.

### Which printed paths are files (`fsResolve` / `fsResolved`)

A terminal asks which of the paths a program printed are files the files view can open.

```
server -> agent   { type: 'fsResolve',  requestId, session, paths[] }
agent  -> server  { type: 'fsResolved', resolved: { requestId, entries: [{ path, file, temp }] } }
```

`session` is the reference a terminal pane attaches with: a native session id (a UUID) or a
tmux session id (`$3`). A session name is not accepted. `paths` are the candidates as printed,
1 to `FS_RESOLVE_CAPS.maxPaths` (8), each up to `maxPathChars` (512). The answer has one entry
per path, in order; `file` is the home-relative path `fsRead` accepts, or `null`.

⚠ **`temp` IS ADDITIVE AND OPTIONAL (default `null`).** An absolute path outside the home that
is the agent user's own regular file under the system temporary folder is answered with
`file: null` and `temp: <the cleaned absolute path>`. It is a separate field, and `file` stays
`null`, so a server that does not know `temp` strips it and reads "not a file": an older server
with a newer agent draws no link. To read it, `fsRead` and `fsGet` carry `temp: true` (default
`false`) and then address `path` as that absolute path under the temporary folder; no other
frame takes the flag. A newer server with an older agent never sees `temp`, and an older agent
ignores a `temp` it does not know and would read the path as home-relative, which refuses an
absolute path, so nothing opens. The agent's rules are in `AGENT_GO.md` (the temporary folder);
`"tempFiles": false` in its config turns the answer off. HTTP: `GET .../files/content` and
`GET .../files/download` take `root=temp` for the flag; any other value is the home.

⚠ **THE ONE FILES REQUEST WHOSE PATHS ARE NOT HOME-RELATIVE.** A program prints paths
relative to where it runs, which only the host knows. The agent reads a relative candidate
against the session's directory, in this order:

| Session | Directory |
|---|---|
| native, Linux | the foreground process group's `/proc/<pgid>/cwd`, else the shell's, else the started directory. The foreground group comes from the session helper, or from `tpgid` in `/proc/<shell>/stat` when the helper is too old to say. |
| native, macOS | the same order. A process's directory is read with `lsof -a -p <pid> -d cwd -Fn` (the agent builds without cgo, so `proc_pidinfo` is out of reach) and reused for 2 s. |
| native, Windows | the started directory only: there is no cheap way to read another process's directory. |
| tmux | `#{pane_current_path}` of the session's active pane (tmux reads the foreground process's directory itself), else `#{session_path}`. |

The started directory is the one recorded for the session in the helper's restore record;
none recorded means the home. The lookup needs nothing new from the helper, so an agent
update answers for sessions a helper started weeks before.

⚠ **OUTSIDE THE HOME IS DECIDED ON THE STRING, BEFORE THE DISK IS TOUCHED.** `~` and `~/x`
are the home; an absolute path stays absolute; every candidate is cleaned first, so
`a/../../etc` is `/etc` rather than a walk out and back in. Only what is then inside the home
by name reaches the `os.Root` handle, which still refuses a symlink that leaves the tree. The
result must be a regular file the agent can open. Missing, a directory, outside the home,
refused by the fence, unreadable and an unknown session are all `null` and are **not told
apart**: telling them apart would make this an existence oracle for the rest of the disk.

⚠ **BOUNDED.** The agent answers the whole request within `FS_RESOLVE_CAPS.budgetMs` (250 ms),
base directory included; a path not answered in time is `null`. Paths are not logged.
⚠ That `null` cannot be told from "no file" by anyone after the agent: the entry has no field
that says so. A terminal remembers it as a miss for 3 s.

⚠ **NOT A CAPABILITY, A VERSION.** `hello.capabilities` is closed and an older server refuses
a hello with a member it does not know, so the server sends `fsResolve` only to an agent with
`files` **and** a version at or above `FS_RESOLVE_MIN_AGENT` (0.1.46). An older agent would
ignore the frame; it is refused with `HOST_FILES_UNSUPPORTED` before anything is sent. An
older server never sends the frame, so a newer agent never answers one it did not ask for.

HTTP: `GET /hosts/:hostId/files/resolve?session=<ref>&path=<p1>&path=<p2>…` answers
`{ entries: [{ path, file }] }` in the order asked, behind the same guard and scope as
`GET /hosts/:hostId/files`. A query past the caps is 400 `FILE_RESOLVE_INVALID`. The files
refusals apply unchanged (409 `HOST_FILES_UNSUPPORTED`, 409 `HOST_DISABLED`, 409
`HOST_OFFLINE`, 429 `HOST_FILES_BUSY`; 503 `DESKTOP_OFFLINE` for a shared desktop host that
is away). A host that does not answer within 2 s is 504 `HOST_FILES_TIMEOUT`, not a 200 with
every `file` `null`: a terminal remembers a `null` as "no file", and a host that did not answer
said nothing. An agent whose tmux or session engine failed or gave no answer sends no `fsResolved`
for that reason; a session that they say is not there gets its `null`s. An entry whose `path` is not the one asked at its position is read as `null`.

The terminal asks on hover (one request per line the pointer rests on, each answer cached for
15 s), so the route has a request budget of its own: `GET /hosts/:hostId/files/resolve` counts
against the `file-resolve` budget, 240 requests a minute per caller (API key, signed-in user, or
client address), not against the general `RATE_LIMIT_MAX`, so reading a busy terminal cannot
leave the dashboard's own requests with 429s. A spent budget is 429 `RATE_LIMIT_EXCEEDED` with
`Retry-After`. The API registers it in `apps/api/src/app.extensions.ts` (`FILE_RESOLVE_BUDGET`).

---

## C6-4. Managed HTTP exposure connector

Cloudflare orchestration extends existing frames with optional objects rather than extending the
closed `capabilities` enum:

```ts
hello.connectors.cloudflared                 // boolean ability, default false
config.cloudflared                           // { enabled, token, checkIntervalSec }
heartbeat.cloudflared                        // { state, version, errorCode }
```

`state` is `off|installing|connecting|connected|failed`. The token is present only in the
server-to-agent configuration and must be treated as a secret: it is not logged, echoed in a status
frame or returned by a browser API. An absent object parses to the disabled/default state, so an old
agent and an old server continue to exchange all earlier frames.

The connector carries a remotely managed Cloudflare tunnel. Service routes still come from the
server's service rows; the Cloudflare ingress origin is limited to HTTP or HTTPS on
`127.0.0.1:<port>`. There is deliberately no TCP origin or arbitrary target-host field in this
contract.

Creating or changing an exposure answers 409 `EXPOSURE_HOSTNAME_TAKEN` when pdmux itself is used at the
hostname or another exposure holds it, in any scope. The answer does not say which.

---

## C6-5. Durable folder transfers

`files-transfer-v1` adds `fsTransfer` / `fsTransferResult` without changing legacy file frames.
Requests and replies pair by request ID, transfer ID, entry ID and authenticated host. Actions cover
paged listing, metadata, directory creation, chunk reads/writes, commit, discard and touch. Binary
chunks are capped at 1 MiB before base64 encoding; list pages at 250 entries. Results acknowledge
durable offsets and return stable error codes. `packages/protocol/src/file-transfer.ts` is the
schema source for TypeScript and generated Go validation.

Deploy the API before upgrading agents to advertise the new capability. Older agents continue to
use existing frames against the new API. See [`FILE-TRANSFERS.md`](FILE-TRANSFERS.md) for fingerprints,
HTTP state transitions, resumable ZIP responses and ownership boundaries.

## C6-6. Session dispatch frames (`dispatch` / `dispatchResult`)

Put work into a session or read its screen: the one place pdmux types into a terminal itself.
The rules around it (switches, leases, the queue) are in [`AUTOMATION.md`](AUTOMATION.md); this
is the wire shape.

```
server -> agent   { type: 'dispatch', dispatch: { commandId, backend, sessionId?|tmuxId?,
                                                  sessionCreatedAt?, action, text, submit, keys[],
                                                  program?, model?, effort?,
                                                  permissionMode, cwd?, timeoutMs,
                                                  acceptBypassWarning, acceptFolderTrust,
                                                  noteFolder, judgeStartQuestions, busyOnly, inlet } }
agent  -> server  { type: 'dispatchResult', result: { commandId, code, message, activity?, lines[],
                                                      bypassWarningAccepted, folderTrustAccepted,
                                                      folderTrustDeclares[], folderTrustWhy?,
                                                      folderTrustFolder?, bypassWarningWouldAccept? } }
```

- `action` is `send` (paste `text`, Enter when `submit`), `start` (start `program` in an empty
  shell), `screen` (return the screen as plain text in `lines`), `keys` or `interrupt`.
- `keys` answers an AI CLI that is `waiting` (the profile named by `program`, when given), with
  no typing by a person since the agent looked. It presses `keys` in order, then, if `text` is
  not empty, types it (pasted where the CLI takes a paste) and, with `submit`, presses Enter. It
  answers when the state or the asked question changed (`KEYS_NO_EFFECT` when that is with another
  answer than the text), when the screen shows the text as the
  answer to a question that stays open (`activity` is then still `waiting`, with the same ask:
  [AUTOMATION.md](AUTOMATION.md) §2.3), or at `timeoutMs`. Codes: `ok`,
  `NOT_WAITING` (also while a person has a menu of the CLI open), `KEYS_NO_EFFECT`, and the guard
  codes `send` has. `NOT_WAITING` and a guard code say that nothing was pressed: once a key or a
  text went in, the same refusal is `KEYS_NO_EFFECT` (`KEYS_TEXT_UNWRITTEN` when the question was gone
  before the text) with its reason in `message`.
- `keys[]` holds at most 32 names from `DISPATCH_KEYS`: `enter`, `escape`, `tab`, `backtab`,
  `up`, `down`, `left`, `right`, `space`, `backspace`, `ctrl-c`, the digits `0`–`9`, `y` and
  `n`. ⚠ **A closed list**: an unknown name rejects the frame, because a key the agent cannot map
  would be a key it silently does not press.
- `interrupt` stops an AI CLI's turn. In state `idle` it answers `ok` and writes nothing. In
  `busy` or `waiting` it presses the profile's interrupt key (`aiProfile.interrupt`, `escape`
  when absent) and answers when the CLI is idle, or `INTERRUPT_NO_EFFECT` at `timeoutMs`.
- `inlet` (optional, agent 0.1.65), on a `send` with `text` and `submit`, gives the text to the AI
  CLI by its own means, as the words of the person who wrote it, and presses no key. The server
  sets it only for what a person wrote in a conversation, and only where the session said
  `takesPrompts`. `INLET_LATER` (a turn under way, a question open, a turn the person stopped) and
  `INLET_GONE` (the way in is no longer there) say that nothing was handed over, so the server may
  send it again; `INLET_UNSURE` says that it was handed over and nothing more is known, so it is
  never sent again. A draft in the input box stays. An older agent ignores the field and types.
- `busyOnly` (default `false`) keeps an `interrupt` off a question: in `waiting` the agent answers
  `NOT_READY` and presses nothing, because the key would refuse what the CLI asks. The server sets
  it for the `agent.stop` step. An agent before 0.1.51 ignores the field and presses the key.
  From agent 0.1.52, a `busyOnly` interrupt whose key refused a question the CLI opened as it went
  in (the CLI's hook reported it from a second before the last look before the key up to the look
  that saw the CLI idle again) answers `QUESTION_REFUSED` instead of `ok`; the message ends with the tool the hook named, in
  parentheses, when it named one. An `Interrupt` hook with reason `permission_denied` at or after the
  key counts as such a refused question too, also when no hook reported the question open before it
  (Claude Code may send only `PreToolUse` and then that `Interrupt`); one with reason `stop` does not.
  When no CLI can be told in front, an open question in the terminal's hook record counts as refused,
  so nothing is typed into it. The key was pressed, so the server keeps the request as `failed`,
  not `refused`. The agent waits up to half a second after the look that saw the CLI idle for a hook
  still on its way; a request whose `timeoutMs` ends during that wait answers `DISPATCH_TIMEOUT`,
  never `ok`, and a person decides (`needs-attention`). Interrupt codes: `ok`, `INTERRUPT_NO_EFFECT`, `QUESTION_REFUSED`, `NOT_READY`, and
  the guard codes `send` has.
- `permissionMode` is `default`, `acceptEdits`, `plan`, `bypass`, `planBypass`, `auto` (agent 0.1.49) or `cli` (agent 0.1.52);
  `start` adds the arguments the profile lists for that mode and refuses a mode the profile has none for. `default` with no
  arguments listed and `cli` add none: `cli` leaves the CLI to its own settings and the account's. The server sends an older
  agent `default` in place of `cli`, which such an agent starts with no flag too.
- `acceptBypassWarning` (default `false`) lets a `start` in `bypass` or `planBypass` accept the
  CLI's own first-time warning about the mode, when the screen matches the profile's
  `bypassWarning` as a whole and the accept option is found by its text. The server sets it only
  for a workflow whose owner allowed bypass ([`AUTOMATION.md`](AUTOMATION.md) §5). Anything else
  on the screen still ends the start with `START_WAITING`. `bypassWarningAccepted` (default
  `false`) says the agent pressed accept, also when a second question then stopped the start.
  The server sends it, `acceptFolderTrust` and `judgeStartQuestions` only to an agent from 0.1.49
  (`AGENT_FLOOR.folderLookBelow`), the first that looks at the folder; an older one gets none of
  them. A server before it drops the result's field.
- `acceptFolderTrust` (default `false`), under the same condition, lets that `start` accept the
  CLI's question about trusting the folder it starts in, when the screen matches the profile's
  `folderTrust` as a whole and the folder its `text` captures (group `path`, or `pathOnly`) is the `cwd`
  this start named, with `~` expanded and links resolved, on every read. `folderTrustAccepted`
  (default `false`) says the agent pressed accept. Either dialog may come alone, in either order.
  Sent only to an agent from 0.1.49, as `acceptBypassWarning` is.
- `noteFolder` (default `false`) asks the agent, on a `start` or a `send`, to note the session's
  folder under the dispatch's `commandId` before it marks and types, for a later `sessionCheck`
  rule on what the run changed (C6-8). The server sets it only on a run's first start or prompt to
  a session that such a rule checks. The note stays on the host ([`AUTOMATION.md`](AUTOMATION.md)
  §2.4). When tmux or the session engine fails to say where the session is, nothing is typed and
  the answer is `AGENT_BUSY`, so the server sends it again. An agent that does not know the field
  ignores it, and the check then cannot tell.
- `folderTrustDeclares` (default `[]`) is why a start left the folder-trust question to a person,
  beside `folderTrustAccepted: false` and `START_WAITING`: words from the closed list
  `FOLDER_TRUST_DECLARES` (`settings`, `hooks`, `mcp`) for what the question named and what the
  agent found in the folder and the folders above it (a `.claude` entry is `settings`, an
  `.mcp.json` is `mcp`; looked for with `lstat` only; an agent before 0.1.54 counted above the
  folder only `.claude/settings.json` and `.claude/settings.local.json` as `settings`). An agent
  answers the question only where both are empty. On the wire the words are open strings (at most 8,
  each at most 32 characters): a word a newer agent adds does not reject the frame, and the server
  keeps only the words it knows. A server before the field drops it; an agent before 0.1.49 sends
  none.
- `folderTrustWhy` (optional) is why a start left the question to a person when the declares
  words do not say it: `home` (the folder is the home folder, a folder above it or `/`), `below`
  (beside the declares words: what was found is in a folder below, not in the folder or above),
  `shared` (another user could change the folder or a folder below it: it belongs to another
  user, or every user or a group other than the agent user's own primary group may write in it),
  `unlooked` (the look below could not finish: 2,000 entries, 250 ms, a folder or its owner it
  could not read, a link to a folder). Lowercase letters and dashes, at most 32 characters: a word a newer agent
  adds does not reject the frame; the server keeps it as `other` and never shows it. No path of
  what was found goes over the wire.
- `folderTrustFolder` (optional) is the folder the agent judged, with `~` expanded and every link
  resolved: set when it pressed accept and when it left the question to a person or only judged
  it. An absolute path of at most 1024 bytes with no control or format character; an agent never
  sends one it cannot (it then leaves the question to a person). The server's record, the audit
  row and the run page read this field and nothing else; a result without it names no folder.
- `judgeStartQuestions` (default `false`) has a `start` judge the bypass warning and the
  folder-trust question as a start with both consents would, and press nothing (a dry run's
  start). The agent answers `START_WAITING` at the first one, with the folder fields as above and
  `bypassWarningWouldAccept: true` when it was the warning a start with the consent would accept.
  It wins over the two accept fields; the server sends it in their place, and only to an agent
  from 0.1.49: an older one would ignore it and press.
- The profile's `folderTrust.text` is the plain question alone, the key every agent reads, so no
  agent accepts a wording that names something to load. `folderTrust.declares` holds one pattern
  for each word, searched for in the question's text; it never accepts anything, and an agent
  before 0.1.49 ignores the key. A question that never says what trusting the folder loads (Claude
  Code 2.1.353) names the folder in the group `pathOnly` instead of `path`. Only an agent from
  0.1.54 reads that group; an older one finds no folder, presses nothing, and a person answers.
- ⚠ **A session is named by id, never by name**: `sessionId` for native, `tmuxId` (`$3`) for
  tmux. A name can change under a running workflow; the id cannot. ⚠ **A `tmuxId` is an id of one
  tmux server**: it numbers from `$0` again after a restart, so `$3` can come to be another session.
  `sessions[].createdAt` in the heartbeat, the second tmux created the session in, tells the two
  apart. A native session has it too, the second its engine started the shell: after a restart of the
  machine the same `sessionId` opens a new shell ([`NATIVE-SESSIONS.md`](NATIVE-SESSIONS.md)). It stays
  the same across an agent restart, which the engine outlives. It is absent from an older agent, for a
  native session in an engine from before the field, and where tmux does not say; absent says nothing
  about whether the session is the same.
- `sessionCreatedAt` (optional, whole seconds) is the `createdAt` the server knows the session by.
  The agent compares it with `session_created` at every look, so before the first key, and again
  before every key, text and Enter; for a native session with what the engine says at every look,
  and nothing is typed without one. With another time, or one it cannot read, it types nothing, not
  even the Ctrl-C that clears a shell's line, and answers `SESSION_MAY_BE_ANOTHER`, whatever the
  `action`. ⚠ **That code always means that nothing was typed**: when the session changes after a
  part went in, the answer is `SESSION_NOT_FOUND`. Absent, nothing is compared, as before the field.
  An older agent ignores it and types. Two limits: both tell whole seconds, so a session created in
  the same second as the one before it passes for it; and tmux has no compare-then-type, so a server
  that starts again in the few milliseconds between that look and the key is not seen. `dispatch` is
  the only frame that types into a session named by its id: a person's keys (`terminal`) go to a
  pane that is attached already and ends with its tmux server.
- `text` is at most 4084 UTF-8 bytes (`DISPATCH_TEXT_MAX`). `model` and `effort` become words of
  a command line and match `LAUNCH_VALUE_PATTERN` (`[A-Za-z0-9._:/@-]+`).
- ⚠ **`code` is an open string**: `ok`, or why nothing (or not everything) was done. A reason a
  newer agent adds must reach an older server as a value it can show, not as a frame it rejects.
- An agent that can run dispatches says so with `hello.terminal.dispatch: true`; `false` means
  its config turned automated input off. A server sends nothing to an agent that does not
  advertise it (`HOST_DISPATCH_UNSUPPORTED`).
- ⚠ **A connection is not yet a hello.** Until the hello of the present connection is handled and
  its `welcome` went out, what the agent can do is not known. A request in that moment is refused
  with `HOST_OFFLINE`, as for a host that is away, and never as one whose agent is too old. A
  workflow step looks again every second and goes on by itself. An agent whose hello does not come
  within 30 s, or cannot be read, is judged by what is known of it.
- `hello.terminal.startClearsLine: true` says that a `start` on this agent empties the shell's line
  before it types the CLI's command, and answers `NOT_SHELL` with nothing typed where it cannot be
  sure the line is empty (`AUTOMATION.md` §2). ⚠ An agent that does not say so types after whatever
  stands at the prompt, and half a command there runs as one with the CLI's.
- A result can arrive after the agent reconnected: replies go out on whichever connection is
  current, so a dropped socket settles nothing by itself.
- An older agent answers `keys` and `interrupt` with `DISPATCH_UNSUPPORTED` and an unknown
  `permissionMode` frame is rejected by its validation, so a server checks the agent version
  before relying on them.

**What a session's activity adds** (`muxActivity`, in the heartbeat's sessions and in
`dispatchResult.activity`). Both fields are optional and open strings, so an older server keeps
parsing a newer agent's heartbeat:

- `ask` is what an AI CLI is asking, present only while `state` is `waiting` and a hook reported
  it: `kind` (`question`, `plan` or `permission`), `tool` (for a permission), `text` (a plan's
  body, a permission's subject such as the command or the file, or the first question; at most
  `ASK_TEXT_MAX` = 8192 characters), `path` (a plan's file), `questions[]` (at most 4, each with
  `header`, `text`, up to 8 `options[]` of `label` and `description`, and `multi`) and
  `truncated` (the agent cut `text` to fit). The text can hold secrets: the agent never logs it.
- `ended` is how the last turn ended, where the hooks say: `stop`, `interrupt` or `failure`.
  Present only while `state` is `idle`; absent when unknown or when no turn ran.
- `humanInputAt` is now also set from an AI CLI's hooks: a prompt submitted that the agent did
  not send itself. That is what gives a tmux session a `humanInputAt` at all.
- `humanAnswerAt` (optional, epoch seconds, newer agents) is when a person last answered the AI
  CLI's own question through a pdmux viewer. The agent judges it as it passes the keys on, and
  those keys do not move `humanInputAt`. An older server ignores it.
- `takesPrompts` (optional, agent 0.1.65) says that the AI CLI can be given a person's words by its
  own means, so a `send` with `inlet` reaches it without a key pressed. It does not say that the
  CLI is idle. Absent when there is no such way in, and from an older agent.
- `humanInputBy` (optional, agent 0.1.49) says what that input was: `source` (`keys` typed
  through a pdmux terminal, or `prompt` submitted in the CLI; at most 16 characters), and for a
  prompt `tag` (the tag it started with when the CLI does not own it, at most 40) and `origin`
  (the CLI's own word from its transcript, such as `typed`, at most 40). It never carries the
  prompt's text or length. All three are open strings, so a source a newer agent adds parses on an
  older server, and an older agent simply sends none ([`AUTOMATION.md`](AUTOMATION.md) §2.2).
- `conversation` (optional, agent 0.1.49) names the AI CLI's current conversation as its hooks
  gave it: `id` (a letter or a digit, then letters, digits, `.`, `_` and `-`, at most 128) and
  `transcript` (optional: the transcript's path on the host, absolute, clean (no empty, `.` or `..`
  part), at most 1024 bytes of UTF-8 as JSON writes it, no control or format character; the
  server checks the bytes, the format characters and the parts itself, the pattern the agent also
  reads holds the rest). Absent without the CLI's hooks, before its first hook, and from older agents. A key
  a newer agent adds inside it is dropped. ⚠ A value outside these bounds rejects the whole
  heartbeat, so the agent leaves out any it would not pass; both sides read the same table of
  values (`agent/internal/activity/testdata/conversation-values.json`). It rides in every
  `muxActivity`, so a `dispatchResult`'s `activity` carries it too. The server gives `transcript`
  only to readers at the `operate` tier and above ([`AUTOMATION.md`](AUTOMATION.md) §2.2).
- `background` (optional, agent 0.1.51) counts what the AI CLI left running when its turn ended:
  `agents` (subagents and the CLI's own workflows, which end by themselves) and `others` (commands,
  monitors and every kind not known, which may not). Present only while `state` is `idle`. Absent is
  unknown, not zero. Both are whole numbers from 0 to 999; the agent cuts a larger one, since a value
  outside them rejects the whole heartbeat. Counts only, never a task's description or command. An
  older server drops the field ([`AUTOMATION.md`](AUTOMATION.md) §2.2).
- `draftIsLastSent` (optional, agent 0.1.52) is only on a dispatch's answer after the `interrupt`
  key, while `state` is `draft`: whether the text in the AI CLI's input box is exactly the last text
  the agent typed into that terminal (the prompt mark taken off, the rows the CLI wrapped joined).
  `true` says the CLI put back what was sent; `false` says it is something else, if only by a
  character. Where the box has the beginning of a long text out of sight, every character that shows
  and the number of rows out of sight have to fit what was sent; a change up there that leaves that
  number as it is cannot be seen. Absent in heartbeats, on every other answer, when the agent
  remembers no text it sent there, and from older agents. The server trusts it only from an agent of
  0.1.52 or newer, and only while the later report it decides on shows the same draft: the same
  `since`, and the same `lastOutputAt` where the session engine reports one. Otherwise it judges by
  `humanInputAt` alone.

## C6-7. Local request frames (`local` / `localResult`)

A program on the host asks the server something as the session it runs in, through the agent
(`pdmux-agent claim`, [`CLAIMS.md`](CLAIMS.md) §8; `pdmux-agent lease can`,
[`WORKFLOWS.md`](WORKFLOWS.md) §4.1). One pair carries every such question; an
operation name says which, and its payload sits under the key of the same name.

```
agent  -> server  { type: 'local', local: { requestId, op, session: { backend, sessionId?|tmuxId? },
                                            claimSet?|claimCheck?|claimRelease?|grantCheck?|
                                            noteTargets?|noteSent? } }
server -> agent   { type: 'localResult', result: { requestId, op, code, message,
                                                   claimSet?|claimCheck?|claimRelease?|grantCheck?|
                                                   noteTargets?|noteSent? } }
```

- ⚠ **`session` is the agent's finding, not the caller's word.** The agent names the session
  whose process tree holds the caller and refuses a caller outside every session before
  anything is sent. The server acts as that session on the host the connection is
  authenticated as; nothing in the frame names a host.
- `op` is an open name (`LOCAL_OP_PATTERN`, `[a-z][A-Za-z0-9]{0,31}`): `claimSet`,
  `claimCheck`, `claimRelease`, `grantCheck` and `noteTargets` here, and the notes' own
  `noteList`, `noteAck`, `noteSend` and `noteSent` ([`SESSION-NOTES.md`](SESSION-NOTES.md)). A
  server that knows the frame but not the operation answers `LOCAL_OP_UNSUPPORTED`. A new question adds an operation and a payload key, not a
  frame.
- The payloads hold what `PUT /claims`, `POST /claims/check` and a release take, with the same
  bounds (at most 50 patterns of 300 characters). The answers are `{ claim, overlaps[],
  moreOverlaps, created, changed }`, `{ overlaps[], moreOverlaps }` and `{ claim }`; at most
  100 overlaps travel, `moreOverlaps` counts the rest.
- `grantCheck` carries `{ grant }` (`LEASE_GRANT_PATTERN`, `[a-z][a-z0-9-]{0,31}`) and answers
  `{ held }`: whether the live lease on the asking session, in the host's organization, holds
  that grant now. No lease is `held: false`, never an error. It is read every time and not
  audited.
- `noteTargets` carries `{ name?, hostLabel? }`, each a whole name, and answers `{ targets[],
  more }`: the sessions the asking one can leave a note for. `noteSend` takes a session id and a
  host id, and a program inside a session has no other way to learn them. A target is `{ name,
  hostLabel, hostId, session, self }`; `hostId` and `session` are what `noteSend.to` takes, and
  `self` marks the asking session. ⚠ **A name is not an address**: two sessions can share one, so
  the caller chooses between them rather than taking the first. At most 50 travel
  (`LOCAL_NOTE_TARGETS_MAX`) and `more` counts the rest. `targets` is required, so nobody is `ok`
  with `[]`, while a server that does not know the question answers `LOCAL_OP_UNSUPPORTED`.
- **What server 0.27.0 adds to the notes' payloads is optional, and an absence is not a "no".**
  `noteList` answers `newestAt`, the time of the newest unread note. It also answers
  `mayWake` (server 0.32.0): whether notes may start a turn in the session now, by the rule of pdmux's own wakes. With
  nothing unread the switches and the pause alone say it. With unread notes it is true only when one of them may wake the
  session (never pdmux's own overlap note, and by the organization's default none from before it held) and no run holds it. It
  can change with the next question. Absent is not a yes. `noteSend.to` also takes
  `noteId`, a note the asking session received, and the note goes to the session that left it; an
  older server drops the field and answers `NOTE_TARGET_INVALID`. `noteSend` answers `receiver`
  (`{ name, hostLabel, state?, connected, told, wakes? }`): how that session was, and `told` whether
  its program hears of notes by itself. `wakes` says that a person lets pdmux wake the session for
  notes ([`SESSION-NOTES.md`](SESSION-NOTES.md) §9); a server that does not say leaves it out, and the
  agent then prints what it printed before the field.
- `noteSent` carries `{ ids? }` (at most 20) and answers `{ notes[], more }`, what became of the
  notes the asking session left: `{ id, toName, toHost, createdAt, fate, at?, wakeFailed? }`. `fate` is an open
  string. `wakeFailed` (`{ at, code, typed }`) is there while a note waits and pdmux's last try to wake its
  session failed, unless the session heard of the note by its own means meanwhile; an older server leaves it out. An id that is not one of its own is left out. With `ids` it spends the count's budget
  ([`SESSION-NOTES.md`](SESSION-NOTES.md) §3), not the host's 60 a minute.
- ⚠ **`code` is an open string**: `ok`, the claims service's own codes (`CLAIM_…`),
  `LOCAL_RATE_LIMITED` (60 requests a minute for each host; notes read and chat turns have
  budgets of their own, [`SESSION-NOTES.md`](SESSION-NOTES.md) §3), `LOCAL_REQUEST_INVALID`,
  `HOST_NOT_FOUND` or `LOCAL_FAILED`.
- ⚠ **An older server answers nothing.** It does not know the frame and drops it, so the agent
  waits 5 seconds for a `localResult` and then tells the caller the server does not support it
  (`LOCAL_SERVER_UNSUPPORTED`). After one such silence it tells later callers at once, until the
  connection is next made; a server that answered once on the connection is never taken for an
  older one. A result that arrives after that wait, or after the connection it was asked on
  closed, is dropped.
- **A local request is handled after the heartbeat sent before it.** Frames are otherwise
  handled at once. An agent told `CLAIM_SESSION_NOT_FOUND` sends one fresh heartbeat and asks
  once more, and the server stores that beat before it answers.

## C6-8. Session check frames (`sessionCheck` / `sessionCheckResult`)

Ask the host what a session did since a prompt, as verdicts. The workflow step that sends it is
`session.check` ([`WORKFLOWS.md`](WORKFLOWS.md) §3.9); the record it reads is in
[`AUTOMATION.md`](AUTOMATION.md) §2.4.

```
server -> agent   { type: 'sessionCheck', check: { commandId, backend, sessionId?|tmuxId?, since?,
                                                   startNote?, rules[], timeoutMs } }
agent  -> server  { type: 'sessionCheckResult', result: { commandId, code, message,
                                                          verdicts[] } }
```

- `since` is the `commandId` of the dispatch whose prompt the record counts from: the agent
  writes a mark with that id into the session's record before it pastes or presses keys.
- `rules[]` holds 1 to 16 rules (`sessionCheckRuleSchema`): `kind` `ran`, `didNot` or `git`,
  with the fields that kind reads. `command` and `pattern` are RE2 patterns of at most 200
  characters; `base` and `branch` match `CHECK_REF_PATTERN`, `remote` `CHECK_REMOTE_PATTERN`.
- A `ran` or `didNot` rule of a tool other than `Bash` may carry `input`: 1 to 4 conditions
  `{ field, pattern }` (`CHECK_INPUT_FIELD_PATTERN`, RE2) that a call's recorded input all meets.
  A call that may match but whose value the record does not hold whole answers
  `input-not-recorded`, which is in `SESSION_CHECK_NO_RECORD`. ⚠ An agent older than 0.1.51
  **ignores the field** and counts any call of the tool, so a server never sends it such a rule and
  fails the step with `AGENT_TOO_OLD`.
- A `git` rule with `test: 'clean'` may carry `scope`: `folder` (the default, as before) or `run`.
  `startNote` is the `commandId` of the dispatch that took the run's note of the folder
  (`noteFolder`, C6-6); a `run` rule compares with it and answers `run-clean`, `run-uncommitted`,
  `run-unpushed`, `run-no-upstream`, `run-start-partial`, or `run-start-unknown` when the note is
  missing, unreadable, of another session, or older than 24 hours. The last two are in
  `SESSION_CHECK_NO_RECORD`. An agent that does not know `scope` checks the whole folder and
  answers `clean` or `dirty`; the server marks that verdict `wholeFolder` and does not take its
  `clean` as a pass.
- `verdicts[]` has one entry per rule: `id`, `passed`, `reason` (`SESSION_CHECK_REASONS`, an
  open string) and an optional `count`. ⚠ **Codes and counts only**: no command, path, branch
  name or output leaves the host in a verdict or in `message`.
- `code` is `ok` with the verdicts, or why nothing was checked (`SESSION_NOT_FOUND`,
  `AGENT_BUSY`, `CHECK_INVALID`), an open string as a dispatch's is. `SESSION_NOT_FOUND` is what
  tmux or every session engine said. When one of them gave no answer, or the check's time ended
  while it was asked, the code is `AGENT_BUSY`: the session may run, and a check only reads, so
  asking again is safe.
- An agent older than 0.1.49 does not know the frame; a server checks the version first and
  fails the step with `AGENT_TOO_OLD`.

---

## C6-9. Job frames (`jobStart` / `jobStop` / `jobCheck` → `jobState`)

A job is a command that **outlives the connection and the agent**. An `exec` is the agent's own
child and its answer lives in the agent's memory, so an agent that restarts (every update
restarts it) takes the command or its result with it. A job runs apart from the agent, writes its
output and its end to the host's disk, and is found again by the agent that comes back.

```
server -> agent   { type: 'jobStart', job: { jobId, command, args[], cwd|null, timeoutMs, stdin?,
                                             context?, stream? } }
server -> agent   { type: 'jobStop', jobId }
server -> agent   { type: 'jobCheck', jobIds[] }
agent  -> server  { type: 'jobState', job: { jobId, state, exitCode|null, startedAt|null,
                                             endedAt|null, timedOut, stdout, stderr, truncated,
                                             code|null, message } }
```

`command`, `args`, `cwd`, `stdin`, `context` and `stream` mean what they mean in `exec`: no shell,
the same environment, the same resolution of the executable. `timeoutMs` is 1 second to 4 hours
(`JOB_TIMEOUT_MAX_MS`) and **has no default**. While the job runs its output travels as
`execOutput` with the job's id in `commandId`.

| `state` | Meaning |
|---|---|
| `running` | it runs |
| `exited` | it ended by itself, or at its time limit (`timedOut`); `exitCode` is the verdict, `-1` for a signal |
| `stopped` | it ended because a `jobStop` asked |
| `lost` | it ran, and **how it ended cannot be known**: the host restarted, or what watched it was killed |
| `unknown` | this host has no such job. With a `code` it answers a `jobStart` that started nothing |

- ⚠ **The server names the job, and one name starts one job.** The same `jobId` again starts
  nothing and is answered with the state of the job that has it. A server that does not know
  whether its start arrived sends it again.
- ⚠ **`lost` is not a failure of the command.** It may have finished its work; `exitCode` is
  `null`, never `0` and never `-1`. Whether to run it again is for a person or the workflow.
- Every `jobStart` and `jobStop` is answered, and a `jobCheck` (at most 64 ids) once for each id.
  The agent also sends a `jobState` when a job ends, and after each `welcome` for every job that
  runs and every end it could not send. **The same state can arrive twice.**
- The server sends a `jobCheck` for every job it still waits for after each `welcome`, and once a minute: an end the agent
  wrote to a connection that was already dying counts as sent there, and is found in no other way.
- **`jobStop` is answered when the job's processes are gone**, not when the signal was sent. If
  that could not be confirmed the state stays `running` with `code: 'JOB_STOP_UNCONFIRMED'`.
- `stdout` and `stderr` are empty while a job runs. An ended one carries the start and the end of
  each stream, marked as in `execResult`, with more of the end: the last line of an AI CLI is its
  result. `truncated` also says that the host's disk did not take a part.
- **A job is the host's that the `welcome` named** (`hostId`). An agent tells and stops no job another
  host's server asked for, also where two agents share a machine and an account.
- The agent keeps an ended job for a set time and then forgets it: `unknown` without a `code` can
  mean that too. The numbers are in [`AGENT_GO.md`](AGENT_GO.md).
- ⚠ **`code` is an open string**: `JOB_LIMIT`, `COMMAND_NOT_FOUND`, `JOB_STOP_UNCONFIRMED` and
  others the agent documents.
- An agent that cannot end a process tree safely does not say `hello.commands.jobs`; the server
  sends it no job frame and says so to whoever asked.

---

## C6-10. Credential frames (`credentials` → `credentialState`)

What a host has to sign in with, kept on the server and given to the host.

```
hello.credentials?: { env, file,           // which kinds this agent keeps; absent: none
                      held?: [ { id, revision } ] }
server -> agent   { type: 'credentials', credentials: { syncId, items: [
                      { id, revision, kind: 'env',  name, value?, unreadable? } |
                      { id, revision, kind: 'file', path?, name?, replace, value?, unreadable? } ] } }
agent  -> server  { type: 'credentialState', state: { syncId, items: [
                      { id, revision, state, code? } ] } }
```

The server's half (when a list is sent, and what an answer does) is in C8-2. The agent takes the list
from 0.1.56 on; what it does with it is in [`AGENT_GO.md`](AGENT_GO.md), "Credentials of the host".

- ⚠ **The list is everything the host is to have.** What the agent keeps and does not find in it is
  taken away, so an empty list takes away all. A host that was away needs nothing special: the next
  list sets it right.
- **One the server has no value to send for stays in the list**, with `unreadable: true` and no
  `value`: it cannot be decrypted, or it clashes with another and the host is to keep what it has.
  Left out, it would read as revoked.
- The server sends it only to an agent with `hello.credentials`, after the `welcome`, and never on
  the connection by which an update tries out a new binary. An older agent drops the frame without
  an answer.
- **`held` is what the host holds before any list arrives**, in the `hello` of every connection of a
  running agent (an update's trial connection sends no `hello`): the files the agent wrote and has not
  taken away, whatever became of them since, and the variables this process was given. At most 32. **An
  empty array holds nothing; without the field the agent cannot say**: its list of files was damaged,
  or was written under another token and no `welcome` has said yet that it is the same host. A server
  that does not know a `revision` in it was restored from a backup, and its list is not to be trusted.
- **A file has a `path` below the home folder or, without one, a `name`** in
  `<state directory>/credentials/`. With both, `path` counts. An item with neither is refused alone.
- `credentialState` only answers a `credentials`: an older server does not know the frame. **It never
  carries a value.**
- **What the server reads in an answer.** `applied`: the host has this `revision`. `removed`: it was
  taken away. Any other `state` is a failure, and `code` says why. An item of the list that the answer
  does not name counts as failed. `state` is kept only when it is lower-case words joined by `-`, and
  `code` when it is upper-case words joined by `_`; else they read `failed` and `CREDENTIAL_FAILED`.
- **Each list is answered at most once, and only the newest.** A list that is followed by another
  before it was applied gets no answer, and one whose connection ended is not answered on the next.
- **An answer names every item of its list**, and of what is not in the list:

  | Not in the list | Named | Not named means |
  |---|---|---|
  | `env` | `removed`, in one answer at most, and not by an agent that started again since | **it is gone**: a variable is in the agent's memory alone |
  | `file` that was taken away, or was not found when it was to be | `removed`, in **every** answer from then on, also after a reconnect or a restart, until the item is in a list again or 16 others were taken away after it | **nothing**: the agent has no record of it, so it cannot say whether the file is there |
  | `file` that could not be taken away | `failed` with a `code`, in every answer until it is gone | the same |

  An answer that reached the socket may still be lost, and nothing confirms one, so the server ignores
  a `removed` for an item it no longer waits for. The one way to lose the record of a file is to lose
  the agent's list of files: a damaged one (then `held` is absent), or a state directory that somebody
  removed (then `held` is empty, as on a new host).
- A file that was changed on the host and whose `revision` did not change is answered with `applied`
  and left alone: a program may have signed in again and written its own token there.
- **Close code 4004** (the host was deleted) takes everything away without a list. A refused
  connection and the other close codes take nothing.
- `state` and `code` are open strings. `revision` is a UUID and has no order: after a restored
  database a number could name two values.
- **What a command or a job prints comes back without the values**: in `execOutput`, `execResult` and
  `jobState` each stands as `***`. The frames of a terminal are not changed.
- **Limits**: 16 items for a host (`HOST_CREDENTIALS_MAX`), 16,384 characters for a value
  (`HOST_CREDENTIAL_VALUE_MAX`), 32 items in an answer.
- ⚠ **A value is held to a length and to no pattern, and `name` and `path` are not judged here.** A
  validator prints the text that did not match a pattern, and the agent logs why it dropped a frame.
  A name or path the agent does not take is refused in its answer, and the other items still arrive.

| `state` | Meaning |
|---|---|
| `applied` | the host has this `revision` |
| `failed` | it does not; `code` says why. What the host had of the item before stays |
| `removed` | the host does not have it: it is no longer in the list, or it came without a value (`CREDENTIAL_UNREADABLE`) and there is nothing on the host to keep |

| `code` | The item |
|---|---|
| `CREDENTIAL_NAME_REFUSED` | has a name that decides which program runs or how: `PATH`, `HOME`, `SHELL`, `BASH_ENV`, `NODE_OPTIONS`, `LD_*`, `DYLD_*`, `PDMUX_*`, `GIT_*`, or one that is not `[A-Z][A-Z0-9_]*` of up to 64 characters; or, for a file, a name that is not letters, digits, `.`, `_` and `-` with no `.` or `-` at the start |
| `CREDENTIAL_PATH_REFUSED` | has a path that is not a file below the home folder: absolute, with `..`, through a symbolic link, or in a folder of the agent's own |
| `CREDENTIAL_FILE_EXISTS` | would replace a file the agent did not write, and `replace` is false |
| `CREDENTIAL_FILE_CHANGED` | was written, and the file was changed since. A new `revision` replaces it with `replace` only; one that is taken away is left where it is, and named in each answer until it is gone |
| `CREDENTIAL_WRITE_FAILED` | could not be written or removed: a full disk, a folder that may not be written |
| `CREDENTIAL_KIND_UNSUPPORTED` | is of a kind `hello.credentials` did not offer |
| `CREDENTIAL_CONFLICT` | has the name or the path of another in the list. One that is in force stays; where none is, none is taken |
| `CREDENTIAL_UNREADABLE` | came without a value. What the host has of it stays in force; `removed` instead of `failed` says that it has nothing |
| `CREDENTIAL_INVALID` | has neither `path` nor `name`, or a value with a NUL or with fewer than 8 characters between its white space |

---

## C6-11. AI CLI frames (`aiClis` → `aiCliState`)

Which AI CLIs a host is to have from pdmux, each in one exact version, and how each stands there.

```
hello.aiClis?: { install }                 // absent: this agent installs none
server -> agent   { type: 'aiClis', aiClis: { syncId, items: [
                      { programId, version, revision, hold?, command, unpack, entry, node?,
                        launcher: { args, env: [ { name, value? | file? } ] },
                        files: [ { platform, url, digest, size, unpackedSize } ] } ] } }
agent  -> server  { type: 'aiCliState', state: { syncId, items: [
                      { programId, revision, state, version?, code?, inUse? } ] } }
```

- ⚠ **The list is everything pdmux is to have put on the host.** What pdmux put there and is not in it
  is removed. A CLI that a person installed is neither changed nor removed.
- ⚠ **The agent goes by its own table for what the frame may ask**: for each CLI the lowest version (C10),
  the exact address of a version's file for a platform, and exactly the arguments and variables of its
  launcher. It refuses anything else in its answer, and the other items still arrive. A vendor's new
  address or another launcher therefore needs a new agent.
- `version` is three numbers and nothing else. It becomes a part of an address and the name of a folder.
- `revision` is a UUID for this version with exactly these files. It has no order.
- `hold: true` means: keep what is there and fetch nothing. The server counts the tries and says when
  the next one is. A fetch of that revision that is already under way goes on.
- **`files`** has one entry for each platform: `linux` or `darwin`, then `x64` or `arm64`, then
  `-baseline` for a processor without AVX2, then `-musl`. The agent takes its own platform. Without
  AVX2 it takes the `-baseline` one where there is one. No entry for it is `AI_CLI_PLATFORM`.
- **`digest`** is `sha256:` or `sha512:` and the hex digits, over the file as it was fetched. `size` and
  `unpackedSize` are limits: more than either is refused.
- **`unpack`** is `none` (the file is the program, and is given the name `entry`) or `tar.gz` (`entry` is
  the program's path in the unpacked folder). No script of a package is run.
- **`node`**: `entry` is a script for a Node.js of at least that major version, which has to be on the
  host already. No CLI that pdmux installs needs it, and the agent refuses it.
- **`launcher`** is what the short program that starts the CLI adds: `args` before the caller's own, and
  variables. A `value` is always set. A `file` is the content of a file of pdmux's own; the variable gets
  its path, unless it is set already. No CLI needs a `file` yet, and the agent refuses it.
- The server sends the list only to an agent with `hello.aiClis.install`, after the `welcome`, and never
  on the connection by which an update tries out a new binary.
- **`aiCliState` is said at once and again at every change**, with the same `syncId`, and is always whole:
  one of the list, or one to remove, that is not named is not there. An older server does not know the
  frame, so it is never sent before an `aiClis`.
- `state` is an open string: `installed`, `downloading`, `waiting`, `failed` (with a `code`), `removing`.
  ⚠ `waiting` is said of a CLI that nothing was fetched for yet, `downloading` once its fetch began: the
  server counts a try by it (C10-2).
  `version` is what a session started now would use: while a new version is not there yet, the one before
  it. `inUse` counts the processes that still run a version which waits to be removed, or for whose end a
  new version waits, since a host keeps at most three of a CLI.
- **The agent's codes**: `AI_CLI_PLATFORM`, `AI_CLI_DISK`, `AI_CLI_DOWNLOAD` (it did not
  arrive whole, or not within 90 minutes), `AI_CLI_DIGEST` (it is another file), `AI_CLI_ARCHIVE` (what is in it is refused),
  `AI_CLI_START` (it does not start, or says another version), `AI_CLI_REFUSED` (not in the agent's own
  table) and `AI_CLI_FAILED`.
- **Limits**: 16 CLIs in a list, 16 files for each, 32 items in an answer, 4 GiB for a file.

---

## C7. HTTP response conventions

- Errors follow the **error envelope**:
  `{ success:false, error:{ code, message, statusCode, path, timestamp } }`. Clients **branch on
  `code`** and never depend on the message string.
- Dashboard feed responses **forbid caching** (`no-store`). Caching data that changes every second
  produces "I refreshed and got the old screen", and that is an incident we actually had.
- A list endpoint has to be able to paint **one screen in one request** (the host list = latest
  heartbeat + service status, joined).

---

## C8. Host credentials

Values a scope keeps encrypted and assigns to its hosts by tag or one by one: an environment variable
(`env`), a file (`file`), or what a sign-in command reads (`login`). The shapes, the limits, the
validator (`hostCredentialProblems`) and the function that works out which host gets what
(`planHostCredentials`) are in `@pdmux/core`, `host-credentials.ts`.

| Route | Body | Answers |
|---|---|---|
| `GET /host-credentials` | | `HostCredentialList`: `credentials` with how each stands on its hosts, and `withdrawing`, deleted ones with their `kind` that a host has not confirmed removing |
| `POST /host-credentials` | `name`, `kind`, `target`, `value`, `targets`, `replaceExisting?` | 201, `HostCredentialView` |
| `PUT /host-credentials/:id` | `targets`, `value?`, `replaceExisting?` | `HostCredentialView`. Without `value` the stored one and its `revision` stay; with one, `revision` changes. `name`, `kind` and `target` may be sent back but not changed (`CREDENTIAL_FIXED`): that is a new credential |
| `DELETE /host-credentials/:id` | | `{ id, name }`; a host it was sent to stays in `withdrawing` until it confirms the removal |
| `POST /host-credentials/:id/apply` | `hostId?` | `HostCredentialApplied`: `id`, `name`, `kind` and `hosts`. Sends it once more to that host, or to every host it stands on, and asks once more for a removal. The answer comes before the hosts' |
| `GET /hosts/:hostId/credentials` | | `HostCredentialsOnHost`: `credentials` with the name, kind and state of each, and `leftBehind`, the names of what would stay on the machine if the host were deleted now |
| `POST /host-credentials/preview` | `targets`, and `id` of a stored one or `kind` and `target` of a new one | `HostCredentialPreview`: the hosts it would reach, `deliver`, `overridden` or `conflict` on each, and `full` where a save is refused. Changes nothing |

- **⚠ A value is never answered**, nor its length, nor a part of it: not by these routes, not in an
  error, the audit log or a log line. A client cannot show it, only replace it.
- **Who.** A person who may change the fleet, signed in. A member is refused with
  `FLEET_ADMIN_REQUIRED` and an API key of any tier with `CREDENTIAL_PERSON_REQUIRED`, both 403 and
  both for reading too. An admin key with the extra permission `hosts:credentials` ([MCP.md](MCP.md) §1) does all
  of it, also with MCP tools, except what has a value: `POST`, and a `PUT` with the field `value`, whatever is in it,
  answer it 403 `CREDENTIAL_VALUE_PERSON_REQUIRED`. The desktop app answers 404
  `CREDENTIALS_UNAVAILABLE`. The names and states on one host (`GET /hosts/:hostId/credentials`) are no
  exception, and a share of the host does not open them.
- **`target`** is a variable's name (`[A-Z][A-Z0-9_]{0,63}`), a path below the home folder (empty:
  `<state directory>/credentials/<name>` of the agent), or `codex-api-key`, `codex-access-token` or
  `gh-token`. Variables that steer programs (`PATH`, `HOME`, `SHELL`, `BASH_ENV`, `NODE_OPTIONS`,
  `LD_*`, `DYLD_*`, `PDMUX_*`, `GIT_*`) and the agent's own folders are refused.
- **`targets`** is a list of `{ "tag": "…" }` and `{ "hostId": "…" }`. Tags are compared exactly, and
  a tag covers hosts that get it later. A computer that the desktop app shares receives none.
- **Limits:** 32 credentials in a scope, 16 on a host (one being withdrawn counts until the host
  confirms it), 16 targets on a credential, a value of 8 characters to 16 KiB.
- **Overlap.** Two credentials with the same variable, file or sign-in program on one host: one
  assigned to that very host wins and the other is `overridden`; otherwise neither is newly applied
  and both are `conflict`.
- **State on a host** (`hosts[].state`) is an open list: `waiting`, `conflict`, `overridden` and
  `withdrawing` are the server's; others follow a delivery. `applied` says what the host last
  confirmed: `none`, `current` or `old`. `sessions`, only for a variable and only when there are any,
  counts the host's open built-in sessions: `old` were opened before the present value arrived and
  `current` since. A session keeps the variables it was started with. `old` is at most: it includes
  sessions opened between the making of the credential and its first arrival.

### C8-1. Handing a host its credentials takes a signed-in administrator

A tag that carries a credential, and a code or a token of a host that receives one, would hand the
values to whoever asked. So only a signed-in person who may change the fleet does these, in their own
scope or in the organization they have open, or an admin key of theirs with the extra permission
`hosts:credentials` ([MCP.md](MCP.md) §1), in the one scope that key was made in. Any other API key, and MCP with it, is refused
with 403, and `details.permission` names what is missing:

- `TAG_GRANTS_CREDENTIALS` (`details.tags`): adding such a tag to a host, or taking one off that clashes with
  another when the host would then receive the other one's credential. `POST /hosts`,
  `PATCH /hosts/:id`, `POST /vm/machines`, `POST /desktop/sync`, and the tools `host_create`,
  `host_update` and `vm_create`. The host is left as it was; a sync stops at that record.
- `HOST_HOLDS_CREDENTIALS`: `POST /hosts/:id/enrollments`, `POST /hosts/:id/tokens`,
  `POST /hosts/:id/tokens/:tokenId/rotate`, `POST /hosts/:id/vm/enroll`, and the tools
  `host_install_command` and `vm_enroll`.
- `POST /hosts/:id/move` answers 409 `HOST_HOLDS_CREDENTIALS` to everybody while the host is assigned
  a credential or has not confirmed removing one, and `TAG_GRANTS_CREDENTIALS` when one of its tags
  carries a credential in the scope it would join and that scope is not the caller's own. To an API key that is every
  other scope, and it is not told which tags.

- `VM_PROVIDER_UNCONFIRMED` (409), to that person too: a machine that would receive a credential, on a
  VM provider whose settings nobody of theirs confirmed. An API key may write a provider, and its
  settings decide what the new host is and to whom it gives its code: the platform's address, token and
  CA, the template, and `enrollUrl`. Saving the provider as such a person confirms them, with
  `confirms` in `PATCH /vm/providers/:id` set to the `settingsKey` of the view they had before them;
  409 `VM_PROVIDER_CHANGED` when that is no longer what is stored. Any later change by a key, also of
  the token's secret, ends it (`confirmed` in the view). A provider from before this rule is not
  confirmed. It is judged for `POST /vm/machines` and `POST /hosts/:id/vm/enroll`, and again before the
  code is made, so a machine under way then ends with this code and can be enrolled again. Machines
  that receive no credential are made as before, by a key as well.
  No key confirms, also one with `hosts:credentials`. Such a key gets the same code when it names another template than
  the provider's default one for a machine with such a tag, and for every change after which a machine that pdmux made at
  an unconfirmed provider or from another template than the default one of that time would hold a credential, or could
  come to hold one, that it was not sent before: `PATCH /hosts/:id` and `POST /desktop/sync` with a tag more or less,
  `PUT`, `DELETE` and `apply` of a credential, and a code or a token for it. The settings such a machine was made with
  count, also when they were put back. So a machine made as confirmed keeps getting credentials after the default template
  moved. One from before pdmux noted how a machine was made is judged by the default template of today. While the
  provider is unconfirmed, each of its machines is refused. A refusal for an existing machine names its host in
  `details.hostId`.

Removing any other tag, and everything about hosts and tags without a credential, needs what it needed before.
A code or token made before the credential was assigned keeps working. The audit entries `host.update`
and `mcp.tool.host_update` have `tags: { before, after }` when the tags changed.

### C8-2. Delivery and withdrawal

- **When.** A host is sent its whole list (C6-10) after each connection, and again whenever a value,
  an assignment or a tag changes what it should have. Four lists are prepared at a time; no connection
  waits for one.
- **Which answer counts.** The one to the last list of the present connection. An answer to an earlier
  one changes nothing.
- **A delivery that fails**, or has no answer in a minute, is tried again after 1, 5 and 30 minutes.
  Then only a new connection, a change or `apply` tries it. The host keeps one row for each credential
  however often it fails.
- **Withdrawing** is the same list without the credential: after a deletion, or when no assignment
  covers the host any more. The row stays `withdrawing`, with a `code` where the host said why not,
  until the host confirms. A variable that the answer does not name is gone: it was in the agent's
  memory alone. **A file is gone only when the answer names it as `removed`**; one it does not name stays
  with `CREDENTIAL_NO_ANSWER`. A file that the host refused to write (`CREDENTIAL_FILE_EXISTS`,
  `CREDENTIAL_PATH_REFUSED`) and never had leaves nothing to withdraw.
- **Deleting a host** first has it give up everything, for up to 10 seconds. What it did not confirm is
  in `credentialsLeft` of the answer (a person's only, not an API key's) and in the audit entry
  `host-credential.left`. A host that connects again meanwhile is sent nothing, unless it could not be
  deleted. A host deleted for being away too long has it in `host.prune`.
- The event `host.credentials-changed` says that a state on a host changed. It carries no more than the
  host's id. `/fleet/events` tells the browsers of the host's organization `credentials.changed`, without
  the id, and they read `GET /host-credentials` again.

| `code` the server gives | |
|---|---|
| `AGENT_UPDATE_REQUIRED` | the agent knows of no credentials |
| `CREDENTIAL_KIND_UNSUPPORTED` | the agent does not keep this kind |
| `CREDENTIAL_HELD_UNKNOWN` | the host has a value that this server never gave it, so it is sent nothing (below) |
| `CREDENTIAL_UNREADABLE` | the value cannot be decrypted |
| `CREDENTIAL_NO_ANSWER` | the host did not say what became of it |
| `CREDENTIAL_FAILED` | the host gave no reason |
| `CREDENTIAL_LOGIN_FAILED` | the CLI did not accept the value |
| `CREDENTIAL_LOGOUT_FAILED` | the CLI did not sign out; also of a new sign-in that waits for that |
| `COMMAND_NOT_FOUND` | the host does not have the CLI |

**`login` credentials** are in no list. The server runs a command on the host with `exec`, and nobody
chooses it: the credential's `target` names a line of this table.

| `target` | Signs in | Signs out |
|---|---|---|
| `codex-api-key` | `codex login --with-api-key` | `codex logout` |
| `codex-access-token` | `codex login --with-access-token` | `codex logout` |
| `gh-token` | `gh auth login --hostname github.com --with-token` | `gh auth logout --hostname github.com --no-revoke` |

- The value goes to standard input only, to an agent of 0.1.47 or later. What the command prints is
  neither stored nor logged: a state has one of the codes above.
- One command at a time on a host, sign-outs first, a minute each. It runs when the credential is new
  there, its value changed, it is applied again by a person, a person accepts what the host has (below)
  or its last try failed; not at every connection. When the host spends a new enrollment code it may be another machine: the sign-in is
  `waiting` again and is made at the next connection. Tries and states are as above; a busy host (`EXEC_BUSY`) stays `waiting`
  and is asked again for as long as it takes.
- **Withdrawing runs the sign-out**, and only where the sign-in may have happened. It ends the CLI's
  present sign-in, whoever made it. Until it is done, no other sign-in of that CLI is made there.
- `gh` signs out without revoking the token, which other hosts may have. A `gh` that does not know
  `--no-revoke` is asked without it.
- `gh` refuses to sign in or out while `GH_TOKEN` or `GITHUB_TOKEN` has a value, and a command has the
  host's variables. So its commands, the sign-in with a device code included, run behind a line of `sh`
  that unsets both for that command alone. `codex` needs none of this.

**A host that has what this server never gave it** is sent nothing and signed in to nothing, because the
database is probably an older copy (`docs/OPERATIONS.md` §4-0):

- Before the first list of a connection, `held` (C6-10) is compared with what the server gave this very
  host: the present value, the one it last confirmed, and each one sent since, whose answer may have been
  lost. So a value that was replaced, or a credential deleted, while the host was away stops nothing.
- A file that is to be on the host and is not in `held` is not there: it no longer says `applied`, on any
  host. A variable that is missing says nothing, for each start of the agent forgets it.
- What waits there says `CREDENTIAL_HELD_UNKNOWN`. One that the server has no record of is listed in
  `withdrawing` as `unknown-` and the start of its id, with `kind` null. Workflows open no session there
  (`CREDENTIALS_FAILED`). One of the host's own scope is named; of another scope's it says no more than
  of one there is no record of.
- **What a host alone names is kept only as it named it last**: each `held` replaces what the one before
  named, it does not count towards a host's limit, and the audit log gets one entry for all of it.
- **`apply` accepts it**, of any credential of that host: from then on what the host has is replaced and
  taken away like the server's own. Its `login` credentials that say `applied` are `waiting` and signed in
  again, for `held` names no sign-in. Time, a change and a new connection do not accept it, unless the host
  no longer names what stopped it and this server never gave it that.
- `held` absent stops nothing: the agent cannot say, for a reason of its own (C6-10). The server cannot
  tell which one. A host that has nothing any more is not noticed: a variable is gone once the agent
  starts again.

### C8-3. Signing in with a device code

A CLI on a host can be signed in to a person's account: the CLI prints a code, and the person types it
in on the program's own page. Nothing of it is kept here, so it is no credential: it has no value, no
assignment and no withdrawal, and signing out is done on the host.

| Method | Path | |
|---|---|---|
| POST | `/hosts/:hostId/sign-ins` | `{ program: "codex" \| "gh" }`; 201 with the sign-in |
| GET | `/hosts/:hostId/sign-ins/:id` | how it stands |
| DELETE | `/hosts/:hostId/sign-ins/:id` | gives it up |

Each answers `{ id, hostId, program, state, userCode, url, expiresAt, code, apiKey }`. `state` is `preparing`,
`waiting` (there is a `userCode`), `signed-in`, `expired` or `failed`; `code` says why it ended, else
null. `apiKey` is `{ id, name }` of the API key that started it, null when a person did. `url` is null unless the CLI printed an https address on the program's own site
(`auth.openai.com`, `github.com`).

- **A signed-in fleet administrator**, in the host's own scope, or an API key of theirs with the extra permission
  `hosts:ai-sign-in` ([MCP.md](MCP.md) §1), which signs in `codex` only. The sign-in is there **only for
  who started it**: whoever types the code in signs the host in to their account. A person also sees and ends
  what their own keys started. A key reaches only what this same key started.
- The code is in the server's memory until the sign-in is over. It is in no table, log, event or audit
  entry. The host keeps what a job prints in a file (C6-9), so the CLI runs behind a small shell script
  that prints its output encoded with random numbers of that sign-in, which reach it by standard input.
- One at a time on a host, together with the commands of `login` credentials. A second start by the
  same person, or by the same key, replaces the first. A person's start does not replace their key's: it is refused
  with `SIGN_IN_BUSY` and `details` `{ signInId, apiKey }`, and the person decides.
- It is over after 15 minutes. Its command is stopped then, when it is given up, when the host is
  deleted and when the server stops; a host that does not confirm is asked again every 10 seconds and
  at its next connection. The outcome can be read for 5 minutes.
- One person and all their keys start at most 10 in 10 minutes, on all hosts together. The next start is refused
  before the host hears of it.
- One that a key started also ends when the key may no longer do it: at once when the permission is taken back, and
  within about 10 seconds when its time ran out or the key is gone.
- One that fails, is given up or runs out leaves nothing here but its audit rows. After a restart its id is not found.
  A server that ended without stopping it leaves the command on the host until its 15 minutes are over: a code that is
  entered in that time still signs the host in, and no `host.sign-in.end` is written.

| Code | Status | |
|---|---|---|
| `SIGN_IN_NOT_FOUND` | 404 | also for somebody else's |
| `SIGN_IN_BUSY` | 409 | another person's sign-in, one of the caller's own keys' (then with `details`), or a `login` credential's command, is under way there |
| `SIGN_IN_NOT_OWN` | 409 | to an API key: a sign-in that this key did not start is under way there; for a start, a read and an end alike |
| `CREDENTIAL_PERSON_REQUIRED` | 403 | an API key without `hosts:ai-sign-in` (`details.permission` names it), or one that asks for `gh` |
| `RATE_LIMIT_EXCEEDED` | 429 | more than 10 starts in 10 minutes; `details.retryAfterSeconds` and `Retry-After` say when the next one is taken |
| `HOST_OFFLINE`, `HOST_DISABLED` | 409 | |
| `AGENT_UPDATE_REQUIRED` | 409 | the agent cannot run jobs or show what they print |
| `CREDENTIAL_HOST_DESKTOP` | 409 | a computer that a desktop app shares |
| `SIGN_IN_EXPIRED`, `SIGN_IN_CANCELLED`, `SIGN_IN_FAILED`, `COMMAND_NOT_FOUND`, `KEY_PERMISSION_GONE`, `KEY_GONE` | | not errors of a request: the `code` of a sign-in that is over. An agent's own code, such as `JOB_LIMIT`, can stand there too |

### C8-4. Codes and audit

| Code | Status | |
|---|---|---|
| `CREDENTIAL_INVALID` | 400 | `details.problems`: `{ field, code }` for each problem, without the input |
| `CREDENTIAL_NAME_TAKEN` | 409 | |
| `CREDENTIAL_PERSON_REQUIRED` | 403 | an API key without `hosts:credentials`; `details.permission` names it |
| `CREDENTIAL_VALUE_PERSON_REQUIRED` | 403 | an API key that has it, for storing or replacing a value |
| `CREDENTIAL_LIMIT` | 409 | the scope's limit, or a host's: then `details.hosts` names them. Also when a tag would take a host past it |
| `CREDENTIAL_NOT_FOUND`, `HOST_NOT_FOUND` | 404 | also for another scope's |
| `CREDENTIAL_UNREADABLE` | | not an error of a request: a credential's `code` when its value cannot be decrypted; a new value clears it |

Audit actions: `host-credential.create`, `.update`, `.replace` (a new value) and `.delete`, with the
name, kind, target, assignments, hosts and revision; `.apply` with the hosts; `.state` for each change
of a state on a host, without an actor; and `.left` (above). `host.sign-in.start` and `host.sign-in.end` have the program and
the outcome, never the code; of a key's sign-in also the key, the permission it used and, when it was given up,
`cancelledBy` (`key` or `person`).

## C9. The AIs of a scope

What workflows choose from ([`WORKFLOWS.md`](WORKFLOWS.md) §4.3). The agent has no part in it: the server sends what it chose in
the ordinary `dispatch` (C6-6).

| Route | Answer | Who |
|---|---|---|
| `GET /ais`, MCP `ais_list` | `{ ais: Ai[] }`, by `key` | members, every key |
| `GET /ais/:key/uses` | `Uses` | members, every key |
| `POST /ais` `{ key, kind, label, spec, enabled? }` | 201 `{ ai: Ai, uses: Uses }` | administrators, an admin key |
| `PUT /ais/:key` `{ label?, spec?, enabled?, confirm?, revision? }` | `{ ai: Ai }`; what is left out stays as it is, and `spec` is replaced whole. With `revision`, the one the change was made to, another one since is refused (`AI_CHANGED`) and nothing is stored; without it the last writer wins | administrators, an admin key |
| `DELETE /ais/:key?confirm=true` | `{ id, key, label, lists }` | administrators, an admin key |
| `POST /ais/:key/rested` | `{ id, key, hosts }`: on how many hosts it rested | administrators, an admin key |

```
Ai    { id, key, kind: "ai" | "list", label, enabled, spec, revision, programMissing, workflowCount, inUse, resting, createdAt, updatedAt }
      inUse: how many runs use it now, each once; 0 for a list
      resting: null | { everywhere, hosts: [{ hostId, why: "start-failed" | "turn-failed" | "judge-failed", until, runId | null }] }
               judge-failed keeps judges and agent.run away and no session: a host may be there twice, and everywhere is about sessions
spec  ai:   { program, model?, effort?, maxConcurrent? }
      list: { members: key[], minLeftPct, whenBusy: "wait" | "next", whenNone: "stop" | "wait" }
Uses  { lists: key[], workflows: [{ id, name, enabled, steps: [{ nodeId, name, othersLeft }] }] }
```

A step names one so ([`WORKFLOWS.md`](WORKFLOWS.md) §4.3):

```
session.pick              ai, aiFrom?: key[], aiByLabel?: [{ label, ai }], labelsOf?: nodeId, aiOtherThan?: nodeId, aiSameIfAlone?: boolean
agent.judge, agent.run    ai, aiFrom?: key[]
output                    ai: { id, name, list?, label, program, model, effort, revision, sameProgram, usage: "known" | "unknown", leftPct? }
                          aiPassed: [{ name, why }]
                          previousAttempts (agent.judge): each with ai?: name, next?: true (another AI was asked after it)
```

A workflow's answer (`GET`, `POST`, `PUT`, import) has `warnings?: [{ nodeId, name, code: "AI_UNKNOWN" | "AI_STEP_UNSUPPORTED" }]`, absent
when there is nothing to say.

Codes: `AI_UNKNOWN` (404), `AI_INVALID` (400, `details.problems: [{ field, code }]`), `AI_KEY_IMMUTABLE` (400), `AI_KEY_TAKEN`,
`AI_LIMIT`, `AI_CHANGED` (409: it has another `revision` than the change was made to, or somebody else keeps changing it) and `AI_IN_USE` (409, `details.uses`).

---

## C10. AI CLIs on hosts

A fleet administrator says which AI CLIs the hosts of a scope have from pdmux: Claude Code (`claude`),
Codex (`codex`) and opencode (`opencode`), each in one exact version, assigned to
tags and hosts. Where the files come from and how they are checked is code of the server
(`apps/api/src/ai-cli-installs/ai-cli-recipes.ts`), not something a request can say. Gemini CLI is not offered,
because its self-update cannot be turned off for an agent that is not root; one that a person installed is
used as before.

| Route | |
|---|---|
| `GET /ai-cli-installs` | `{ installs, removing }` |
| `POST /ai-cli-installs/preview` | `{ programId, version, targets }` → what `PUT` would do, checked in the same way. Nothing is stored |
| `PUT /ai-cli-installs/:programId` | `{ version, targets }` → the install. Creates or replaces |
| `DELETE /ai-cli-installs/:programId` | → `{ programId }`. The hosts remove it |
| `POST /ai-cli-installs/:programId/apply` | `{ hostId? }` → `{ programId, hosts }`. Starts the tries over |

```
install  { programId, version, checkedBy, revision, files: [ { platform, size } ], targets, hosts, createdAt, updatedAt }
removing { programId, hosts }              // no version is set any more, and these have not confirmed
preview  { version, checkedBy, files: [ { platform, size, unpackedSize } ], hosts: [ { hostId, label, by } ] }
target   { tag } | { hostId }              // 16 at most
host     { hostId, label, by, state, code, version, inUse, tries, nextTryAt, changedAt, signedIn? }
```

- ⚠ **A version and where it goes, and nothing else.** An unknown field is refused, so no request can
  name a script, an address, a command or a hash.
- **`version`** is three numbers: no `latest`, no range, no prerelease. Claude Code from 2.1.118, Codex
  from 0.145.0, and opencode 1.x from 1.19.0. ⚠ A lower one updates itself or a CLI that a person
  installed, or has no list of hashes (`docs/AGENT_GO.md`). The server and the agent both refuse it.
- **Reading** is open to everybody who sees the hosts, API keys and the MCP tool `ai_programs_list`
  included. **Writing** takes a signed-in fleet administrator, or an admin API key of theirs with the extra
  permission `hosts:ai-cli` ([MCP.md](MCP.md) §1); any other key is refused.
- **One version of a CLI in a scope.** A host that is named and also has a tag gets it once; `by` then
  says `host`. A host tagged later becomes one it goes to, without another request.
- A computer that a desktop app shares receives none, and the desktop app has no such routes.
- `by` is null for a host it is being removed from. `version` is what the host uses now, which may be
  the version before. `state` is as in C6-11, and an open string.
- A scope's own AI program with the same id and another command stands in the way
  (`AI_CLI_COMMAND_REPLACED`): its workflows would start that one.

### C10-1. How a version is checked

The vendor is asked when a version is checked or saved, and nothing is stored unless it verifies. An answer
that verified is kept in memory for 10 minutes for that CLI and version, so a check and the save after it ask
once. Checks (`preview`) of one person run one after another.

| CLI | From | `checkedBy` | Checked |
|---|---|---|---|
| Claude Code | `downloads.claude.ai` | `signature` | the OpenPGP signature on the manifest, with the vendor's key kept in the code, and the version inside it |
| opencode | `registry.npmjs.org` | `registry` | the registry's signature on name, version and SHA-512, with npm's key kept in the code. It says what npm was given, not who gave it |
| Codex | `releases.openai.com` | `digest` | two lists of the vendor's agree on the SHA-256. ⚠ Nothing is signed |

- Only these hosts are asked, over HTTPS; a redirect is refused; an answer has 10 seconds and 2 MiB.
- ⚠ **What was verified is pinned.** Each host compares its download with the hash stored here. A file
  that no longer matches fails with `AI_CLI_DIGEST` and stays so. Saving the same version again, to
  change where it goes, asks nobody and keeps the hashes and the `revision`.
- `size` and `unpackedSize` are not signed, except Claude Code's. They limit a download; the hash decides.

### C10-2. Delivery

- **When.** A host is sent its whole list (C6-11), an empty one too, after each connection and whenever
  a version, an assignment or its tags change. ⚠ Where a change reaches several connected hosts, each is
  told at a random moment within 30 seconds, so that they do not all download at once. A single host is
  told at once, and so is one that connects.
- **Which answer counts.** Every one to the last list of the present connection.
- **A try** is counted when the host says that the download began (`downloading`), or that the install
  failed, once for a list. After a failure the next comes 1, 5 and 30 minutes and 2 hours later, and after
  five there is no more until another version or `apply`. ⚠ A new connection does not start them over, and a
  download that it cuts off was a try. Meanwhile the item stays in the list with `hold`, so the host keeps
  the version it has.
- **Waiting is no try and has no end**: for another CLI's download, or for sessions to end (`inUse`).
- `AI_CLI_DIGEST` and `AI_CLI_PLATFORM` are not tried again by themselves.
- A host that does not finish an install within two hours of its download has failed with
  `AI_CLI_NO_ANSWER`. So has one that says nothing of a list for a minute; that is not counted as a try, and
  the list is sent again at its next connection.
- **Removing** is the same list without the CLI. The row stays `removing` until the host no longer names
  it; `inUse` says how many processes still run it.
- An agent without `hello.aiClis` is sent nothing, and its hosts show `AGENT_UPDATE_REQUIRED`.
- The event `host.ai-clis-changed` says that a state on a host changed, with the host's id alone. It also
  says that an AI CLI there was signed in or out (C10-4).

### C10-3. Codes and audit

| Code | Status | |
|---|---|---|
| `AI_CLI_INVALID` | 400 | `details.problems`: `{ field, code }`, with `AI_CLI_VERSION_INVALID`, `AI_CLI_VERSION_TOO_OLD`, `AI_CLI_VERSION_UNSUPPORTED`, `AI_CLI_TARGETS_INVALID`, `AI_CLI_TARGETS_TOO_MANY` or `AI_CLI_HOST_DESKTOP` |
| `AI_CLI_VERSION_UNKNOWN` | 400 | the vendor has no such version |
| `AI_CLI_NOT_VERIFIED` | 502 | `details.reason` says which check failed. Nothing was stored |
| `AI_CLI_SOURCE_UNREACHABLE` | 502 | the vendor did not answer |
| `AI_CLI_UNKNOWN` | 404 | not one of the four |
| `AI_CLI_NOT_SET`, `HOST_NOT_FOUND` | 404 | also for another scope's |
| `AI_CLI_COMMAND_REPLACED` | 409 | |
| `AI_CLI_CHANGED` | 409 | somebody else saved another version meanwhile |
| `AI_CLI_PERSON_REQUIRED` | 403 | an API key without the extra permission `hosts:ai-cli` ([MCP.md](MCP.md) §1); `details.permission` names it |
| `AI_CLI_UNAVAILABLE` | 404 | in the desktop app |

Audit actions: `ai-cli.set` (the version `before` and `after`, `checkedBy`, the revision, targets and
hosts), `ai-cli.remove`, `ai-cli.apply`, and `ai-cli.state` when one was installed, failed or was
removed on a host, without an actor.

### C10-4. Whether it is signed in

A workflow's `session.pick` passes over a host whose set CLI is not signed in (`docs/WORKFLOWS.md` §3), so
the server asks: `claude auth status` and `codex login status`, at each connection, after an install, after a
sign-in or sign-out by pdmux, and at most once a minute while a pick wants to know.

- `GET /ai-cli-installs` says the last answer as `signedIn` of a host: true, false, or null for unknown. Reading
  it asks no host.
- ⚠ **Yes, no or unknown, in memory, and nothing else.** The CLIs print the account with it. That is not read,
  stored, logged or sent on.
- **Unknown keeps the host in use**: opencode, a CLI that did not answer, and Codex on a host
  that is given `CODEX_API_KEY` or `OPENAI_API_KEY`, which Codex does not count as a sign-in.
- ⚠ A sign-in that only a person's shell knows, a variable in a profile for instance, is not seen: the CLI is
  asked without that shell and says no.
- **After an install** a `login` credential for that CLI that failed is tried at once with all its tries. One
  that was applied is given again only if the CLI then says it is not signed in, and once.
- Nothing pdmux runs approves the hooks that Codex asks about. That is a person's.

## C11. What an extra permission of an API key opens to people's data

Conversations, team shares, sign-up approvals, the teams of an organization and invitations to it are a signed-in person's. A server
administrator can open each to one of their own API keys for a time ([MCP.md](MCP.md) §1). The permission lifts only
the refusal of a key.

### C11-1. Conversations (`conversations:use`)

- The eight `/conversations` addresses take a key of the write tier or above. Without the permission:
  `API_KEY_FORBIDDEN` (403) with `details.reason: "surface"` and `details.permission`.
- The key's scope is the organization it was made in, or `personal:<its person>`. A conversation of any other
  scope is `CONVERSATION_NOT_FOUND` (404), also one whose host the key does not reach.
- `requestedByName` of a dispatch a key asked for is `Name (API key <name>)`.

### C11-2. Team shares (`teams:share`)

- `GET /shares`, `GET /shares/mine`, `GET /shares/resources`, `POST /shares`, `PATCH` and `DELETE /shares/:shareId`
  take a key of the write tier or above. Without the permission: `TEAM_SHARING_DISABLED` (404) with
  `details.permission`, as for any key before. `GET /shares/sessions` takes no key.
- A key reaches the shares its person made from the scope the key was made in. Any other share is `SHARE_NOT_FOUND`,
  and a resource outside that scope `HOST_NOT_FOUND` or `WORKFLOW_NOT_FOUND`.
- For a key, `GET /shares/resources` also has `teams: [{ id, name }]`, and `canManage` of `GET /shares` is false.
- Audit rows of what a key did have `apiKey: { id, name }` and `permission: { id, name }` in their metadata.

### C11-3. Sign-up approval (`users:approve`)

- `POST /people/approvals` `{ userId, confirm? }` takes an API key of the admin tier only. Any other field is
  `VALIDATION_ERROR` (400). A person's session is `API_KEY_REQUIRED` (403): they use the admin Users page.
- The answer is `{ userId, name, email, emailVerified, createdAt, approved }`. Without `confirm: true`, `approved` is
  false and nothing changed. The MCP tool `user_approve` takes the same arguments and answers the same.
- Refusals: without the permission `API_KEY_FORBIDDEN` (403) with `details.permission`; a key made in an organization
  `API_KEY_FORBIDDEN` with `details.reason: "organization"`; `USER_NOT_FOUND` (404); `USER_NOT_PENDING` (409);
  `USER_APPROVAL_PERSON_ONLY` (409) for another role or a banned account; `USER_CHANGED` (409) when the role or the
  ban changed while it was being approved, with nothing done: ask again; `PEOPLE_UNAVAILABLE` (404) in the desktop app.
- The write is one update of `signupApproved`, only while the account still waits with the role it was read with and is
  not banned. Of two calls at once one approves and records, the other is `USER_NOT_PENDING`.

### C11-4. Teams of an organization (`teams:manage`)

- `GET /people/organizations`, `POST /people/teams` and `PATCH /people/teams/:teamId/members` take a personal API key of the
  admin tier and nothing else. A signed-in person gets `API_KEY_REQUIRED` (403); a key without the permission
  `API_KEY_FORBIDDEN` (403) with `details.permission`. With teams switched off, and in the desktop app, the two changes answer `TEAMS_DISABLED` (404).
- `GET /people/organizations` answers `{ organizations: [...] }`. For a key made in an organization that is the one entry
  `{ id, name, myRoles, keyWorksHere: true, teamsOn, mayManageTeams, people: [{ userId, name, email, roles }], peopleTotal,
  teams: [{ id, name, members: [{ userId, manager }], membersTotal }], teamsTotal, waitingInvitations: [{ email, roles, expiresAt }] }`,
  with at most 500 entries in each list. For any other key each entry is `{ id, name, myRoles, keyWorksHere: false }`.
  `waitingInvitations` is empty for a role that may not invite. ⚠ An invitation never has its id, which is what it is accepted with.
- `POST /people/teams` `{ name, confirm }` answers 201 `{ team: { id, name } }`.
- `PATCH /people/teams/:teamId/members` `{ add?, remove?, confirm }` takes 1 to 20 user ids together and answers
  `{ team, results: [{ userId, name, outcome, code? }] }`, removals first. `outcome` is `added`, `already-in-team`, `removed`,
  `not-in-team`, `refused` or `failed`; the last two have a `code`. The status is 200 also when some were refused.
  `manager: true` marks somebody removed who had been named the team's manager while the call ran. The key is read again
  before each change: one deleted, switched off or expired meanwhile changes nobody more (`UNAUTHORIZED`).
- Without `confirm: true` both answer `TEAM_CONFIRMATION_REQUIRED` (400) and change nothing. `details.plan` of the second is
  `{ team, people, opens, ends, sharingOn }`; `opens` and `ends` are `{ hosts, sessions, workflows, typing, running }`, counts only.
- A field that is not listed here is refused (`VALIDATION_ERROR`, 400).
- Audit rows: `team.member_add`, `team.member_remove` and `team.member_leave` as for a person, with the key and the
  permission; `team.create`, and beside it `key.permission.used`, which names the permission.

### C11-5. Invitations to an organization (`organizations:invite`)

- `POST /people/invitations` `{ email, confirm }` takes a personal API key of the admin tier, made in the organization. Who is
  refused and how is as in C11-4; with organizations switched off, and in the desktop app, it answers `ORGANIZATIONS_DISABLED` (404).
  `GET /people/organizations` takes a key with either permission; its refusal names both, in `details.permissions`.
- The key is read again before the invitation is made: one deleted, switched off or expired meanwhile makes none
  (`UNAUTHORIZED`).
- It answers 201 `{ invitation: { email, role: "member", organization: { id, name }, expiresAt, permissionEndsAt }, mail }`. `mail` is
  `accepted` when the mail server took the message and `not-confirmed` when it has not answered within 15 seconds. ⚠ No answer has the
  invitation's id or link: whoever has it can accept.
- Any other field, `role`, `teamId` and `resend` included, is refused (`VALIDATION_ERROR`, 400). The role is always `member`.
- Without `confirm: true` it answers `INVITE_CONFIRMATION_REQUIRED` (400) and makes nothing. `details.plan` is
  `{ email, name, emailVerified, organization, role, hosts, hours, permissionEndsAt, says }`.
- Refusals: `INVITE_NO_ACCOUNT` (404), `INVITE_NOT_APPROVED`, `INVITE_BANNED`, `USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION`,
  `USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION`, `INVITE_MAIL_NOT_SET`, `INVITE_LIMIT` (all 409), `INVITE_HOURLY_LIMIT` (429, with the
  time of the next one in `details.again`), `ORGANIZATION_FORBIDDEN` (403). `INVITE_MAIL_FAILED` (502): the mail server refused the
  message and the invitation was cancelled.
- An invitation of a key is accepted only by the account it was made for, and only while the permission it was made with lasts.
  After that, accepting answers `INVITATION_NOT_FOUND` as for one that ended. A permission given again is another one.
  This holds however the account signs in, with a cookie or with a session token.
- `USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION` is about an invitation that a person made or that can still be accepted. One of a
  key that can no longer be accepted is cancelled when a person or a key invites the address again. When a person who may invite
  sends `resend: true` to `/api/auth/organization/invite-member`, whatever a key made for that address is cancelled and a new one is made.
  ⚠ The cancelling comes before Better Auth judges the rest of that request: a request it then refuses can leave the person
  without a link that works. Inviting again repairs it.
- Audit rows: `organization.invite` as for a person, with the key, and `key.permission.used` with the
  permission, the address, the account and what became of the mail. A mail that fails after the answer said `not-confirmed` leaves
  a second such row with `mail: "failed"`, and the invitation is cancelled.
  Each invitation of a key that is cancelled because its address is invited again leaves `organization.invite_cancel`, with who
  invited and the address.

## C12. Secret requests

An AI asks for a secret value with the MCP tool `secret_request` ([MCP.md](MCP.md) §12) and gets no answer with it. The person whose key
asked opens `<pdmux>/secret-requests/<id>`, signed in, and enters it. The shapes, the limits and what the page and the server
judge alike are in `@pdmux/core`, `secret-requests.ts`.

⚠ **Where a value is used, it may be read.** A host credential lies on its hosts: whoever can run commands on one, an AI too, can read it there.
What a server answers over an HTTP connection has the stored header values taken out ([WORKFLOWS.md](WORKFLOWS.md) §3.3). What that does not cover is accepted:

- **A whole value can be guessed.** Who can write text that a server returns, and reads the answer, sees whether a complete guess was hidden, and
  many guesses fit in one answer. A random token cannot be found that way; a weak password can. A part of a value is never confirmed. A password, a
  cookie and a named value are looked for alone, so each has to be hard to guess by itself.
  Which parts are left: [WORKFLOWS.md](WORKFLOWS.md) §3.3. How long a value is can show as well.
- **A value that the server changes is not found**: other letter case, HTML entities, compression, encryption, a hash, another
  encoding than base64, percent and JSON escapes, letters put in between, or only a part of it, also where the server ends its answer within it.
- **A value that looks like a date (`2022-11-28`) or a media type (`text/plain`) stays visible**, whichever header it is in, and so does one of fewer than 8 characters.
- **The user name of a `Basic` value stays visible where it stands alone**, an email address too: answers name people. So does a part made of
  ordinary words that nothing calls a secret, for example a passphrase in a cookie `remember`.
- **A secret in a cookie that has the name of an attribute** (`Path`, `Domain`, `Expires` and the like) **stays visible where it stands alone.**
- **A part of a `User-Agent` stays visible where it stands alone.**

⚠ **Who entered a header's value decides how it is looked for.** The server keeps with it, inside the encrypted text, the id of the API key that did;
no answer has it. Without one it is a person's, as is everything stored before this. A key's owner chooses its value and reads the answers, so
a value of theirs that overlaps a person's must not show where that begins or ends: the persons' values are hidden first, as if there were no others, and a key's
only where it stands whole between them. A key enters no value beside another key's (`CONNECTION_HEADER_OTHER_KEY`, 409). Persons' values are
hidden together, one person's with another's. An older server reads the values and leaves out who entered them; a connection
that is edited there has only persons' values afterwards.

⚠ **The link gives no right.** It holds the request's number and nothing else; the right comes from who is signed in.
⚠ **No answer has the value**, its length or a part of it, and no error, log line or audit row does. The one thing an answer ever shows is
what the server itself made for the person, once (`workflow-webhook`, C12-1).

| Route | Body | Answers |
|---|---|---|
| `GET /secret-requests/:id` | | `SecretRequestView`: `id`, `kind`, `state`, `address`, `addressCheck`, `target`, `replaces`, `fields`, `detail`, `digest`, `requestedBy`, `organization`, `createdAt`, `expiresAt`, `endedAt` |
| `POST /secret-requests/:id/value` | JSON `{ values, digest, addressConfirmed? }` | 200 `SecretRequestStored`: `id`, `state: "stored"`, `replaced`, `storedAt`, and once `webhook` (C12-1) |
| `POST /secret-requests/:id/choices` | JSON `{ values }` | 200 `SecretRequestChoices`, for a kind whose other values are picked with the first (C12-1); the refusals of `value` |

All answer with `Cache-Control: no-store`, their refusals included.

- **Who.** Only the person whose key asked, signed in on the web as themselves. Not signed in is `AUTH_REQUIRED` (401). An API key,
  the phone app's session and an administrator who opened somebody else's account are `SECRET_REQUEST_PERSON_REQUIRED` (403),
  whichever request they name. Anybody else gets `SECRET_REQUEST_NOT_FOUND` (404), as for a request that does not exist. The
  person must be able to change the fleet of the request's organization at that moment (`FLEET_ADMIN_REQUIRED`, 403), for reading
  too. The organization they have open does not matter.
- **`state`** is `waiting`, `stored`, `expired`, `replaced`, `address-changed`, `target-gone` or `key-unusable`. Only `waiting`
  takes a value. The view of an ended request still says what it was for.
- **`address`** is where the value goes, in full, as it was when the AI asked. It is null for a kind whose address is a secret too, and for one that goes to no
  address (C12-1).
  Names are text that others wrote: show them as plain text, and the address as the largest thing on the page.
- **`addressCheck`** is `official`, `not-official` (it says GitHub or Jira Cloud and the address is another one) or `unknown`. With
  `not-official` the value is taken only with `addressConfirmed: true`. The AI chooses a connection's kind, so the service's own address is `official`
  for every kind. With `unknown` and an `address` the page says that it cannot tell whose server it is.
- **The header.** At GitHub's API and at Jira Cloud, judged by the address, only `Authorization` can be asked for (`SECRET_HEADER_REFUSED`, 400,
  to the AI): there a token has no other place, and a server may repeat another header in its answers. At any other address the page
  names a header that is not `Authorization` beside the address, not only in the details.
- **`digest`** stands for what the page shows of where the value goes and what becomes of it: `address`, `addressCheck`, `target`, `replaces`, `fields`
  and `detail`. The page sends back the one it showed. When any of that is different by then, nothing is stored and nothing is sent anywhere:
  `SECRET_REQUEST_CHANGED` (409). It is judged when the value arrives and again where it is written, under the same lock. The request still
  waits: the page reads it again, says that it changed, empties the field and takes back the confirmation. Nothing secret goes into the digest.
- **`values`** has one text for each entry of `fields`, by its `name`, and nothing else. `http-connection-header` has the one field
  `value`. White space around it is dropped, and with `detail.format: "bearer"` the server writes `Bearer ` in front unless it is there.
- **One value, once.** Of two at the same time one is stored. A refused value ends nothing: the person corrects it and sends it again.

| Refusal of `POST` | Status | |
|---|---|---|
| `SECRET_REQUEST_CLOSED` | 409 | the request takes no value any more; `details.state` says why, in the words of `state` |
| `SECRET_REQUEST_CHANGED` | 409 | the request is not as `digest` had it |
| `SECRET_REQUEST_ADDRESS_UNCONFIRMED` | 409 | `addressCheck` is `not-official` and `addressConfirmed` was not `true` |
| `SECRET_VALUE_INVALID` | 400 | `details` `{ field, problem }`; `problem` is `empty`, `line-break`, `characters` (a header cannot carry them), `too-long` or `too-short` |
| `VALIDATION_ERROR` | 400 | not JSON, or not this body |
| `CONNECTION_INVALID` | 400 | the connection cannot take the header, for example because it has 16 others |

A kind may add refusals of its own, listed with it below. After each of them the request still waits.

The desktop app has none of this: all answer `SECRET_REQUESTS_UNAVAILABLE` (404).

### C12-1. Cloudflare, host credentials and a workflow's webhook

| `kind` | `address` | `fields` | `detail` |
|---|---|---|---|
| `cloudflare-token` | Cloudflare's API, `official` | `apiToken`, `zoneId`, `baseDomain`, `accessPolicyId` | `connection`: the zone, base domain and policy connected now, or null |
| `host-credential` | null | `value` | `credential`: `kind`, `target`, `targets`, `replaceExisting`; `hosts`: `hostId`, `label`, `outcome`, `full` |
| `workflow-webhook` | null | none | `workflow`: `enabled` and `signature`, or null |

**`cloudflare-token`: the person chooses.** Of its fields only `apiToken` is a secret. The page asks for it first and sends it to
`POST /secret-requests/:id/choices` as `{ values: { apiToken } }`. That stores nothing, may be sent again, and answers
`SecretRequestChoices`: `zones` and `policies`, by `id`, `name` and `accountId`. The page then offers the zones, the policies of the
chosen zone's `accountId`, and a base domain that is the zone's name or ends with `.` and that name. `POST …/value` takes all four.
The page keeps the token in the open form alone: not in its address, not in the browser's storage.

- Both routes ask Cloudflare. `CLOUDFLARE_REQUEST_FAILED` (502: it refused the token), `CLOUDFLARE_UNAVAILABLE` (502),
  `CLOUDFLARE_ZONE_INVALID`, `CLOUDFLARE_DOMAIN_INVALID` and `CLOUDFLARE_POLICY_INVALID` (400) end nothing.
- `CLOUDFLARE_IN_USE` (409) while a service is exposed over the present connection, as in the settings; also when the AI asks.
- `target-gone` once a connection was made or removed since the AI asked.

**`host-credential`: the hosts are the address.** The page shows every host of `detail.hosts` by `label` as large as it would an
address, and what becomes of the value there: `deliver`, `overridden` (another one assigned to that very host wins) or `conflict`
(another one is for the same place, so neither is sent). With a tag among `targets` it says that a host given the tag later receives
the value too; with `replaceExisting` that a file already there is overwritten. The value may have several lines and is stored
as it is, white space and last line break included, so the field is no one-line input.

- The key needs the extra permission `hosts:credentials` ([MCP.md](MCP.md) §1) when it asks and until the value is stored. Taken back
  or run out, the request is `key-unusable`.
- `address-changed` once a host that was not among them when the AI asked would receive the value, or files may be overwritten that
  were not to be. Fewer hosts end nothing, but the page has to show them (`SECRET_REQUEST_CHANGED`). `target-gone` once the credential was deleted, or a new one's name was taken, a host
  it names is gone or the scope has no room for it.
- The key chose the hosts, so what a key may not do is refused although a person enters the value: `VM_PROVIDER_UNCONFIRMED` (409).
  `CREDENTIAL_LIMIT` (409) when a host is full.
- The hosts are held between the last look at them and the writing by a lock of the API process, as for every change of host credentials: one API
  process per database.
- `SECRET_VALUE_INVALID` has the `problem` `too-short` here: fewer than 8 characters without the white space around them.

**`workflow-webhook`: nothing is entered, and the person is shown something.** The page has a button instead of a field. It says that
the old address (`replaces`) stops at once and that the new one is shown a single time. With `workflow.signature` false it says that whoever has the address can start the workflow. The press is `POST …/value` with
`{ values: {} }`; only then the address is made. The answer has `webhook`: `url`, a path that the page puts behind its own origin,
and `secret`, the signing key, or null when the trigger asks for no signature.

- ⚠ **That answer is the only one with them.** They are not in the view, the status, an error, a log line of the request or the audit log, and the
  server keeps the address as a hash and the secret encrypted. (A delivery later has the address in its path: [WORKFLOWS.md](WORKFLOWS.md) §7.) The page keeps them on the screen until the person leaves, never in
  its address or the browser's storage, and warns before they leave. It turns the button off with the first press; a refusal of a second
  one must not take the place of what is shown.
- **Pressed twice**, one address is made. The other press is `SECRET_REQUEST_CLOSED` with `state: "stored"`, and the address
  that was shown goes on working.
- **An answer that was lost** cannot be had again: the old address has stopped and nobody knows the new one. For a request
  that is `stored`, the page therefore says that an address was made and shown once, and links to the workflow (`target.id`), where a
  new one is made; or the AI asks again. Either ends the one that nobody saw.
- `target-gone` once the workflow was deleted or starts from something else; `address-changed` once somebody made another address,
  so a press never ends one that is newer than the request.
- What is sent to the new address does not count as started by the key (`webhookKeyId`): the key never had it.

### C12-2. Items that the value makes, or whose secret it replaces

`notification-target` and `vm-provider` have `detail.action`. With `create` the settings wait in the request, and the item is made
when the value is stored: until then `target.id` is null and the item is in no list. With `replace` the item is there, and only its
secret is written. The page says which of the two it is. After `stored`, `target.id` is the item's in both cases.

**`notification-target`.** `detail` is `{ kind, action, channel, addressHidden, target }`; `target` is `{ enabled, settings }`, the
settings that are not secret, or null once it is gone. `fields` are the secret settings of the channel by their names, such as
`botToken`, `token` and `userKey`, or `url` and `signingSecret`: there may be two, and each is needed.

- **`address` is null when it is a secret itself.** The page then shows the channel's name as the largest thing, in place of the
  address, and says why: `addressHidden: "entered"`, the address is what the person is about to enter, so only they can say
  whether it is right (Slack, Discord, Teams, a webhook's `url`); `"stored"`, the address is stored as a secret and stays as it is,
  and the value is used for what is sent there (a webhook's `signingSecret` alone).
- For Telegram and Pushover `address` is the service's API as this server reaches it, for ntfy the target's server.
- **The targets are the whole server's**, whatever `organization` says, and the person must be a server administrator at every
  step: `ADMIN_REQUIRED` (403), for reading too. The state of a request whose person is none any more is `key-unusable`.
- `SECRET_VALUE_INVALID` also has `problem` `not-url` and `private-address` (an address inside the network, written as a number,
  whose host is not in `NOTIFY_PRIVATE_HOSTS`).
- `address-changed` also stands for a webhook's stored `url` that was written again while its `signingSecret` was asked for.

| Refusal of its own | Status | |
|---|---|---|
| `TARGET_NAME_TAKEN` | 409 | with `create`: a target of that name was made meanwhile |
| `TARGET_SECRET_REQUIRED` | 400 | another secret was stored beside a webhook's `url` after the AI asked for the `url` alone; the AI has to ask again |

**`vm-provider`.** `detail` is `{ kind, action, confirmed, provider }`; `provider` has the platform, the token's id, the
fingerprint of the trusted CA, the address new machines report to and the defaults, or is null once it is gone. The one field is
`tokenSecret`, without the token's id.

- ⚠ **Storing tries the secret at `address` first**, as saving it in the settings does, and nothing is sent there before. This may
  take 15 seconds, so the page shows that it is working. The page says beforehand that the secret will be sent there to try it.
- When the provider refuses, nothing is stored and the request still waits: the page says what was wrong and lets the person
  enter the secret again.
- **`confirmed: false`**: once stored, new machines of the provider do not receive host credentials until an administrator opens
  it in the settings and saves it (`VM_PROVIDER_UNCONFIRMED`). This is so for every new one, because an AI wrote its settings. A
  provider that was confirmed stays so when its secret is replaced. The page says this after storing.
- `address-changed` also stands for another CA and another token id.
- A request takes a CA text with one certificate (`VM_PROVIDER_CA_SINGLE`, 400, to the AI): each one in it would be trusted, and the page shows one fingerprint.

| Refusal of its own | Status | |
|---|---|---|
| `VM_PROVIDER_AUTH_FAILED`, `VM_PROVIDER_FORBIDDEN`, `VM_PROVIDER_REQUEST_FAILED` | 502 | the provider answered and refused |
| `VM_PROVIDER_UNAVAILABLE`, `VM_PROVIDER_TIMEOUT`, `VM_PROVIDER_TLS_FAILED` | 502 | the provider was not reached, or its certificate is not the trusted one |
| `VM_PROVIDER_ADDRESS_PRIVATE` | 403 | the address is inside the server's network, and the person who asked for it is no server administrator |
| `VM_PROVIDER_NAME_TAKEN` | 409 | with `create`: a provider of that name was made meanwhile |
