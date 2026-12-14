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
| repo | the repository's name as people write it, such as `github.com/owner/name` | trimmed, compared without letter case, at most 200 characters, no user name or token in a remote URL |
| issue | an issue key such as `PD-42` | optional, at most 64 characters |
| branch | the branch name | optional, at most 200 characters |
| paths | path patterns (§2) | 0 to 50 patterns of at most 300 characters, 512 segments together; empty means the whole repository |
| stage | `plan`, `implement`, `review` or `merge` | one of the four |

⚠ **Only names are stored.** No file contents, no diffs and no free-text field: a claim says
what is being worked on, never how. A request with any other field is refused
(`VALIDATION_ERROR`). The session's name is copied when the claim is set and follows a
rename on the next heartbeat.

A workflow run as an owner is reserved in the table (exactly one owner kind per row) and not
used yet.

## 2. Path patterns and overlap

A pattern is a path relative to the repository root, `/` between segments:

- `*` inside a segment matches any characters except `/` (`src/*.ts`, `*.md`).
- `**` as a whole segment matches any number of segments, none included (`src/**`, `**/test/*`).
- No leading `/`, no empty, `.` or `..` segment, no `\`, no control characters, and `**` only as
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
- **Its session ends.** The host's heartbeat is where pdmux learns that, with the rules the
  automation permissions use ([`AUTOMATION.md`](AUTOMATION.md) §1):
  - a tmux claim ends on the first heartbeat that does not list the session. A tmux that does
    not answer ends nothing, because the agent keeps sending the last list it read;
  - a native claim ends only on a heartbeat that lists at least one other native session. The
    agent leaves native sessions out when the session engine does not answer, without saying
    so, so a heartbeat without any native session proves nothing. Otherwise a native claim
    ends with its lifetime;
  - a heartbeat at the protocol's limit of 256 sessions may have been cut, and ends nothing.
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
- **The answer to a set or a check**, and the list, carry the overlaps with their pairs.

## 5. Who may change a claim

Every route and tool works in the caller's organization. A host or claim of another
organization answers the same 404 as one that does not exist.

- Setting, checking and listing are open to every member.
- **A claim is changed and released by its own session.** The caller names the session; a
  release that names another session is refused (`CLAIM_OWNER_MISMATCH`).
- **An administrator can force a release** (`force: true`, the release button on the home
  page). It is audited as `claim.release.force`. The session itself is not touched.

⚠ **The own-session rule is a convention for API and MCP callers, not a security boundary.**
Any member can name any session of the organization, so the rule stops mistakes, not a member
who means to. What makes it accountable is that every change is audited with the person
behind the call: `claim.set`, `claim.release`, `claim.release.force`, and `mcp.tool.claim_set`
and `mcp.tool.claim_release` for the tools. The audit keeps the repository, the issue key, the
stage and the number of patterns, **never the patterns** or the branch.

A session finds its own id with `echo $PDMUX_SESSION_ID` in a native session, or
`tmux display-message -p '#{session_id}'` in tmux. A claim names a running session: the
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
