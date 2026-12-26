# Work claims

People and AI coding CLIs on several machines often work on the same repository at once. A
work claim is a session saying what it is working on: a repository, an issue key, a branch,
the paths it means to change and the stage it is at. pdmux compares the claims of one
organization and shows where two of them can touch the same file, on the home page, over
MCP and as a notification.

⚠ **A claim is a signal, not a lock.** pdmux never merges, resolves, blocks or stops anything
because of a claim. An overlap is shown and announced; what to do about it is a person's
call. Nothing here approves anything either: workflow approvals, dispatches, pushes and
deploys do not read claims.

## 1. What a claim holds

| Field | What | Limits |
|---|---|---|
| owner | the session that set it: host, `native` or `tmux`, and the session id (a native UUID or a tmux id such as `$3`) | one claim per session and repository |
| repo | the repository's name as people write it, such as `github.com/owner/name` | trimmed, compared without letter case, at most 200 characters, no user name or token in a remote URL, no unsafe character (below) |
| issue | an issue key such as `PD-42` | optional, at most 200 characters (code points), as long as any subject key a run carries, no unsafe character |
| branch | the branch name | optional, at most 200 characters, no unsafe character |
| paths | path patterns (§2) | 0 to 50 patterns of at most 300 characters, 512 segments together; empty means the whole repository |
| stage | `plan`, `implement`, `review` or `merge` | one of the four |

⚠ **Only names are stored.** No file contents, no diffs and no free-text field: a claim says
what is being worked on, never how. A request with any other field is refused
(`VALIDATION_ERROR`). The session's name is copied when the claim is set and follows a
rename on the next heartbeat.

⚠ **No text of a claim holds an unsafe character.** Every session of the organization reads a
claim, `pdmux-agent claim check` prints another session's in a terminal, and the program reading
it is often a model, which reads characters no screen shows. Unsafe is:

- a character of the Unicode categories Cc, Cf, Zl and Zp, and every default-ignorable code
  point: controls (ESC starts an escape sequence), direction overrides and isolates, zero-width
  characters, the soft hyphen, the combining grapheme joiner, Hangul fillers, variation selectors,
  the interlinear annotation characters, the line and paragraph separators, and the tag
  characters (U+E0000 to U+E007F), which are invisible and read;
- half of a character (a lone surrogate);
- more than 8 combining marks in a row.

So ordinary emoji keep working, U+FE0F is allowed directly after a symbol outside ASCII (such as
a heart) or between a keycap's digit and U+20E3, and U+200D directly after such a symbol or such a
U+FE0F. No ASCII symbol (`+`, `<`, `=`, `>`, `|`, `~`, `^`, the backtick) has an emoji form, so
neither is allowed after one.

These are refused in the repository, the issue, the branch and every pattern
(`CLAIM_REPO_INVALID`, `CLAIM_ISSUE_INVALID`, `CLAIM_BRANCH_INVALID`, `CLAIM_PATH_INVALID`), also
when a workflow fills them in. The session's name is not refused, since the session chose it: it
is stored and shown with the same characters removed. The agent removes them from what it prints,
so a claim an older server stored cannot reach a terminal as it was. The server and the agent
are tested against one set of cases (`packages/core/test/fixtures/unsafe-text.json`). Which
characters are combining marks and symbols comes from each side's Unicode tables, and those differ
(the agent's are Unicode 15.0, the server's 17.0; 922 code points, nearly all added since 15.0):
for them only what the agent prints can differ, no note becomes empty that way, and no claim is
compared after cleaning.

A workflow sets its session's claim with a `claim.set` step ([WORKFLOWS.md](WORKFLOWS.md) §3.11):
the claim is the session's, like one its CLI set, and a claim the run created ends with the run's
lease on that session. A dry run sets and releases nothing and so tells nobody; it only compares
(WORKFLOWS.md §5.6). A run as an owner of its own, with no session, is reserved in the table
(exactly one owner kind per row) and not used.

## 2. Path patterns and overlap

A pattern is a path relative to the repository root, `/` between segments:

- `*` inside a segment matches any characters except `/` (`src/*.ts`, `*.md`).
- `**` as a whole segment matches any number of segments, none included (`src/**`, `**/test/*`).
- No leading `/`, no empty, `.` or `..` segment, no `\`, no unsafe character (§1), and `**` only as
  a whole segment. A refusal names the rule and the pattern's place in the list.

Two claims **overlap** when they are in the same repository, belong to different owners and
some pair of their patterns can name the same file. The comparison is exact: it answers yes
only when there is such a path and always finds one when there is (`claimPatternsIntersect`
in `@pdmux/core`, checked against every path up to a set length by brute force). Each overlap
carries the pattern pairs that meet, at most five.

## 3. How a claim ends

- **Its lifetime runs out.** A claim lives 24 hours unless set with `ttlSec` (60 seconds to 7
  days), and setting it again starts the lifetime over. A sweep removes expired claims every
  minute; an expired claim is not listed or compared even before the sweep.
  - **While its session works the claim lives on.** A heartbeat that lists the session as `busy`,
    `waiting` or `draft` ([`AUTOMATION.md`](AUTOMATION.md) §2.2) when less than half of the lifetime is
    left moves the end to one lifetime from then, so a claim set for 10 minutes never has more than 10
    minutes left (one that was set before 0.27.0 is renewed as if it was set for 24 hours). The list and `GET /claims` show the later end. A session at rest, or one whose agent
    gives no activity, gets none, and a claim that ended is not brought back.
  - **At most 7 days after its session last set it.** A forgotten claim of a session that never rests
    ends too. Only a set moves `updatedAt`: a renewal changes neither that nor the revision, and
    announces no overlap again.
- **Its session ends.** The host's heartbeat is where pdmux learns that, with the rules the
  automation permissions use ([`AUTOMATION.md`](AUTOMATION.md) §1):
  - a tmux claim ends on the first heartbeat that does not list the session. A tmux that does
    not answer ends nothing, because the agent keeps sending the last list it read;
  - a native claim ends on the first heartbeat that does not list the session and either says
    that the session engine answered (`nativeListed`, agent 0.1.54) or lists another native
    session. The agent leaves native sessions out when the engine does not answer, so without
    that word a heartbeat without any native session proves nothing, and the claim ends with
    its lifetime. A host can run several engines after an update; when one of them does not
    answer the agent says so (`nativeListed: false`), and no native claim ends, whatever the
    others listed;
  - a claim ends on the first heartbeat that shows its session's id on another session. After tmux or the machine
    starts again a new session can have the number of an old one, and a native session comes back with a new shell;
    the host says when each session was made, and another time is another session. An agent that does not say it
    (0.1.54 and before) leaves the claim to the id, as before;
  - a heartbeat at the protocol's limit of 256 sessions may have been cut, and what it leaves out ends nothing.
- **It is released** by its session, or by an administrator (§5).
- **Its host goes.** Deleting a host deletes its claims. A host moved to another organization
  ends its claims in the old one: a claim never leaves its organization.

## 4. Where overlaps show

- **Home.** A quiet section, drawn only when the organization has a claim, grouped by
  repository (the one with an overlap first). A row shows the issue key, the session and its
  host, the branch, the stage as one word, the number of patterns (the list on hover, or on a
  tap on a touch screen) and when it was last set. A row that overlaps carries one warning
  chip naming the other session; its explanation lists the pattern pairs. Nothing else in the
  section is coloured, and overlaps are not counted in "waiting for you" or any badge. The
  first eight rows show; the rest are one tap away.
- **The notification `claim.overlap`** (warning), through the server's notification rules and
  targets like every pdmux event ([`NOTIFICATIONS.md`](NOTIFICATIONS.md)). It names the two
  sessions and their hosts, the repository, the issue keys and up to three pattern pairs. It
  is sent when a claim is created or its content changes and overlaps another, once per pair
  of claims until either side changes or ends: setting a claim again unchanged sends nothing.
  A notification leaves the server, so like every notice it carries names only. It is an
  operator event only: it does not reach personal notifications or start a workflow.
- **A session note** ([`SESSION-NOTES.md`](SESSION-NOTES.md)) to the session whose claim the new
  or changed one overlaps, from pdmux, with the notification's sentence: one note about each
  session it overlaps, which a newer overlap with that session updates. It is unread again only
  when the overlap itself changed (the repository or the overlapping paths), at most once in 10
  minutes. Not left when that session turned its notes off.
- **The answer to a set or a check**, and the list, carry the overlaps with their pairs.

## 5. Who may change a claim

Every route and tool works in the caller's organization. A host or claim of another
organization answers the same 404 as one that does not exist.

- Setting, checking and listing are open to every member.
- **A claim is changed and released by its own session.** The caller names the session; a
  release that names another session is refused (`CLAIM_OWNER_MISMATCH`).
- **An administrator can force a release** (`force: true`, the release button on the home
  page). It is audited as `claim.release.force`. The session itself is not touched.

**What "its own session" means depends on the path.**

| Path | Who says which session is calling |
|---|---|
| HTTP routes, MCP tools | the caller, by naming the session in the request |
| `pdmux-agent claim` (§8) | the host's agent, from the calling process; the caller cannot choose |

⚠ **The own-session rule is a convention for API and MCP callers, not a security boundary.**
Any member can name any session of the organization, so the rule stops mistakes, not a member
who means to. What makes it accountable is that every change is audited with the person
behind the call: `claim.set`, `claim.release`, `claim.release.force`, and `mcp.tool.claim_set`
and `mcp.tool.claim_release` for the tools. The audit keeps the repository, the issue key, the
stage and the number of patterns, **never the patterns** or the branch.

A session finds its own id with `echo $PDMUX_SESSION_ID` in a native session, or
`tmux display-message -p '#{session_id}'` in tmux. From a shell inside the session, the agent's
`claim` command (§8) needs no id at all. A claim names a running session: the
session must be in its host's last heartbeat (`CLAIM_SESSION_NOT_FOUND` otherwise).

## 6. HTTP routes

| Route | Does |
|---|---|
| `GET /claims` | every live claim of the organization, each with the claims it overlaps |
| `PUT /claims` | sets the session's claim on a repository (`hostId`, `backend`, `sessionId` or `tmuxId`, `repo`, `issue?`, `branch?`, `paths?`, `stage`, `ttlSec?`); answers the claim, its overlaps, `created` and `changed` |
| `POST /claims/check` | the overlaps a set of paths would have; writes nothing. Naming the asking session leaves its own claim out |
| `POST /claims/{claimId}/release` | releases a claim: the owning session in the body, or `{ "force": true }` for an administrator |

Errors use the standard envelope. The routes have their own request budget, `claims`, 120
requests a minute for each caller, so a CLI that sets its claim often does not spend the
general budget. An organization holds at most 500 live claims (`CLAIM_LIMIT_REACHED`).

## 7. MCP tools

| Tool | Tier | Does |
|---|---|---|
| `claims_list` | read | as `GET /claims` |
| `claim_check` | read | as `POST /claims/check` |
| `claim_set` | operate | as `PUT /claims`, the session as arguments |
| `claim_release` | operate | releases the named session's claim on a repository |

The session is always an explicit argument; there is no "my session" the server could guess.
Each description says how a CLI finds its id and that a claim is a signal, not a lock or an
approval, and `pdmux_whoami` says the same. A forced release is not a tool. See
[`MCP.md`](MCP.md) §14.

## 8. From a shell: `pdmux-agent claim`

A program running in a session (a coding CLI, a script, a person at the prompt) can set, check
and release its session's claim without a token and without naming the session:

```bash
pdmux-agent claim set     --repo org/app --stage implement --issue '#61' --path 'src/claims/**'
pdmux-agent claim check   --repo org/app --path 'src/claims/**'
pdmux-agent claim release --repo org/app
```

To tell the other session something, leave it a note: `pdmux-agent note send --claim <claim-id>`, or
by name with `pdmux-agent note send --to '<name>@<host>'`, where `pdmux-agent note who` lists the
sessions that can be left one ([SESSION-NOTES.md](SESSION-NOTES.md) §5). `--claim` with a claim that
ended is refused (`CLAIM_NOT_FOUND`), and the message names those two commands. Where `pdmux-agent` on the
`PATH` is an older file that knows none of these, run the agent by its full path; `doctor` says which
file it is.

| Flag | |
|---|---|
| `--repo` | the repository, as `PUT /claims` takes it (required) |
| `--stage` | `plan`, `implement`, `review` or `merge` (required for `set`) |
| `--issue`, `--branch`, `--ttl` | as `PUT /claims` (`--ttl` in seconds) |
| `--path` | one path pattern; repeat it for more |
| `--session` | optional: the id this shell believes it runs in; the agent refuses the request when it finds another |
| `--json` | print the whole answer as JSON instead of a summary |

A value no request can carry (a `--ttl` below 60, an empty `--path`, a name that is too long) is
refused before anything is sent, with exit code 2 and one line that names the option and its
bounds.

| Exit | Meaning |
|---|---|
| 0 | done; for `check`, no overlap |
| 1 | `check` found an overlap (a `set` that overlaps is still done, and exits 0) |
| 2 | bad arguments |
| 3 | the agent or its server cannot be reached right now |
| 4 | refused; the reason's code and message are on stderr, as `pdmux-agent claim: CODE: message` |

**How the session is found.** The command asks the host's running agent over a unix socket in
the agent's state folder (`agent.sock`; folder 0700, socket 0600). The kernel tells the agent
the caller's user and process id. The agent:

1. refuses a caller running as another user (`LOCAL_PEER_REFUSED`);
2. walks up the caller's parent processes to the first one that starts a session: a pane of
   the agent's tmux server, or the shell of a native session;
3. refuses a caller outside every session (`LOCAL_NOT_IN_SESSION`), and a caller whose
   `--session` names another session than the one found (`LOCAL_SESSION_MISMATCH`);
4. asks the server over its own connection, as that session on its host.

**More than one agent on a machine.** A default agent and named instances
(`install --instance`) each have their own socket. `claim`, `lease`, `note` and the hooks ask
the default one first. If it answers `LOCAL_NOT_IN_SESSION`, they ask the other agents installed
for this user, in the order `pdmux-agent instances` lists them, and take the first that answers
anything else. A timeout or a broken answer ends the search, so a change is never made by two
agents. With `PDMUX_STATE_DIR` set, only that agent is asked.

When the default agent does not answer at all, it depends on the session:

- A native session belongs to one agent, so the others are asked. If the session's own agent is
  the one that is away, the command exits 3 and names that agent's socket.
- A tmux session is known to every agent of the user, since they see the same tmux server. The
  default agent has it, and nothing goes to another agent while it restarts: the command exits 3,
  and `note wait` and the hooks go on once it is back. The others are asked only where no default
  agent is installed.

An agent that could not look for the session (tmux or the session engine gave no answer) says
`LOCAL_BUSY`: nothing was done, ask again.

A socket path longer than the system allows (107 bytes on Linux, 103 on macOS) cannot be
listened on; `pdmux-agent doctor` says so. Give that agent a shorter `PDMUX_STATE_DIR`.

The server answers with the same service and rules as the HTTP routes: the same limits, the
same overlap notification, the same audit entries (`claim.set`, `claim.release`) with the
session and `via: agent` added, never the patterns. The agent's requests have their own budget:
60 a minute for each host (`LOCAL_RATE_LIMITED`), shared by `claim` and `lease can` and by a
session's notes when it sends one or asks whom it can leave one for. What an AI CLI asks by itself, its notes, their count
and the turns of its chat, is not in it: that has budgets of its own (SESSION-NOTES.md §3), so busy sessions cannot make a
`claim check` or a `lease can` that gates a push answer `LOCAL_RATE_LIMITED`.

⚠ **This stops a session from acting as another by mistake. It is not a security boundary.**
Processes of one user can already write to each other's terminals; the agent's check only
makes sure a claim set from a shell lands on the session that shell runs in. A process whose
parent has exited (a daemon, `nohup … &` after the shell closed) has no session to find and is
refused. The command never reads the agent's token or configuration, and nothing secret is in
its arguments.

What it needs:

- An agent of 0.1.48 or newer, running, on a system that can name a socket's caller (Linux and
  macOS). On any other system the agent opens no socket, and the command exits 3.
- A server that answers local requests. An older server stays silent; the agent waits 5 seconds
  and the command exits 4 with `LOCAL_SERVER_UNSUPPORTED` ("this server does not support it").
  The agent then remembers it: later commands on the same connection get the same answer at
  once, until the agent next connects.
- The session in its host's last heartbeat, as for every claim. A session opened a moment ago is
  not in it yet: the agent then sends a fresh heartbeat and asks once more, so the command
  answers `CLAIM_SESSION_NOT_FOUND` only when that second answer says so too.

## 9. Seen overlaps

A claim is what a session says. A **seen overlap** is what pdmux sees in the hosts' Git reports:
two checkouts of one repository on different hosts of the organization, both with changes not
yet committed, with at least one changed file the same. It needs no claim, and nothing is
blocked, refused or announced because of it: no notification, no session note, no badge.

- **One repository** means the same address. Each host makes it from the checkout's `origin`
  remote (else its only remote; none when there are several or none) as `host/path`: the ssh,
  scp-like and https forms give the same text, the host is lower-case, `.git`, a trailing slash
  and the scheme's own port are dropped, and user, password, token, query and fragment never
  leave the host ([AGENT_GO.md](AGENT_GO.md) §9). A local path, a `file:` address, a remote helper (`ext::`, `gcrypt::`) or a loopback host gives none.
  The server checks the form again (at most 200 characters, no unsafe character as in §1) and
  compares addresses without letter case. A folder name is never used. An older agent sends
  no address, so its checkouts take no part.
- **Changed files** come from the working diff the host last reported (staged, unstaged and
  untracked paths). The host caps that diff in size and counts the files it left out; when a
  list was cut, the number of same files is "at least".
- **Fresh** means the report is at most two Git passes of the organization old, and never less
  than 5 minutes (120 s passes give 5 minutes): one missed pass does not hide an overlap, and a
  host that stopped reporting does not keep one.
- **Bounds.** 500 files per checkout, 40 checkouts and 20 pairs per answer, 10 file names per
  pair; past a bound the answer says there are more. It is computed when asked and not stored.
- **Where.** `GET /claims` and `claims_list` answer `seen` next to `claims`:
  `{ overlaps: [{ repo, a, b, sameBranch, files, count, countAtLeast }], more, freshSec }`, where
  `a` and `b` name the host, the checkout's folder and its branch. The same branch is said, not
  required. A member sees them for every host of the organization, as with the repository list.
- **A read key** gets the pairs without `repo` (the address) and `files`: both are Git content
  ([MCP.md](MCP.md) §2). No other answer carries the address; the repository list does not.
- **On home** the claims section draws them under the claims with a heading of their own
  ("Same files changed, found by pdmux"), and the section appears for them alone when nothing
  is claimed. A row names the repository's address, the two hosts, the branch when both are
  on the same one, and the same files: the count first ("at least" when a list was cut), then
  up to 10 names and how many more. A note under the heading says no session said it and how
  recent the reports are (`freshSec`). It is quiet: no colour, no count in the heading or any
  menu, no notification. The page reads `GET /claims` again once a minute while it is shown,
  because a host's Git report sends no `claims.changed`. Without names (`files: null`) a row
  says the count alone, and the folder name stands in for a missing address.
