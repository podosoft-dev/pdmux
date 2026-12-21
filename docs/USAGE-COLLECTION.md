# Coding-CLI usage collection — the part that leans on somebody else's format

Implementation: `agent/internal/usage/` · Symptom-by-symptom: [`OPERATIONS.md`](OPERATIONS.md) §5

> ⚠ **This document exists for one reason: the format read here is not ours.**
> Every other collector (CPU, memory, git, sessions) reads from the kernel or from a
> contract we defined. Usage alone reads **the internal representation of a program
> another company wrote**. That program changes without telling us, and it has changed.
> So this document is less about "how we read it today" and more about **"how to find it
> again once it moves"**.

---

## 1. Why we do not run the CLI

The agent runs on **somebody else's machine**. There is a limit to how much of that
machine you may spend to draw one bar.

One CLI used to be executed on every collection. Its launcher re-spawns a large native
binary, so every 60 seconds cost this (measured):

| | RSS | CPU |
|---|---:|---:|
| the agent itself (resident) | 24.1 MiB | 0.36% |
| launcher + native binary (for 0.8 s) | ~134 MiB | 0.28 s → 0.47% amortised |

**Asking the question cost more than the thing being measured.** Hence the rule:

> **Collection must not cost more than the agent costs at rest. Spawning a process is the
> last resort.**

The order of preference:

1. **Read what the program is already writing to disk** — cheapest, and touches no credentials
2. **Read a snapshot written by a wrapper somebody installed** — when the program leaves nothing
3. **Run the CLI** — only when neither exists, and **only as a fallback**

⚠ **Calling the official API directly is deliberately not an option.** That path means
lifting a token out of the program's credential file, pulling it into the agent process,
and sending it to an address we chose. Options 1 and 2 give **the same number without
touching a credential**. There is no reason to take the one that only adds exposure.

---

## 2. How it is read today

| Method | Where | What of theirs we depend on | What a person must do |
|---|---|---|---|
| **Session transcript** | the CLI's conversation log at `…/sessions/YYYY/MM/DD/*.jsonl` | the transcript **path convention** and the **field names** of the limit record inside it | nothing |
| **Snapshot file** | a small JSON a wrapper writes | the statusline **payload shape** | install the wrapper once (`pdmux-agent hooks install --provider claude`) |
| **Running the CLI** (fallback) | spawn `app-server`, speak JSON-RPC | the **RPC method name and response shape** | nothing |

Read cost (measured):

| | |
|---|---|
| reading a transcript | **7.6 ms**, zero processes (only the last 256 KiB) |
| reading a snapshot | one file, a few hundred bytes |
| what the wrapper adds | **0.5 ms** of CPU per call — only while that CLI is drawing its status line |
| running the CLI (fallback) | ~800 ms, ~134 MiB |

### Three rules that have to hold

1. **Never read the whole file.** A transcript passed 16 MiB within a day. Removing one
   process and introducing one full-file scan achieves nothing. Read a bounded amount from
   the end.
2. **The first line of the tail is a fragment.** Reading started mid-file, so the first
   line is cut. **A fragment that parses successfully is the dangerous one** — you then
   report a truncated record's numbers as whole values. Drop it unconditionally.
3. **Read backwards and stop at the first hit.** A transcript holds thousands of the same
   record and the values keep moving. Reading forwards reports a number from hours ago.

And **name a window by its length, not by its slot.** `primary`/`secondary` is not the
window's identity — accounts exist where the weekly window arrives in `primary` and
`secondary` is empty. Decide by length in minutes.

### The Claude Code status line wrapper

Claude Code tells its plan limits to one place: the JSON it pipes into the person's status
line command. `rate_limits.five_hour` and `rate_limits.seven_day` each carry
`used_percentage` (0–100) and `resets_at` (epoch seconds). The object is absent before the
session's first response and for accounts without a plan limit, and each window can be absent
on its own. Checked on 2026-12-10 against the status line documentation and a real payload
from Claude Code 2.1.341, whose account had `seven_day` and no `five_hour`.

`pdmux-agent usage statusline` is that command:

1. It reads the payload and writes `pdmux-usage.json` in Claude Code's configuration directory
   (`CLAUDE_CONFIG_DIR`, else `~/.claude`). The write goes through a sibling temporary and a
   rename, at mode 0600. The file holds `ts`, `five_hour` and `seven_day`, each with `used_pct`,
   `remaining_pct` and `resets_at`, and keeps an `account` label already in the file. A payload
   without numbers writes nothing, so the last numbers stay.

   ⚠ **A payload's numbers are as old as that session's last response, not as old as the payload.**
   Claude Code hands every session's status line the limits that session last saw, and an idle
   session redraws too. Measured 2026-12-10, one account on three hosts: an idle session wrote 4%
   used a minute after another session had written 28% of the same weekly window. Usage within a
   window only grows, so the wrapper never steps back. A lower number for the same reset, or a number
   for an earlier reset while the stored window is still open, keeps the stored number. A payload
   that improves on nothing writes nothing.

   **`ts` is the time of the last answer, not of the last drawing.** The same number again can be
   a new measure, of somebody who used next to nothing, or the old one drawn again. What tells is
   `cost.total_api_duration_ms` beside `session_id`. Measured with Claude Code 2.1.353 on
   2026-12-20: it grows with every answer of the API, and stays when an idle session is drawn again
   and when a call failed. A resumed session goes on from its count and has no `rate_limits` before
   its first answer; `/clear` starts a session at 0 that carries the limits over. So the same
   numbers take a new `ts` only when the count of their session grew since that session last wrote,
   and a number that moved always takes one. One number from before says that the others beside it
   are from before as well. The file keeps the counts for that in `sessions`:
   32 sessions at most, each for seven days. A session it does not know (a file of an older agent, or
   one that was pushed out) is taken as new once, and a payload without the count every time.
2. It runs the person's own status line command with the same bytes on stdin, through
   `/bin/sh -c`, which is how Claude Code runs it (checked on 2.1.341, Linux). That command's
   stdout, stderr and exit code come back unchanged.

⚠ **It fails open and prints nothing of its own.** A payload that is not JSON, a directory it
cannot write or a panic in the recorder still runs the original. It opens no connection and
starts nothing but that one command. If the original turns out to call the wrapper back, the
inner run stops there (`PDMUX_STATUSLINE_WRAPPED`) instead of starting itself forever.

`pdmux-agent hooks install --provider claude` puts it in place, with the same merge-and-print
behaviour as the hooks, and `--dry-run` shows both changes:

- **What it changes:** your own `settings.json`'s `statusLine`. The command is replaced; `padding`,
  `refreshInterval` and every other key stay yours. The original object is kept verbatim in
  `pdmux-statusline.json` beside `settings.json`, or `null` when there was none.
- **Never twice:** a status line that is already the wrapper is left alone, apart from its binary
  path, which follows the binary that ran install. The kept copy is never overwritten with the
  wrapper.
- **Undo and check:** `uninstall` writes the kept object back, or removes `statusLine` when there
  was none, then deletes the copy. A wrapper you have since replaced with something else is yours,
  and uninstall leaves it. `status` says which of these you are in.
- **Where it does not apply:** not with `--project`, because the status line is the account's. Not
  on Windows, where Claude Code runs a status line through Git Bash or PowerShell.
- **Leaving it out:** `hooks install --no-statusline` installs the hooks and leaves `statusLine`
  exactly as it was: no wrapper and no `pdmux-statusline.json`. The cost is that Claude's plan
  limits are not recorded on that host. `--dry-run` says which of the two an install would do.
  `uninstall` still restores a wrapper an earlier install made.
- **Linked settings:** when `settings.json`, the kept copy or `pdmux-usage.json` is a symbolic link
  (settings kept in a dotfiles repository), the write replaces the file the link points to and
  keeps its mode; the link stays a link. A dangling link is written through to the path it names.

⚠ **The command names the binary that ran install, so run install from a path that stays.** Use
the binary the agent's service runs, not a copy you will delete. If that path disappears, the
shell prints an error to stderr and the person's status line goes blank.

⚠ **A host with no status line of its own gets one that prints nothing.** Claude Code stops showing
some footer hints, `? for shortcuts` among them, once any status line is configured (status line
documentation, 2026-12-10).

**The row is as old as the snapshot.** The agent reports the snapshot's `ts` as the row's `ts`, so
when Claude Code has not drawn its status line for two hours the row is dimmed. Until then it is
read as current. The agent finds the directory from its own environment. An agent that does not
share the CLI's `CLAUDE_CONFIG_DIR` looks in `~/.claude`. The same holds for the other two sources:
[How old a row is](#how-old-a-row-is).

⚠ **`~/.claude.json`'s `cachedUsageUtilization` is not read.** It looks like a free fallback, but:

- **It does not refresh in normal use.** On 2026-12-10 it was 9.9 and 6.2 days old on two hosts
  where Claude ran every day, and absent on a third.
- **What it held was already gone.** Its windows had already reset, so at best it adds nothing. At
  worst it shows a weekly number from days ago.
- **It holds more than the numbers.** The file keeps the account's id and other account metadata
  beside them.

### How old a row is

`usage[].ts` is when the numbers were taken, whatever the source:

| Source | `ts` |
|---|---|
| Session transcript | the `timestamp` of the line the limits were read from; where that cannot be read, when the file was last written to |
| Snapshot file | the snapshot's own `ts` |
| Running the CLI | when the CLI answered. One answer is served for fifteen minutes and keeps that time |

**The numbers are the account's, as the CLI on that host last heard them.** pdmux does not ask the provider. They change only
when the CLI gets an answer on that host, so a connected host where nobody uses the CLI keeps its last numbers until the window
resets. A new agent, a reconnect or a reload of the page brings no new ones.

**What the age means.** From one hour on the hosts table and the host's page say it, "measured 3h ago", and from two hours
on the value is dimmed. It is old, not wrong: at least that much of the window is used until it resets. Three things to know
when you read it:

- **It is counted on the server's clock.** Each heartbeat says how far the host's clock is off, and `ts` is moved by that. For up
  to one heartbeat after the server restarts nobody knows; a value is then as old as it was when the host last reported,
  by the host's own clock. What it is subtracted from is the browser's time, as for every other age on the dashboard.
- **Claude's can be older than it says.** The snapshot is dated when the status line was drawn, and an idle session draws the
  numbers it heard before.
- **A value whose source gave no time has no age.**

⚠ **A transcript is as old as the last session.** A weekly window is still open days after the CLI
last ran, so its numbers go out with the time of days ago, and the screens dim them. They used to
go out as taken now.

### When every window has reset

A window whose reset has passed is dropped. When every window a source reported is gone that way,
the row says so in `resetAt`, the time of the last reset, also when nothing runs
([`CONTRACTS.md`](CONTRACTS.md) C3). The agent sends it only when it knows:

- **A short window alone is not enough.** The status line wrapper writes `null` for a window the
  payload did not mention, whether the account has none or Claude Code had not heard of it. Five
  hours that are over then say nothing about the week.
- **A CLI that was asked has the last word.** A transcript with no open window sends the question to
  the CLI. When that gives no answer, an error or no window, what is left is not known, and the old
  transcript does not speak for it.
- **`ts` is never after the reset.** An idle Claude Code session redraws its status line with the
  limits it last saw, and the snapshot is dated by the redraw.
- **30 days after the reset it stops.** The CLI may be signed out by then, or used in a way that
  source does not see.

### Which account the numbers belong to

Two hosts signed in to one subscription draw from one budget, so the server groups usage
by **provider + account label**. The label comes from one of two places, in this order:

1. **The snapshot's `account`** — an optional string a wrapper may write beside the windows
   (`{"five_hour":{…},"account":"work"}`). The agent passes it on as `usage[].account`.
2. **The host's own label for the provider**, set by a person in the host settings.

⚠ **Never from a credential file.** Every CLI keeps an account id or an e-mail somewhere
beside its token, and reading it would be the easy answer. It is the same exposure §1 rules
out for the budget itself: the agent would open the file that holds the token to learn one
word a person can type once. A host with neither label simply has no account, and its usage
is not grouped with anyone's.

### One account on several hosts

Each host reports what its own CLI last heard, so two hosts with one account can hold different numbers: 82% used on one, and
63% on another whose CLI has been idle. Where the provider and the account label are the same, every screen and `session.pick`
use one value for all of them (`accountUsageByHost` in `@pdmux/core`):

1. **Of one window, the most used counts**, with the time that number was measured. Usage only grows until the window resets, so
   the higher number is the later one, whatever the two times say. Resets up to fifteen minutes apart are one window.
2. **A window that is open beats one that has reset**, and beats a report that every limit has (`resetAt`).
3. **Two open windows with different resets are two accounts** under one label: an account has one window of a kind at a time.
   They are not joined, and each host shows its own. The exception is a window that began after the other was last
   measured: the provider replaced it early, and the new one counts.
4. **A limit without a reset time** goes by when it was measured. Against a window known to be open it counts only when it is both
   later and higher.
5. A host where the CLI cannot be read, or where only the label is set, shows the account's value. A host that is not connected shows
   none.

**To join hosts, give them the same account label** in their settings. Without a label, or with another one, a host goes by its
own numbers.

When the provider lowers the usage in the middle of a window and keeps its reset time, the higher number stays until that reset.

⚠ **The joining is done for a reader, from the hosts that reader may see**: in the browser from its own host list, where a host shared
through a team stands alone, and in a workflow from the hosts of the run's organization. A value from another host says that it is
from another, and does not name it. `GET /api/hosts`, the database and the MCP tool `host_usage` keep what each host
measured itself.

---

## 3. ⚠ What happens when it changes, and how you find out

**It does not quietly become zero.** When a format moves, the parser returns an empty list,
and then:

- the fallback (running the CLI) tries to answer — the values keep coming and **only the
  cost goes back to the old level**
- if the fallback cannot answer either, a `usage.unavailable` diagnostic appears on the card
- if processes are running but no window comes back, one line lands in the log:
  `Usage provider is running but reported no budget provider=<id> processes=<n>`

**So the thing to watch is not "there are no values" but "the values got expensive
again"**, because the fallback pays for this failure in resources instead of in data.
To check:

```bash
# what the agent spawns during a collection cycle — zero is correct
pgrep -P "$(pgrep -f 'pdmux-agent run')"
```

⚠ **Look at the whole process tree.** Counting only direct children is wrong — that CLI's
launcher re-spawns a native binary, so the real cost sits in the **grandchildren**. Missing
this made a measurement off by **2.8×**.

---

## 4. How to find the format again once it moves

If the format has moved, look for it in this order. This is how it was actually found.

### ① Work backwards from a real value — the most reliable

Take a number visible on screen right now (especially an **epoch integer** like
`resetsAt`) and search the CLI's whole home directory for it.

```bash
grep -rl "<the resets_at value>" ~/<that CLI's home> 2>/dev/null
```

⚠ **Do not be fooled by your own transcript.** An AI session's log contains **the value you
just printed while investigating, and the source you just read**. This caught us twice —
once a field name from source code, once a value printed a moment earlier, both showing up
as hits. **Exclude your own session file and count again.** Zero hits means the answer is
"it is not written to disk".

### ② Read the source if it is public

For a public CLI, check in its repository where the limits live. One kept them in memory
only (no disk cache), and the backend lookup path plus the headers it needed were right
there in the source. **A hosting provider's code-search API is faster than the browser** —
the web UI blocks code search without a login.

⚠ **Do not assume it is public.** One repository held only documentation, plugins and
examples — **no implementation**. Go to ③.

### ③ Read the installed artifact

Payload documentation is sometimes embedded in a binary's strings — that is exactly how the
statusline payload's field descriptions were found. Even with no source you can learn
**what comes out where**.

### ④ Where the fix goes

It ends inside `agent/internal/usage/`. The server, the contract and the UI are not
touched — what this package emits is a normalised list of windows, and that shape is our
contract.

| What changed | Where |
|---|---|
| transcript path or fields | `rollout.go` |
| snapshot keys | `snapshot.go` |
| RPC method or response | `rpc.go` |
| which CLI uses which method | `registry.go` |
| the order that prefers the cheap path | `fallback.go` — ⚠ **the order IS the saving** |

Adding a new CLI **does not require touching the agent**: an unknown id falls through to
the generic snapshot path, so a wrapper that writes one small JSON is enough.

---

## 5. For whoever comes next

- **"This CLI has a `usage` command, let's use that" is undoing the work.** Execution cost
  is why this document exists.
- **Do not delete the fallback.** It is the only answer on a host where transcripts are off
  or that CLI has never been run.
- **Do not move the fallback forward.** If the cheap path answers, the expensive one must
  not be called, and a spec locks that ordering directly (TC-PDAGENT-110). Asking both
  erases the saving.
- **Do not document the format as if it were a contract.** What is written here is an
  **observation**. The parser searching down for fields rather than pinning a path is the
  same idea — it keeps finding the answer when another wrapper layer appears above.
