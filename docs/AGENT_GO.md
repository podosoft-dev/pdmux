# The host agent (Go)

The agent is a single Go module under `agent/`, and what it produces is **one static
binary**. The target machine needs no language runtime, no compiler and no package
manager — that is the only reason installation can be one line of `curl … | sh`, and
every decision in this document leans towards protecting that property.

The code is authoritative. This document records **what lives where, and what is
hand-written versus generated**.

---

## 1. The module

```
module github.com/podosoft-dev/pdmux/agent
go 1.26.5
```

The main dependencies are:

| Module | Used for |
|---|---|
| `github.com/coder/websocket` | the single outbound socket to the server |
| `github.com/creack/pty` | a real PTY. Why the `script(1)` fallback and its limits (§5) are gone |
| `github.com/santhosh-tekuri/jsonschema/v6` | validating frames against the embedded contract |
| `golang.org/x/text` | UTF-8 boundary handling for terminal output |
| `github.com/UserExistsError/conpty` | Windows native pseudoconsole |
| `ultraviolet`, plus a copy of `charmbracelet/x/vt` in `internal/vt` | native-session screen state and Unicode cells; the copy adds soft-wrap tracking and resize reflow (`internal/vt/UPSTREAM.md`) |
| `github.com/Microsoft/go-winio` | private Windows named-pipe IPC |
| `golang.org/x/term` and `x/sys` | interactive attachment and OS IPC permissions |

Built with **`CGO_ENABLED=0`**. Turning cgo on links against the build machine's libc, and
at that moment the promise of "no assumptions about the target" is broken.

Builds, versions and reproducibility live in [`VERSIONING.md`](VERSIONING.md).

### Host resource measurements

On Linux, CPU utilization comes from `/proc/stat` deltas between heartbeat passes.
On macOS, the agent uses the second CPU-only sample from
`/usr/sbin/iostat -d -C -n 0 -c 2 -w 1`: the first row is the average since boot,
while the second measures the current one-second interval. This bounded subprocess
adds about one second to the resource collector's wall time, runs alongside the other
heartbeat collectors, and adds no dependency. A failed reading stays unknown; the
separately reported one-minute load average is not a utilization percentage.

macOS disk usage is total space minus available space from `df -Pk`. APFS shares
free space across volumes, so the root volume's own `Used` column omits user data.
Linux retains per-filesystem `Used` accounting. Memory and swap keep their existing
OS readers. Live percentages follow the configured heartbeat interval (five seconds
by default); stored history samples and chart refreshes have separate cadences.

---

## 2. Layout

Folder transfers advertise `files-transfer-v1` and keep private per-entry journals in the agent
account's home. Startup/hourly cleanup runs even offline and removes only owned temporary files;
committed destinations survive cancel/expiry. See [`FILE-TRANSFERS.md`](FILE-TRANSFERS.md).

```
agent/
├── cmd/pdmux-agent/        wiring only — main.go (signals, dependencies), daemon.go (the CLI↔runtime seam)
└── internal/
    ├── cli/                the command surface: run · install · doctor · verify, argument parsing, exit codes
    ├── config/             resolving configuration — flags > environment > file
    ├── agent/              the daemon: one connection, two timers, whatever the server asks for
    ├── net/                outbound WebSocket client with jittered backoff
    ├── protocol/           the Go side of the contract — structs, validation, defaults (some generated, §3)
    ├── semver/             a replica of what `packages/protocol/src/semver.ts` does
    ├── collect/            heartbeat: CPU/memory/swap/disk · sessions · service probes · diagnostics
    ├── usage/              coding-CLI usage — the provider plugin seam
    ├── git/                read-only snapshots · commits · diffs · the detail ledger
    ├── fs/                 home-confined access · durable staged transfers · expiry cleanup
    ├── term/               PTY ownership · target resolution · output coalescing and caps
    ├── aicli/              the AI CLIs pdmux installs here, each in one version
    ├── credential/         what the server gave this host to sign in with
    ├── mask/               hiding known values in a stream of text
    ├── jobs/               commands that outlive the agent: the supervisor, its log, ending a process tree
    ├── session/            detached native engine · VT state · viewports · authenticated local IPC
    ├── update/             remote update: verify→commit, the probation marker, self-refusal
    ├── state/              resolving the state directory (system=/var/lib, user=~/.local/state)
    ├── log/                one-line structured logging + **secret masking**
    └── sys/                running child processes — a timeout is a required argument, not an option
```

A few of these placements are worth keeping the reason for.

- **`session` owns persistent programs independently of `agent`.** Native sessions
  survive a network-agent replacement and coexist with unchanged tmux sessions.
  See [Native sessions](NATIVE-SESSIONS.md) for the CLI, limits and compatibility.

- **`cmd/` holds no decisions.** Every judgement lives in `internal/cli`, so there is
  nothing to mock. And the daemon is started from exactly one place, `daemon.go`, so a CLI
  spec cannot accidentally start a daemon.
- **`update` runs before the dial.** `daemon.go` constructs the engine and calls
  `Startup()` to read the probation marker first — because the entire value of that marker
  is a **judgement on the host's own clock, with the server not involved**. A build that
  panics at start-up or is refused forever has nobody to report to.
  `Watch()` starts right after it and keeps the deadline while the process runs (below).
- **`log` owns masking.** Tokens appear in the connection URL, the configuration file, the
  installer's output and reconnect messages. A rule that says "do not log the token" is one
  format string away from leaving a live credential in journald for weeks. Register it once
  and callers have nothing to remember.
- **In `sys`, a timeout is a required argument.** Collectors run on **a machine somebody is
  working on**. A hung `tmux` or a repository on a stalled NFS mount may cost that pass one
  result; it must never hold up the whole loop.

---

## 3. Generated versus hand-written

**The contract's source of truth is TypeScript** — the zod in
`packages/protocol/src/index.ts`. Go cannot run zod, so it uses structs, but they **must
not become a second opinion.** Disagreement throws nothing: one field becomes `0` instead
of `null`, and a host that failed to measure reads as "fine, idle" on its card. Silence is
the failure mode, so the checking has to be mechanical.

| File | Owner | Contents |
|---|---|---|
| `internal/protocol/types.go` | **hand** | frame structs. No `omitempty` (except the two genuinely optional fields) |
| `internal/protocol/validate.go` | **hand** | validation against the embedded schema. Inbound failure = discard (not fatal); outbound is validated too (terminal frames exempt) |
| `internal/protocol/envelope.go` | **hand** | envelope discrimination and encoding |
| `internal/protocol/gen/main.go` | **hand** | the generator that produces the three below |
| `internal/protocol/schema/protocol.schema.json` | **generated** | zod→JSON Schema, mirrored into this package for `go:embed` |
| `internal/protocol/consts_gen.go` | **generated** | constants the schema cannot express (`x-api-key`, `/agent/ws`, `PROTOCOL_VERSION`, `MIN_SUPPORTED_AGENT`, diff caps) |
| `internal/protocol/defaults_gen.go` | **generated** | a seeder that fills the contract's defaults **recursively**, plus `UnmarshalJSON` |
| `internal/protocol/schema_hash.go` | **generated** | a sha256 pin of `packages/protocol/schema/*.json` |

Generated files start with `// Code generated by internal/protocol/gen. DO NOT EDIT.`

**Why mirror instead of using a relative path**: the agent runs on somebody else's machine.
There is no `packages/protocol` there. The conformance corpus is the opposite case — it is
**test-only data**, so it is not copied and the tests read it relatively.

**Why the defaults are not hand-written**: zod fills a default into every key that arrives
`undefined`, and there are about ninety such keys. Transcribing them is not hard; **keeping
them correct** is, and being wrong is silent — reading a missing `heartbeatSec` as 0 does
not fail, it **polls in a hot loop**. The generator exists to avoid three traps:

1. **A `.default({})` on an object appears in the schema as a literal `{}`.** The nested
   defaults are not visible there, and worse, that `default` is a sibling of a `$ref`, which
   JSON Schema validators are **specified to ignore**. Copying the literal leaves
   `agentHello.update` at its zero value, so `restartMode` becomes `""` instead of zod's
   `"none"`. Defaults are therefore applied **recursively, following the type**.
2. **Defaults have to reach slice elements.** The default for `uncommitted.files[].x` is
   **a single space**, and no amount of pre-filling the top level reaches it. The generated
   `UnmarshalJSON` seeds the receiver and then unmarshals over it, so `encoding/json` calls
   the same method for every element at every depth.
3. **A new zod object must not slip through.** Every `$def` has to be classified and to
   correspond to something in Go. A `$def` with nowhere to go is **exit 1** — the
   alternative is an agent that silently ignores a new field.

`schema_hash.go` catches the opposite trap. If somebody edits the zod and rebuilds the JSON
artifacts but does not run `go generate`, the agent **validates against a stale contract**
and diverges from the server on fields neither one mentions. A Go test compares the hash and
fails right there.

---

## 4. The `go generate` procedure

Only needed when the contract changed. The order is the dependency direction.

```bash
# 1. edit the source of truth
$EDITOR packages/protocol/src/index.ts

# 2. zod → JSON artifacts (schema/protocol.schema.json, schema/constants.json)
#    This one reads src/ directly — see "Load the contract from SOURCE" in build-schema.mjs.
bun run --cwd packages/protocol schema:build

# 3. ⚠ NOT OPTIONAL, AND ITS ABSENCE FAILS SILENTLY. Step 4 imports the package's
#    dist/ (build-expected.mjs), NOT src/. Skip this and the expectations are
#    recomputed against the PREVIOUS contract, then `expect:check` agrees with them
#    and the corpus quietly stops covering whatever you just added.
bun run --cwd packages/protocol build

# 4. recompute the conformance expectations with zod (cases/ is human-owned, expected/ is script-owned)
bun run --cwd packages/protocol expect:build

# 5. add the new fields to Resource/… in agent/internal/protocol/types.go BY HAND.
#    That file is a port, not generated output; the generator only VALIDATES it and
#    stops with "resource.swapPct has no Go field (add one to Resource)".
$EDITOR agent/internal/protocol/types.go

# 6. JSON artifacts → Go (mirror + consts_gen + defaults_gen + schema_hash)
cd agent && go generate ./...

# 7. is a re-run a no-op — i.e. do the committed artifacts match the contract?
git diff --exit-code

# 8. verify both sides
go test ./...
cd .. && bun run --cwd packages/protocol test
```

Drift is caught by `bun run --cwd packages/protocol schema:check` / `expect:check` (comparing
generated bytes against committed bytes **byte for byte**) and by the Go-side hash pin
test.

⚠ **THIS PARAGRAPH USED TO SAY "IN CI", AND THAT WAS NOT TRUE.** No workflow called
either check, so for as long as it stood the corpus could go stale exactly the way this
section warns about — and it did: the frame-type list had not been rebuilt since
`fsPut`/`fsDelete`/`fsGet` were added, and it surfaced only when an unrelated change ran
`expect:build` and produced a diff bigger than the change. Both now run in the
workflow's job behind `verify` **and** in `tools/preflight.sh`, which the `pre-push` hook calls.
Both, deliberately: a hook is per clone and `--no-verify` skips it, so the hook is the
fast feedback and CI is the gate. The Go half was always in CI, because `schema_hash.go`
is pinned and a Go test compares it — which is why only the TypeScript side could drift.

Which means **the output has to be deterministic** — keys sorted, a trailing
newline, and **nothing derived from the clock, a path or the environment**. One
`generatedAt` stamp makes the check fail every time, and then everybody ignores the check.

⚠ `schema:build` must keep `additionalProperties: true` on **every object**. Every object in
the protocol uses zod's default `strip`, and silently ignoring unknown fields is what lets a
new server keep talking to an old agent (`TC-PDPROTO-007`). zod's `toJSONSchema` emits the
opposite (`false`) for a strip object in output mode, so the generator writes `true` itself
and every object is re-checked after generation. The other zod 4 differences the generator
undoes, so the artefact stays the one the agent was built against, are listed on
`keepContract` in `scripts/build-schema.mjs`.

### The conformance corpus

`packages/protocol/conformance/` — both languages read **the same files**.

```
cases/*.json      hand-written input frames (human-owned)
expected/*.json   the normalised result zod produces (script-owned — do not edit)
semver.json       parseSemver / compareSemver / the version-state table
```

Four files: direction (upstream/downstream) × verdict (accept/reject). The Go side reads
them from `internal/protocol/conformance_test.go` and `internal/semver/semver_test.go`. **A
missing or empty table fails the test** — a quiet skip defeats precisely the purpose of this
machinery.

---

## 5. The PTY

`creack/pty` opens **a real pty**. The two-branch arrangement from the TypeScript era
(native if `node-pty` was present, otherwise a `script(1)` fallback) and that fallback's
limitation — **resize pinned to the size at open time on macOS, which has no `/proc`** — are
gone. The `pty` line in `doctor` says so directly:

```
PASS  pty           native pty (github.com/creack/pty; resize works on Linux and macOS)
```

### Scheduling under load

The relay and session engine use ordinary service scheduling. The macOS installer
and desktop link select `ProcessType=Standard` because a launchd background job
can constrain the entire tree, including interactive work. Linux keeps systemd's
inherited scheduling. The Windows scheduled task specifies priority 5 (normal).

After starting a terminal, the engine asks the OS to let the new child yield CPU
to the relay under contention. On Linux and macOS it adds 2 to the child's nice
value, capped at 19. On Windows it moves a normal ConPTY child to below normal.
A denied hint leaves the terminal usable. The hint applies to the direct child
after creation. It does not guarantee a CPU reservation, affect an existing tmux
server or change work already started by the child.

The candidate checks the installed macOS job after the update probe succeeds.
An agent and a desktop link also check their own job on startup. They match
the launchd label, service PID, installation path, executable and arguments
before changing a legacy `ProcessType` of `Background` to `Standard`. A failed
write or readback blocks the update before the binary swap. The rollback
path remains independent. launchd reads the file again only at the next login or
boot, so a job whose `launchctl print` still has `spawn type = background` is
reported to the host page and by `doctor` (`internal/cli/launchd_class.go`). See [service maintenance](OPERATIONS.md#2-3-the-agent-is-a-service--a-remote-update-is-exit-and-be-restarted).

### Terminal lifetime

The properties that remain are unchanged: closing a terminal terminates the **whole process
group** (an interactive shell ignores SIGTERM, so killing only the wrapper leaves the shell
as a ghost), what dies for a `session` target is only the tmux **client**, and runaway
output drops **the oldest bytes at the buffer cap and reports how many via `output.dropped`**.

Windows has no process group to signal. Closing a terminal there closes its pseudoconsole, which
sends every program in it a close event. If the shell still runs two seconds later, the agent ends
that one process. The session is reported as ended only after the shell's process has ended.
The agent does nothing more for programs the shell started: what the close event does to them is
up to Windows, and a program that has left the console does not get it.

A shell that ignores the signals, or the close event, is ended by force two seconds later. An agent
or a session engine that is stopping or restarting into an update waits for that: it hangs up the
terminals it closed, which is what a shell at its prompt ends at, and exits when their programs are
gone, three seconds later at most. Sessions in the engine that nobody closed are not touched.

### What a terminal inherits

A pane's child starts from the agent's environment without the variables that configure the
agent itself (`sys.AgentEnv`): `PDMUX_CONFIG`, `PDMUX_SERVER`, `PDMUX_TOKEN`, `PDMUX_HOSTNAME`,
`PDMUX_LOG_LEVEL`, `PDMUX_STATE_DIR`, `PDMUX_RESTART`, `PDMUX_GIT_BIN` and the desktop app's
`PDMUX_DESKTOP_AGENT`. `PDMUX_TOKEN` is the host's credential, and when a `session` terminal
starts the tmux server, that server's global environment, and so every later session, would
otherwise keep all of them. Everything else passes through, including other `PDMUX_*` names;
on Linux and macOS the pane also gets `TERM=xterm-256color` and, when no locale is set, a
UTF-8 `LC_CTYPE`. Git calls drop the same variables because git runs hooks, diff drivers,
credential helpers and ssh. So does every command the server asks for (the `exec` frame: a
workflow's `host.exec` and `agent.judge`, MCP's `run_command`) and every job (the `jobStart` frame), which then gets the login
shell's `PATH` and the run it is for ([`CONTRACTS.md`](CONTRACTS.md) C6-2). A tmux server started by an older agent keeps what it was given
until it is restarted.

A new native session, a command and a job also get the host's credentials (below).

### Credentials of the host

What the server gives a host to sign in with (`internal/credential`, frames in
[`CONTRACTS.md`](CONTRACTS.md) C6-10). Each frame is the whole list, and the agent makes the host
match it: what it has and does not find in the list is taken away. Of lists that come close together
only the newest counts, and only it is answered. An item without a readable value changes nothing.

**A variable** (`kind: 'env'`) is in the agent's memory and nowhere else: not in its config, its state
directory, `restore.json`, a log or an argument. An agent that starts again is given the list again.

| Gets the variables | Does not |
|---|---|
| a native session when its shell starts, also one that is reopened after a reboot | a session that is open already: a shell cannot be given a variable from outside |
| every command the server asks for (`exec`) | a tmux session and a plain shell pane |
| every job (`jobStart`) | the command `tmux` itself |

- ⚠ **tmux is left out on purpose.** A server that is started with a variable keeps it for every later
  session, also after it was taken away, and one that runs takes it only as an argument, which every
  account on the host can read. A script that starts a tmux server itself gives it what the script has.
- **Taking one away** reaches what starts afterwards. What runs keeps it until it ends.
- A session that `pdmux-agent session new` starts gets none: that command does not ask the agent.
- The names that are refused, and the codes, are in the contract. They are looked at here whatever the
  server did.
- **After the agent starts**, the commands wait for the first list, up to 5 seconds from the first
  `welcome` and once in the life of the process. So a server that sends none costs one short wait. A
  native session does not wait: it is opened on the loop that reads the list, so the server sends the
  list first.
- A person who can run commands on the host can read all of them; so can every program of the account.

**A file** (`kind: 'file'`) is written below the account's home folder, `0600`, in folders that are made
`0700` where they are missing. One that comes with a name and no path is
`<state directory>/credentials/<name>`; nothing tells a command where that is, so whoever sets it up
has to know the state directory. The new text is written beside the target and takes its place, so a
reader sees the old text or the new. The agent notes in
`<state directory>/credentials/.hosts/<host id>.json` which files it wrote, with their size and time and never
the value or a hash of it, and it does so **before** it writes: what an agent that was killed half way
left beside a target is removed when the next one is welcomed.

- **No step of a path is a symbolic link**, and none leads into the agent's config or state folder.
- **A file that is there is not touched** unless the server says `replace`. The same goes for one the
  agent wrote and somebody changed.
- **Taking one away** removes it only if its size and time are those the agent gave it. What somebody
  changed stays, and each answer says so until it is gone. Folders stay.
- **A list of files that cannot be read** is moved aside (`.damaged`). What it named is then a person's
  file like any other: not removed, not replaced without `replace`, and no longer kept from the viewer.
  As long as the `.damaged` file is there, the agent does not say what the host holds (`held`). A person
  who has looked after the files removes it.
- **What was taken away is noted too**, the last 16, and named in every answer: nothing confirms one.
- The list carries a short digest of the server's address and the token, by which an agent that starts
  knows its own list before the server says which host it is. The token cannot be found from it.
- **The file viewer, the downloads, the transfers and the git reader refuse the files**, by the file and
  not by the name, so a link to one is refused as well. A terminal and a command read them.
- **When the host is deleted** on the server while the agent is connected (close code 4004), the
  variables and the files go. A refused token takes nothing: it may only have expired. So a host that
  was off when it was deleted keeps its files.
- Two agents that share a state directory have a list each, by host id, and neither touches the
  other's files, unless its server says `replace`. The names in the state directory are shared.
- **Windows takes no files yet** (`hello.credentials.file` is false): a mode means nothing there.

**In the output of a command** a value that is printed as it is becomes `***` (`internal/mask`): in the
result, in the output of a command that still runs and in a job's log on the disk, before a long output
is cut. A value that comes in pieces is found, one that overlaps or contains another is hidden whole,
and no other byte changes. White space around a value is not part of what is looked for.

- ⚠ **A terminal is not masked.** What a person's session or pane shows goes to the browser as it is, and
  so does what the agent reads from its screen. Hiding it there would change what the program drew.
- ⚠ **It is a net and no lock.** A value in another form is not found: encoded, one line of a longer one,
  with a colour in it. A program that wants to send it out can.
- A command hides what the host had when it began, also after a value was replaced or taken away, and a
  job does so without its agent. A file that is delivered while a command runs is not hidden in that
  command's output.
- The end of the output that may be the start of a value waits for what follows. In a live output and in
  a job's log it is given on after half a second without a new byte, if it is a small part of the value
  (up to 7 bytes, or a quarter of a longer one, and never more than half). A longer one waits for the
  next output or for the end of the command, because a program that writes in blocks can stop in the
  middle of a value. The result and the end of a job always have all of it.
- The agent's own log hides the values too.

### The AI CLIs that pdmux installs

The server says which AI CLIs a host is to have, each in one version (`internal/aicli`, frames in
[CONTRACTS.md](CONTRACTS.md) C6-11). The agent has them there and nothing else of its own there.

```
~/.local/share/pdmux/ai-cli-<12 hex digits>/
├── claude/2.1.357/claude       a version as it was received; one more folder for each version
├── claude/.partial/            the install under way; gone when there is none
├── bin/claude                  the launcher
└── installed.json              what is there
```

- **The folder** has a name of the machine and of the agent's state folder together. ⚠ Each agent has its
  own, also where machines share a home, because each removes what its own server does not name. It is a path
  that credentials are refused for. The machine is `/etc/machine-id` on Linux and the hardware's UUID on a
  Mac, so a restart or an update changes nothing. A Linux without one goes by its host name: a container that
  is made again under another name starts a new folder, and the old one stays until somebody removes it.
  ⚠ **A cloned VM** has the id of the original, and so the same folder name. That does no harm while each has
  a disk of its own. Clones that share a home need an id each (`systemd-machine-id-setup` after emptying
  `/etc/machine-id`), or they remove each other's versions.
- **Links are not followed.** The agent writes and removes only in real folders. Where one of its folders is
  a link, it leaves what is behind it alone and the install fails.
- **The agent's own table** (`table.go`) has the three programs, the lowest version of each, the address of
  a version's file for each platform and the launcher's exact arguments and variables. An item that asks for
  anything else is `AI_CLI_REFUSED`.
- **An install**: is there a file for this machine, and room for the file, what is in it and 1 GiB more; then
  fetch, unpack, and run the program once with `--version`,
  with a home of its own. Only then does the folder get its name, `installed.json` its entry and the
  launcher its new text, by a rename each. One install at a time. The file is hashed on its way to the
  disk and never whole in memory. A redirect is not followed. A download that stands still is given
  up, and so is one that is not over in 90 minutes, enough for the largest file (326 MB) at 0.5 Mbit/s. Then
  the next CLI has its turn.
- **An archive** is refused as a whole (`AI_CLI_ARCHIVE`) for a name that is absolute or climbs, a link that
  leads out or nowhere, a hard link, a device, a name that is there twice, or more than it may hold.
- **Stopped in the middle**, at any point: the launcher starts a whole version all the same, and the next
  start of the agent removes `.partial` and every folder that is not in `installed.json`. A failure removes
  what it made. A download starts from the beginning again.
- **The launcher** is a shell script that ends by `exec`. It sets what keeps the CLI from updating itself and
  adds the caller's arguments last.
- **Gemini CLI is not installed**: it updates itself, and it skips the settings file that would turn this off
  unless root owns the file and every folder above it (measured with 0.74.0). Such an item is `AI_CLI_REFUSED`,
  as is one with `node` or with a `file` for a variable. One that a person installed is used as before.
- **No CLI moved by itself**: Claude Code 2.1.350, Codex 0.179.0 and opencode 1.19.5 ran for four minutes at
  their first screens, not signed in and with a newer version out, and changed nothing.
- **The lowest versions**, each run for four minutes at its prompt in a container (Linux arm64, 2026-12-24),
  not signed in and beside an older install of a person's, made by npm and by the vendor's installer:

  | CLI | As pdmux starts it | Otherwise |
  |---|---|---|
  | Claude Code 2.1.118 | left the person's 2.1.100 alone | without `DISABLE_UPDATES` it moved it to the latest, and 2.1.117 did so with it too |
  | opencode 1.19.0 | left the person's 1.18.0 alone; wrote its own data below the home | 1.2.27 without `OPENCODE_DISABLE_AUTOUPDATE` moved the person's 1.2.0 to the latest |
  | Codex 0.145.0 | changed nothing | without its argument it only looked for a newer version. ⚠ The minimum is the first release with a list of hashes; no version of Codex was seen to update by itself |

  ⚠ Claude Code does not update at its first-run screens. A check that stops there passes with any version.
- **What uses it.** `agent.start` types the launcher's full path. A command and a job find `bin/` before the
  login shell's `PATH`, except tmux, whose server would keep it for every session a person opens. The list
  of installed programs reports the version a workflow would start. ⚠ A command that is itself a login shell
  (`bash -lc claude`) sets its own `PATH` and finds the person's CLI. Without an installed CLI all of this is
  as if it were not there.
- **What a person has stays.** Their CLI, their shell's files and the CLI's settings are not touched. Where a
  shell knows no CLI of the name, `~/.local/bin/<command>` becomes a link to the launcher; it goes when the
  CLI does, or when a person installs one of the name. Of machines that share a home, one has that link.
  Where the login shell's `PATH` lacks that folder, the report of installed programs says `offPath`
  (`docs/CONTRACTS.md`), and the agent looks again whenever it makes or removes a link.
- **Old versions.** A session runs the version it was started with to its end. The version before stays for a
  week, so going back takes no download; what is older, or removed, goes as soon as nothing uses it. The
  agent sees that in the process table: a program, or an argument, below the version's folder. While that table
  cannot be read nothing is removed. There are at most three versions of a CLI: a fourth waits (`waiting`,
  `inUse`) until a session ends. ⚠ Processes in a container that mounts the home, or on another machine that
  shares it, are not seen.
- **Windows**, and an account without a home, say `install: false`.

### Shared session geometry

A tmux session attached through pdmux follows the size-owner rules of native sessions
([`NATIVE-SESSIONS.md`](NATIVE-SESSIONS.md), "Several viewers, one application"). One viewer
owns the session's size: by typing, by asking to fit it, or by being alone in it. Only the
owner's resizes change the size; attaching, reconnecting and focus never do. The agent keeps
these rules per session, keyed by the session's `$id`, so a rename does not split it, and tells
every pane the size and whether it owns it.

tmux cannot keep these rules itself. Every `window-size` policy moves the size on something
they say must not move it (measured on tmux 3.4): `latest` on an attach, a key, a wheel or a
focus report from any client; `largest` and `smallest` whenever a client comes or goes. The one
size that does not follow the clients is a window pinned with `resize-window`
(`window-size manual`). So before a pdmux client attaches to an existing session, the agent pins
every window of the session at its current size, and attaching sends the program no SIGWINCH.
From then on the agent resizes the windows itself: to the owner's size less the status line,
when the owner changes or resizes. A session the attach creates is pinned at its creating
client's size and owned by that client. A pinned window shown on a smaller client is cropped to
follow the cursor; on a larger one it sits at the top left. Only the session's windows are
touched; global defaults and unrelated windows are left alone.

While a pdmux viewer is attached, a person's own tmux client on the same session is passive: it
neither owns nor sizes the windows.

Before pinning, the agent records each window's own `window-size` in the window option
`@pdmux-window-size`: the value, that it had none, or for `manual` the size it was pinned at.
When the last pdmux viewer of the session leaves and the grace runs out without a viewer coming
back, the agent restores every marked window and removes the marker, so the user's own clients
size the windows again. The record lives in tmux. An agent that stops while attached leaves the
windows pinned and marked; the next agent to attach treats the session as having had an owner
who just left, and after its own last viewer restores the original value rather than `manual`.
A delayed restore still pending when the agent exits is lost the same way and done by the next
agent to attach.

tmux before 2.9 has no `resize-window`. There, and on a tmux whose `resize-window` fails, the
agent keeps the previous policy for every session: `window-size largest` on the attached
window, recorded and restored the same way, so a compact dashboard viewer does not shrink
another client's larger terminal. A session that is gone fails its attach as before and does not
change the policy.

Known limits: a window created while pdmux viewers are attached follows the user's policy until
the owner's size is next applied, and a status line turned on or off while attached leaves the
windows a line off until then. Each new attach pins every window again.

There is still one application PTY and one row/column size per window. Two clients cannot
independently reflow the same running full-screen program. See the
[tmux FAQ](https://github.com/tmux/tmux/wiki/FAQ#why-do-i-see-dots-around-a-session-when-i-attach-to-it)
and the [PTY size interface](https://man7.org/linux/man-pages/man2/TIOCSWINSZ.2const.html).

`agent/internal/term/tmux_size_test.go` drives the terminal manager with actual tmux clients on a
private server whose program counts the SIGWINCH it receives: pinning before attach, each
size-owner rule, a direct tmux client staying passive, the grace before a restore, restoring an
inherited, a user-set and a `manual` `window-size`, and an agent restart on a marked session. It
uses a private socket and skips when tmux is unavailable. `manager_test.go` checks the version
gate and the fallback against a fake tmux. Run the terminal package with the toolchain pinned in
`agent/go.mod`.

For the real browser/Electron comparison on a native Mac, first build the API, web, desktop
API/web profiles and desktop shell, then build an agent from the current source:

```bash
(cd agent && GOTOOLCHAIN=go1.26.5 go build -o /tmp/pdmux-size-agent ./cmd/pdmux-agent)
PDMUX_RESIZE_UI=1 PDMUX_SYNC_AGENT_BINARY=/tmp/pdmux-size-agent \
  PDMUX_RECOVERY_OUTPUT=/tmp/pdmux-size-evidence bun tools/smoke-desktop-sync.mjs
```

The probe creates disposable SQLite stacks, a personal workspace and private tmux servers.
It connects a single browser terminal and an Electron four-pane dashboard to the same session,
resizes the desktop, closes/reopens the browser, and records screenshots and geometry. The
supplied binary is used only for the fixture agents; installed agents and application profiles
are untouched. No protocol or package version change is needed to test the source locally.

---

## 6. The command surface

The argument parser is **hand-written**. Four commands and seven flags do not need a
framework, and a framework starts silently accepting exactly what this agent must refuse. An
unknown argument is **exit 2 plus the help text** — a typo in a systemd unit (`--sever`) must
not become "a daemon that dials nowhere and does not say why".

| Command | What it does |
|---|---|
| `run` | connect and keep reporting (foreground — a service manager supervises it) |
| `install` | write a 0600 config and a service unit, print the activation command. With `--code`, **exchange** it first |
| `doctor` | check configuration, tools, PTY and **a real handshake**, beside the running agent and without taking its place |
| `verify` | dial, exit 0 if `welcome` arrives. **Gate 1 of remote update**, where it also has the service keep its sessions (below) |
| `claim` | set, check or release the calling session's work claim through the running agent (below) |
| `lease can` | exit 0 only if the lease a workflow run holds on the calling session carries a grant (below) |

`verify` is new in the Go version. It is the same probe as `doctor`'s connection check, but
remote update has to ask **a candidate binary** "can you actually reach the server?", and a
check that exists only inside a seven-line report cannot be called from a script.

Exit codes are a contract: `0` done · `1` failed · `2` argument refused · `3` enrollment code
refused · `4` host disabled · `5` rate-limited.

`claim` has exit codes of its own (`0` done or no overlap · `1` overlap found · `2` usage · `3`
agent not reachable · `4` refused); [`CLAIMS.md`](CLAIMS.md) §8 lists them with the flags.
`lease can` has its own too (`0` held · `1` not held · `3` agent not reachable · `4` anything
else, usage included), so a hook allows only on `0`; [`WORKFLOWS.md`](WORKFLOWS.md) §4.1.

### Which config file is read

`--config` names the file, else `PDMUX_CONFIG` does. A named file is **the only one read**.
Without a name (an empty value is none) the agent reads `~/.config/pdmux/agent.json`, then
`/etc/pdmux/agent.json`; there a broken file is a warning and the next one is tried.

A named file that is missing, unreadable or not a JSON object is never replaced by another: the
other one may belong to a second agent on the machine, and two agents with one credential replace
each other at the server.

| Command | With a named file it cannot use |
|---|---|
| `run`, `verify` | exit 2 with the path, without connecting; `PDMUX_SERVER` and `PDMUX_TOKEN` do not change that |
| `doctor` | a failed `config file` line with the path |
| `session`, except the engine's `serve` | exit 2 with the path |
| `install` | a warning; it goes on with `--server` and `--code` or `--token`, and takes nothing from another file |

A service restarts an agent that exits, so it connects once its file is back.

An older agent went on past such a file, so a host may run on another one than its service names.
An update does not take that host offline:

- On Linux and macOS the `verify` that an update runs reads how the service started the agent
  (its `--config`, else `PDMUX_CONFIG`). Where the new build would refuse that file, the update is
  refused and the old agent goes on.
- Where that is not known, as on Windows, or the service was changed since, the new build starts and
  refuses. Each such start is an attempt of its trial, so after three the next one puts the old binary back
  and exits, and `PROBATION_ATTEMPTS` is reported with the reason. This counts only starts of
  the installed binary by a service, during a trial.

### The output of a command that still runs

A command asked for with `stream: true` is copied as it prints (`internal/agent/live_output.go`,
[`CONTRACTS.md`](CONTRACTS.md) C6-2) and what is new goes out once a second, as one frame for both
streams; a second in which nothing was printed sends nothing. The newest 64,000 bytes of each
stream are held between two frames and a frame says when older text was dropped. A character that
arrived in halves waits for its other half.

The copy gives way to the command in every case. The command writes into memory and never waits
for the socket; a frame that could not be sent is put back and goes with the next one; the result is
the same bytes with and without it, and once it is sent no output frame follows. Like the result,
the copy is what the command printed, with nothing taken out but the host's credentials (above): a
command that prints another secret shows it in both.

### A command result that finds no connection

A command can end while the server restarts. Its result is then kept (`internal/agent/exec_held.go`)
and sent, oldest first, after the next `welcome`; the server hands a result nobody in its process
waits for to the step that sent the command. At most 32 are kept (eight times the four commands that
may run at once; each holds two streams of at most 64,000 bytes, so about 4 MB), the oldest going
first, and none older than an hour, six times the longest command timeout: a step that waited longer
is for a person, and the output is not kept in memory for good. Each one dropped is logged with its
command id. A result is in the list or in one sender's hands, so one that reached the socket is not
sent again. Results are kept in memory only: an agent that restarts in between loses them.

### Jobs: commands that outlive the agent

A job (`internal/jobs`, frames in `internal/agent/jobs.go`, [`CONTRACTS.md`](CONTRACTS.md) C6-9) is a
command with a small process of its own beside it, the **supervisor**: this same binary with the hidden
argument `job` and the job's folder, in a session of its own. The supervisor starts the command, writes
what it prints to disk, keeps its time limit and notes how it ended. It starts the command's process
first as this binary again (`job command`), writes that process down, and only then has it become the
command (`exec`, the same process): whenever a supervisor is killed, the command has either not begun or
can be found and ended. The agent only reads the folder. So
an agent that is stopped, killed or replaced by an update takes no job with it, and the one that comes
back tells the server, after its first `welcome`, what still runs and what ended meanwhile.

**Where its files are.** `<state directory>/jobs/<host id>/<job id>/`, the folders `0700` and the files
`0600`: `job.json` (the command's file name, when it started, its time limit, its processes), `end.json`
(how it ended and how much it printed, whole or not there), `reported` (the server was sent the end) and the output as
`stdout.<offset>` and `stderr.<offset>`. The file viewer refuses the whole state directory.
**Arguments, input and environment are in none of them**: they go to the supervisor through a pipe, the
supervisor's own argument is the folder, and the agent logs the job's id and the command's name. What
the command prints is written down with the host's credentials taken out (above) and otherwise as it is,
so a command that prints another secret leaves it there until the job is forgotten. Deleting a folder of a job that runs does not end the job.

**Whose a job is.** The host's, by the id its server welcomed the agent with, and not the server's
address: a host whose server moved to another address goes on with its jobs and tells them there. An
agent tells, streams, stops and starts only the jobs of its own host. Two agents of one account can share
a state directory (a default install takes `/var/lib/pdmux` wherever it can write there), and an agent
can be removed and installed again for another server; neither server hears of the other's jobs. A server
restored from another's backup has the same host ids, and is the same server to the agent.

- Before its first `welcome` an agent does not know which host it is. It ends what dead supervisors left,
  whoever's it is, and tells and removes nothing.
- What an earlier install left runs to its own time limit. Any agent there ends it when its supervisor
  is gone, and removes its files 24 hours after it ended.
- An agent holds its host's folder (`flock`, shared) for as long as it runs, and every host's until it is
  welcomed. A held folder is tidied by nobody else.
- The limit of 8 is the machine's, over all hosts.

| Bound | Value |
|---|---|
| Jobs that run at once on a host | 8; one more is `JOB_LIMIT` |
| Time limit | the server's, 1 second to 4 hours, kept by the supervisor |
| Log on disk | for each stream the first 256 KiB and the newest 256 to 512 KiB |
| Output while it runs | once a second, the newest 64,000 bytes of each stream |
| Output in the last `jobState` | 64,000 UTF-16 units of each stream, the contract's limit: the first 16,000 and the last 47,936, or the whole of a shorter one |
| Ended jobs kept | the newest 64 of a host, for 24 hours from when the server was told; looked through at a `welcome`, when a job ends and once an hour |
| Ends not told yet | the newest 64 of a host, however old: a clock that was wrong, or a server that was away for days, costs none |
| Asked to end | `TERM` to every process of the job, after 10 seconds `KILL` |

A job that runs is never removed, however old it is. The output of a job is read from disk, so a
connection that was away for a while costs a frame that says text was dropped, and nothing more. When
the agent itself started again, the frames begin again at `seq` 0 with the newest 64,000 bytes.

**The last line comes whole.** An AI CLI prints its result, the answer included, as one last line, so the
end gets three quarters of a frame. What does not fit is replaced by `… N bytes cut …` and `truncated` is
set. So is what a full disk did not take, at the place where it is missing, also when that is the end: the
supervisor counts what the command printed and notes it with the end. A command never gets an error for a
log that cannot be written.

**Codes** of a `jobState`: `JOB_LIMIT`, `COMMAND_NOT_FOUND`, `JOB_START_FAILED` (no such working
directory, no room for the folder, a job that was not written down within 15 seconds), `JOBS_UNSUPPORTED`,
and `JOB_STOP_UNCONFIRMED`, where the job's processes could not be seen gone within 15 seconds.

A command that ends by itself leaves what it put in the background, as `exec` does. A `jobStop` and the
time limit end all of it.

A start that takes longer than 15 seconds is given up only as long as the job is not written down, which is
before its command begins. After that the supervisor is left to it, and the job is told as `running`.

**When a job is `lost`.** Nobody can say how it ended: the host started again, or something ended the
supervisor and not the agent's `jobStop`. What is left of the command is then ended, because nobody
keeps its time limit, and the job is told as `lost`, never as `exited`.

- **A unit without `KillMode=process` ends every job with the agent.** systemd then signals every
  process of the unit, and a job started by the agent is in its control group whatever session it is
  in. Each stop and restart of the agent makes the running jobs `lost`. The agent puts the setting in
  place itself where it may (below), and where it may not, an update is refused while a job runs, as it
  is while a session is open.
- **macOS finds a little less.** Linux hands the supervisor every process whose parent ended, so the
  whole tree is found for certain. macOS has no such thing: a process that moved to a session of its own
  and whose parent ended before the supervisor looked is not found, and `jobStop` can answer `stopped`
  while it runs. launchd ends a job of its own by process group, which a supervisor is not in.
- **Windows has no jobs.** Nothing there finds every process a command started, so the agent does not
  say `hello.commands.jobs`.

`pdmux-agent uninstall` leaves the jobs that run, as it leaves the state directory.

### Reading the agent user's own files under the temporary folder

A coding CLI prints the scratch files it writes, and many live under the system temporary
folder, outside the home. The file viewer a terminal link opens reads such a file when it is
**the agent user's own**, and nothing else under that folder.

| | |
|---|---|
| Roots | the agent process's `os.TempDir()` (it follows `TMPDIR`) and, on Unix, `/tmp`; each cleaned and symlink-resolved once at start |
| A path qualifies when | it is absolute and, cleaned, lexically inside a root (the root itself does not qualify); the home decides a path inside the home, alone |
| Walked | one component at a time through `os.Root`; a symlink on the way or as the file itself is refused |
| Opened | only a regular file (a FIFO, device or socket is never opened); the opened handle's owner must be the agent's effective uid, checked with fstat on the handle |
| Limits | the home's: size, line, binary and chunk caps |
| Not offered | listing, creating, changing, deleting; the files explorer; Windows (no owner check, so it is off) |
| Off switch | `"tempFiles": false` in the agent's config file (default on); `doctor` shows the state. A temp path then answers `null` exactly as before |

**Who can read what this makes readable:** anyone who can already open that host's files in
pdmux (a member of the organization scope), and only files this agent's user owns in that
folder, which that person could already `cat` in a terminal on the host. Another account's
files are refused even when world-readable. A host where the temporary folder holds secrets of
the agent's user that members of the scope must not read should set `"tempFiles": false`.

Two known limits, both reasons to set `"tempFiles": false` on a shared host: a filesystem another
user mounted under the temporary folder that never answers can hold a read forever (possible only
where the host lets users mount for other users); and where the system does not protect hard
links, another user can give one of the agent user's own reachable files a second name there.

Not tested on macOS: its temporary folder is a per-user directory under `/var/folders/...`
reached through the `/var` to `/private/var` symlink, which the root resolution is meant for
but which only a Mac can prove.

`install` **does not call `systemctl`/`launchctl` itself.** Activating a unit needs privileges
the installer may not have, and **a half-finished install that has already declared success**
is worse than printing two lines to paste.

Installed again over an existing `agent.json`, it changes `server` and `token` in the text of that
file (and `hostname` or `hooks` when the command line says so) and leaves every other byte. A key
left out means "allowed", so a file written anew would switch back on what the operator switched off.

### The agent's own service

On Linux the running agent calls `systemctl` for one thing: a unit that an older installer wrote has no
`OOMPolicy=continue` or no `KillMode=process`, and an update never rewrites a unit
(`internal/cli/service_repair.go`; what an operator sees is in [`OPERATIONS.md`](OPERATIONS.md) §2-3).

- **Which unit** comes from `/proc/self/cgroup`, and the unit's `MainPID` must be this process. A shell
  in one of the host's terminals is in the same cgroup, and so is a second agent started there.
- **Only a unit the installer names** is repaired, at a start and before an update. Of any other the agent
  writes nothing, and at a start it does not read it.
- **What is in force** comes from `systemctl show`, before and after. The unit and its drop-ins are read
  only to tell an operator's value from systemd's default. If one cannot be read, nothing is changed.
- **The file is written beside and renamed**, then `daemon-reload`. Never a start, stop or restart.
- **`sudo -n` gets constants**: `/bin/sh -c <script>` with the drop-in folder, the path of `systemctl`
  and one of three texts as its arguments, a fixed `PATH`, and nothing else of the environment. The
  programs are looked up in `/usr/bin` and `/bin`, not on the account's `PATH`.
- **Before an update, `verify` does it** (`internal/cli/update_guard.go`), so that the restart of the
  update itself leaves the sessions. Every release since 0.1.7 runs `<new binary> verify --server
  <url>?mode=verify --config <path>` before the swap, gives it 60 seconds, and on a failure keeps the
  old binary and reports `VERIFY_FAILED` with the first line of the output, cut at 300 bytes. So this
  works for agents that know nothing of it. It acts only for such a URL, and only when its parent is
  the unit's `MainPID`; a `verify` somebody types connects and nothing else.
- **A unit of any other name is looked at there too**, since its restart ends as much. It is not repaired:
  the reason is `not_ours`, and the line has the command that opens the unit. The name is in that command
  only when it is a plain one (`serviceName`), and the host page builds no command for such a unit.
- **What would end** is looked for in `/proc`: a tmux server, a session engine with a program, or the
  supervisor of a job, in the unit's cgroup. With none, or with an operator's own `KillMode`, the update
  goes on whatever the unit says. Otherwise `verify` ends with 1 and the line `This update would end the
  sessions that are open on this host (service.<reason>). <why>. <unit> needs KillMode=process.`, with
  `the jobs that run` or `the sessions that are open and the jobs that run` for what it is, and
  `OOMPolicy=continue and` before the setting where that is missing too. The server and the host page read the reason, the unit
  and the settings out of that line. A change to it is a change of contract.
- **It never waits long.** 40 seconds are for all of it. A sudo that hangs runs as root and cannot be
  ended by the agent's account, so it is left behind.
- **One try per agent version and unit when the agent starts**, written to `service-repair.json` in the
  state directory before it is made. When that file cannot be written, no try is made.
- **The host page** gets it as a heartbeat diagnostic, `service.<reason>`: `sudo_refused`, `not_admin`,
  `no_sudo`, `repair_failed` or `not_applied`. The page builds the command itself from the unit's name
  and the two known settings. While the notice is up the agent reads the unit again every minute.

### Where a system install puts the binary

The service must be able to replace its own file to update itself, so a system install whose binary
sits in a folder the service account cannot write (`/usr/local/bin`, root's) copies it to
`/opt/pdmux/bin`, owned by that account, and the unit starts the copy (`placeExec` in
`internal/cli/install.go`). The file it ran from is left as it is, root's, and is **not** made a link
to the copy: root runs whatever that name points at, and the service account, which anyone who can
run a command from the dashboard acts as, can replace the copy. The name on root's `PATH` can
therefore fall behind a self-update; run the unit's `ExecStart` path to see the version the service
runs. `doctor` has a line for it (`command`): which file `pdmux-agent` is on this `PATH`, whether it
is the one the service starts, and a warning with both versions and the command that brings it up to
date once they differ. For root's copy that command is the install script, for the reason above, and
between two folders of one account it is a link. `doctor` changes neither file, and as root it does
not run one it only found, so it then says no version. A second line (`agent file`) appears only when
the service's account could not replace the file its unit starts, because of the folder or, on Linux,
the file's owner: no update can succeed there, and the line says what to do. What tells a session to run a command names
the agent by the same comparison (`ownCommand` in `internal/cli/own_command.go`).

Running the one-line installer again as root over such a service runs nothing in the service
account's folder and writes nothing there by name. It downloads and checks the new build in root's
folder (`/usr/local/bin`, which brings root's copy up to date), runs `--version`, `install` and
`doctor` from there, and gives the service its copy, owned by the folder's owner, by one rename from
a folder of root's beside the service's (`/opt/pdmux`). When either of those can be changed by an
account other than root, or the service's folder is on another filesystem, it stops before it
changes anything and says which folder. On that path the previous binary is not kept as `.bak`.

### The hooks the agent installs, and the hook state it reports

What is written, when, and every reason not to is in [`AUTOMATION.md`](AUTOMATION.md) §2.2. The code is
`internal/cli`:

| File | What it does |
|---|---|
| `hooks_auto.go` | `HookReporter.Install`: what to do at each place. `plan` only reads and decides; it runs without a lock, and again with the account's lock before `apply` writes |
| `hooks_folder.go` | Claude Code's folder: its content, writing it whole, changing it file by file, taking it out |
| `hooks_ledger.go` | `~/.config/pdmux/hooks.json`: the account's switch, and what was written where |
| `hooks_place_unix.go` | the lock, and whether a folder may be written and who else can change it |
| `hooks_hand.go`, `hooks.go` | `hooks install`, `uninstall` and `status`, which a person runs |
| `hook_report.go` | `HookReporter.Look`: the state in the heartbeat |
| `settings_edit.go`, `json_text.go` | changing a person's settings file, only for the commands a person runs |
| `hook_told.go` | the one line in Claude Code after the agent installed the hooks |

Rules for changing it:

- **No file of the person's is opened for writing** by `Install`. Its tests compare the whole home
  directory, modification times included, before and after.
- **A reason, not an error.** Every case that writes nothing returns a code the report carries.
- **Change the text of the hooks and raise `hookContent` together**: an agent leaves content with a
  higher number than its own alone.
- **A new folder appears in one rename.** An update replaces file by file, because taking the folder
  away for a moment stops the hooks of open sessions; the marker `.pdmux.json` allows the old and the new
  sums meanwhile, so an agent killed there finds its own files at the next start.
- **The server can only refuse** (`config.hooks.auto: false`, the organization setting **Install hooks
  automatically**), and `Install` waits for its first config.

`internal/agent/hooks.go` runs `Install` and then `Look` at start, when the stamp (the files above, by
modification time and size) changes, and every 15 minutes. The result rides in the heartbeat's
`hookState` once per change and once per connection (`CONTRACTS.md`), and a beat that was not written
leaves it owed to the next. The CLI versions, which decide how many events Claude Code should have, come
from the agent's own hourly look at the installed programs; the report runs no `--version` and no login
shell, and a program whose events depend on its version is `unknown` until that look has one. Settings
files are opened without blocking, accepted only as regular files (symlinks are followed, as
`hooks status` does), and read up to 1 MiB; anything else is `unknown`. The server drops a program
whose id or version holds anything but letters, digits, dot, plus, hyphen or underscore. Tests give the reporter a
temporary home, never the real one.

### The local endpoint

`run` listens on `agent.sock` in its state directory (`PDMUX_STATE_DIR`, or the directory
`state.ResolveDir` picks), the folder 0700 and the socket 0600. It is how a program on the host
asks the server something as the session it runs in; `pdmux-agent claim` and `pdmux-agent lease
can` use it. The code is `internal/local` (the socket, the caller's credentials, the bounds) and
`internal/agent/local.go` (finding the session, forwarding the question).

- **Which agent is asked** (`internal/cli/local_route.go`). The environment's first, then the
  other installed agents whose socket belongs to this user: after `LOCAL_NOT_IN_SESSION`, and
  after a connection that never opened when the session is a native one or no default agent is
  installed ([CLAIMS.md](./CLAIMS.md) says why). `PDMUX_STATE_DIR` names one and ends the
  choice. Nothing is remembered between two questions, so a waiter outlives any restart. An
  agent's folder is the `PDMUX_STATE_DIR` of its service file or of a drop-in beside it, else the
  one its name gives. `doctor` warns of a socket path past `sun_path`.
- **A message of a native session's conversation goes to all of them at once.** An agent says `ok`
  before it looks for the session, and drops a message of a session it does not have. One of a
  tmux session, which every agent has, goes to one agent alone, chosen as for a command, so that
  its text reaches no other server.
- **"Not in a session" is said only after a look.** `LOCAL_NOT_IN_SESSION` sends the caller to
  another agent, so a tmux or a session engine without an answer gives `LOCAL_BUSY` instead.
- **One JSON request and one JSON answer per connection.** A request is at most 388 KiB
  (a chat message of 65,536 units, escaped) and must arrive within 2 seconds; the answer comes within 8 seconds; 8 callers are answered at once and
  the next is told to retry (`LOCAL_BUSY`).
- **The caller is named by the kernel**: `SO_PEERCRED` on Linux, `LOCAL_PEERCRED` and
  `LOCAL_PEERPID` on macOS. Another user is refused before its request is read. On a system that
  cannot name the caller there is no socket at all.
- **The session is the agent's finding.** It walks up the caller's parents to the first that
  starts a session: a pane of its tmux server (`list-panes -a`, dead panes left out) or a native
  session's shell (the engine's `list`). It reads one process at a time up the chain
  (`/proc/<pid>/stat` on Linux, `kern.proc.pid` on macOS), never the whole process table. tmux is
  not asked about a caller in a native session, unless a tmux process stands between the two; when that tmux gives no answer, the caller
  is taken for one in no session. A caller outside every session is refused, and so is a
  caller that names a session other than the one found. This stops a session from acting as
  another by mistake; processes of one user are not a security boundary.
- **The agent forwards, the server decides.** The question goes out as a `local` frame
  ([`CONTRACTS.md`](CONTRACTS.md) C6-7) on the agent's own connection, and the caller gets the
  server's `localResult`. Nothing secret crosses the socket: the command never reads the token
  or the config.
- **A session newer than the last heartbeat** gets one fresh heartbeat and one more question when
  the server answers `CLAIM_SESSION_NOT_FOUND`; never more than one.
- **A server that never answered** on the current connection is answered for at once
  (`LOCAL_SERVER_UNSUPPORTED`) instead of costing every caller 5 seconds; the next connection
  starts afresh.
- **A chat message is handed over, not waited for** (`conversationReport`, `conversation_handover.go`).
  A hook has under a second, and finding its session can take longer when tmux is slow to answer. So the agent checks the message, reads the hook's parents (each with its start time)
  and answers. It then looks for the session and asks the server as `conversationProbe` and
  `conversationAppend`, in order for each session, with a new question before every try. The
  operation exists on this socket only. It is also answered while all 8 callers are being served,
  from 16 places of its own. The text stays in memory, for 20 seconds at most
  ([`CONVERSATIONS.md`](CONVERSATIONS.md#how-messages-travel)). A hook that meets an older agent asks
  the two questions itself.
- **No answer is kept.** Every `lease can` is a question to the server; the agent caches no
  answer, so a grant that ended answers "not held" on the next call.
- A socket left by an agent that died is replaced. One that still answers belongs to a running
  agent and is left alone, so a second agent on the same state directory (an update's candidate)
  has no endpoint. A path that is not a socket is never deleted.

### A trial whose time runs out

After an update the new binary is on trial until its first `welcome`. `Startup()` judges that
when a process starts; `Watch()` (`internal/update/trial.go`) does while it runs. When the time
is over without a handshake:

1. It runs `<exe>.bak verify`, the probe of Gate 1, with a limit of 60 seconds.
2. If that connects, the server answers. The agent dials at once, whatever its backoff was, and
   has 30 seconds for a handshake.
3. If there is none, `.bak` is asked a second time. If it connects again, the binary goes back,
   `PROBATION_EXPIRED` is left for it to report, and the process exits like after an update.

So a build that cannot connect is gone about half a minute after its trial. The log has a line for
each step.

| What happens | What the agent does |
|---|---|
| `.bak` cannot connect either | the trial goes on; it is asked again after 60 to 90 seconds. A server takes 15 such dials in ten minutes from one host |
| a handshake, also while `.bak` is asked | the update is committed, the probe is ended with all it started |
| the restart would end open sessions or jobs (`KeepSessions`, as at an update) | it does not go back and asks again later |
| another agent of the host is replacing the binary | the same |
| `.bak` is missing or cannot be started | nothing to go back to: the process stays and `ROLLBACK_FAILED` is reported once it connects |
| the machine sleeps | the time is time awake on Linux and macOS, so the rest of the trial follows. Windows counts the sleep |

A process that is *started* after the deadline still goes back without asking: the deadline on the
marker is a date.

### Going back by hand

A remote update keeps two older binaries beside the installed one: `<exe>.bak` is the binary
it replaced, and `<exe>.bak.1` the one before that. The automatic rollback during probation
uses `.bak` only. `.bak.1` is for a person who finds, after a later update, that the binary
before the last one was the good one.

To go back to `.bak.1`, put it in place the way the swap does, so the path the service manager
starts never stops resolving, then restart the service:

```bash
cd "$(dirname "$(command -v pdmux-agent)")"   # or the directory the service unit names
ln -f pdmux-agent.bak.1 pdmux-agent.restore    # a second name for the old binary
mv -f pdmux-agent.restore pdmux-agent          # one atomic rename over the installed one
systemctl restart pdmux-agent                  # --user for a per-user install; launchctl on macOS
pdmux-agent version
```

On Windows run `schtasks /Change /TN pdmux-agent /DISABLE` and `schtasks /End /TN pdmux-agent`, end `pdmux-supervisor.exe` if it is still there,
rename `pdmux-agent.exe` to another name, copy `pdmux-agent.exe.bak.1` to `pdmux-agent.exe`, and
run `schtasks /Change /TN pdmux-agent /ENABLE` and `schtasks /Run /TN pdmux-agent`.

Use `sudo` where the binary is installed system-wide. A restart keeps the tmux sessions only
with the unit setting `docs/OPERATIONS.md` describes. The next remote update brings the host
forward again.

---

## 7. Tests

```bash
cd agent
go test ./...                    # everything
go test ./internal/update/...    # only the package you changed (the recommended loop)
go vet ./...
```

The engine specs in `internal/update` drive every path over a temporary directory in
milliseconds using **an injected clock, exit and verify function** — so swaps, markers and
rollback are verified without replacing a real binary. `install`'s planning stage is pure for
the same reason (it lets the 0600 mode and the unit paths be asserted without a root-owned
`/etc`).

## 9. A repository's address leaves the host

Each Git report carries the checkout's address (`origin` in the repository snapshot), for the
seen overlaps ([CLAIMS.md](CLAIMS.md) §9). It is made on the host (`internal/git/origin.go`):

- Read with `git config --local --get-regexp '^remote\..*\.url$'`: the repository's own config
  file only. No global or system file and no `include.*` is read, so `url.<base>.insteadOf`
  rewrites are not applied; the address is the one written in the repository. A config read
  runs no hook and contacts no network.
- The remote is `origin`, else the only remote; with several and none called `origin`, nothing.
- What leaves is `host[:port]/path`: lower-case host, the port only when it is not the scheme's
  own, no `.git`, no trailing slash. User, password, token, query and fragment are dropped, and
  a value that does not parse (a local path, `file:`, a remote helper such as `ext::` or `gcrypt::`, this machine's own name (`localhost`, a loopback address), an unknown scheme, a `?`, `#` or `@` left
  in the path, a control or invisible character, more than 200 characters) sends nothing. A
  failure sends nothing either: the raw value is never put in an error or a log line.
- The field is left out when there is none, so an older server sees the frame it always saw.
