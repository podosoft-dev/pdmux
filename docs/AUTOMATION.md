# Automated input into sessions

pdmux can put work into a terminal session on a person's behalf: paste a prompt into an AI
coding CLI that is waiting for one, start such a CLI in an empty shell, or read a session's
screen. [Workflows](WORKFLOWS.md) and MCP clients use this; a person never needs it to type.

⚠ **This is the one place pdmux types into a terminal itself.** Everything else forwards a
person's keys, and the rest of the product is built on never sending a key to the program in a
pane (renaming, scrollback and copy mode all avoid it). Automated input is a deliberate
exception, so it is off by default, allowed per session, and written only while the session is
still what the agent judged it to be.

## 1. Four switches, all of which must be on

| Switch | Who sets it | Default | Refusal |
|---|---|---|---|
| `automationEnabled` application flag | server administrator (Settings → Application) | **off** | 403 `AUTOMATION_DISABLED` |
| Pause automation (fleet settings) | fleet administrator | not paused | 409 `AUTOMATION_PAUSED` |
| Allow automated input, per session | any member who can reach the host (pane menu) | not allowed | 409 `SESSION_AUTOMATION_OFF` |
| `"dispatch": false` in the agent's config | whoever administers the host | absent (on) | `DISPATCH_DISABLED` |

The pause is the emergency stop: one click stops every dispatch in the organization without
touching each session's permission. A damaged pause setting reads as **paused**, and an
unreadable application flag reads as **off**; both fail closed.

The host-local switch exists because the host's administrator may not be the person who runs
the dashboard. It is enforced by the agent, so no server setting can override it.

## 2. What the agent checks before it writes

The server decides **whether** a request may run. The agent decides whether the session is
still in a state where writing is safe, and writes nothing otherwise:

- **`send` goes only to an AI CLI that is idle.** A shell, another program (an editor, a dev
  server) or a CLI that is busy, asking a question or holding a draft gets `NOT_READY`. Text is
  never typed into a shell prompt.
- **`start` goes only to an empty shell**, with the model, effort and permission mode given
  (`default`, `acceptEdits`, `bypass`). The values become words of a command line, so they are
  limited to `[A-Za-z0-9._:/@-]`. The agent waits until the CLI is ready for a prompt and
  reports `START_WAITING` when it stops to ask something first (a trust dialog, for example).
- **Compare, then write.** The agent records the session's output and input sequence numbers and
  its foreground process group when it judges the session. The native session engine writes
  only if all three are unchanged, and checks again under its lock immediately before the bytes
  reach the terminal. A person who types in between, or a CLI that exits back to its shell,
  makes the write refuse itself.
- **Pasted, not typed.** Text goes in as one bracketed paste when the program asked for that
  mode, and multi-line text is refused when it did not. Control characters other than newline
  are refused. The limit is 4084 bytes, a terminal's unread-input buffer less the paste markers.
- **Enter is confirmed.** After the paste shows in the input box the agent presses Enter, and
  presses it once more only while the text is still visible (some CLIs drop an Enter that
  arrives with a paste). `PASTE_UNCONFIRMED` and `SUBMIT_UNCONFIRMED` say which step did not
  happen.
- **One at a time.** One dispatch per session and four per host; more get `SESSION_BUSY` or
  `AGENT_BUSY`, which the server retries.

A session in a session engine older than this feature takes no automated input
(`SESSION_ENGINE_UPDATE_REQUIRED`); it can still be read with `screen`. A new session after an
agent update runs in the new engine. tmux sessions are supported on a best-effort basis: tmux
offers no compare-then-write, so before the paste and again before Enter the agent re-checks
that the same pane is active, not in copy mode, and read by the same foreground process group.
The text reaches tmux on standard input, never on a command line other local users can read.

### 2.1 How the agent knows an AI CLI: profiles

What "idle", "busy" and "asking" look like on a CLI's screen, which process is that CLI, and how
`start` runs it are data, not code: one **profile** per CLI. The built-ins (`claude`, `codex`,
`opencode`, `gemini`) have one source, `packages/protocol/src/ai-profiles.ts`.

- **One copy, pinned.** `bun run --cwd packages/protocol schema:build` writes it to
  `packages/protocol/schema/ai-profiles.json`; `go generate ./internal/protocol` copies that file
  into the agent, which embeds it, and records its sha256 (`AIProfilesSHA256`). A Go test compares
  the two, so a rule changed in TS and not regenerated fails the agent's suite instead of shipping
  an agent that reads screens by the old rule.
- **The patterns are RE2**, the syntax of Go's `regexp`: `(?P<model>…)` groups, no lookaround.
  Nothing on the TypeScript side runs them.
- **A server can add or replace profiles** in the agent's `config` (`aiProfiles`, at most 16): a
  new id is added, a built-in's id replaces that built-in. The schema checks lengths, not
  patterns, so the frame always applies.
- **An organization defines its own programs** under Settings → AI programs (`GET /ai-programs`,
  and `POST`, `PUT /ai-programs/:id` and `DELETE /ai-programs/:id` for administrators, each
  audited). A definition is the command, the argv words for a model, an effort and each
  permission mode (`{}` stands for the chosen value), process names, and optional RE2 patterns
  for the ready, busy and asking screens. The server turns it into a profile, sends the
  organization's profiles to its connected agents at once, and keeps a built-in's screen rules
  when a definition with that id leaves the patterns empty; deleting that definition restores
  the built-in. A program with no ready pattern can be typed but never finishes a `start`, so a
  workflow that starts it is refused (`PROGRAM_NOT_DETECTED`).
- **An empty model, effort or permission sends no flag.** The CLI then runs on its own default
  (its config, its account). A value the program has no flag for is refused when a workflow is
  saved (`PROGRAM_MODEL_UNSUPPORTED`, `PROGRAM_EFFORT_UNSUPPORTED`,
  `PROGRAM_PERMISSION_UNSUPPORTED`), and the editor shows the same problems before Save.
- **A profile that does not compile is off, and only that one.** The agent leaves it out, keeps
  the built-in of the same id if there is one, applies the rest of the config, and reports
  `ai.profile_invalid` on the host's card, naming the profile and the rule.

## 3. Holding a session: leases

A workflow that needs several steps in one session takes a **lease**. While it is held, only
requests that carry the lease id are accepted (`SESSION_LEASED` otherwise). A lease expires
(30 minutes by default, at most 4 hours) unless renewed.

If a person types into a held session, the lease is marked **intervened** and stops accepting
dispatches (`LEASE_INTERVENED`) until its holder releases it. The pane shows this, and its menu
can release the hold. The agent reports the last time a person typed in whole seconds, so a key
pressed in the same second the lease was taken counts as an intervention: a false one pauses a
workflow until somebody releases it, while a missed one would let it type over a person.

## 4. Every request goes through the job queue

A request is stored first (`session_dispatches`), then a job carrying only its id is put on the
`pdmux.session.dispatch` queue. The job handler re-checks the switches, takes the resources the
request needs, sends the frame to the agent and returns without waiting. The agent's result
settles the row.

- **Resources** are rows with a unique key in `automation_slots`: the session (one at a time),
  the lease, and the host's AI-start slot (one start per host at a time). A request takes all
  of them or none. One that cannot is left queued, and whoever releases a resource wakes the
  oldest waiter for it, so a session's requests run in the order they arrived.
- **Retries.** `AGENT_BUSY`, `SESSION_BUSY` and an offline host go back in line with a back-off.
  A queued request expires after 10 minutes.
- **No resending when the outcome is unknown.** If the agent goes silent, the paste or Enter is
  not confirmed, or the time runs out, the request becomes `needs-attention`, not a retry:
  typing the same prompt twice is worse than asking a person.
- **A sweeper** runs every minute. It wakes requests whose wakeup was lost, expires resources
  whose holder disappeared and closes old rows. Rows are kept for 30 days.
- **The text is kept only until an outcome.** A finished row keeps the length of what was sent,
  not the text.

A workflow's requests are dispatches like these, with `via: "flow"`; the workflow engine is
woken by their outcome instead of waiting for it. Its own command slots (`host:<id>:exec`) and
account slots are rows of kind `flow` in the same table. See [`WORKFLOWS.md`](WORKFLOWS.md).

⚠ **One API replica.** Agent sockets and the timers that notice a silent agent live in the API
process. With more than one replica, a request would have to be handed to the process that holds
the host's socket; that path does not exist yet.

## 5. HTTP routes

All under the authenticated API. Targets are named by id: `{ backend: "native", sessionId }` or
`{ backend: "tmux", tmuxId: "$3" }`, because a name can change under a running workflow.

| Route | Does |
|---|---|
| `POST /terminal/:hostId/sessions/automation` | allow or stop automated input in a session (stopping also ends its lease) |
| `POST /terminal/:hostId/sessions/send` | paste `text` into an idle AI CLI, `submit` presses Enter |
| `POST /terminal/:hostId/sessions/start` | start `program` with `model`, `effort`, `permissionMode`, `cwd` |
| `POST /terminal/:hostId/sessions/screen` | read the session's screen as plain text |
| `POST /terminal/:hostId/sessions/lease` | take a lease (`ttlSec`, 60 to 14400) |
| `POST /terminal/leases/:leaseId/renew` · `DELETE /terminal/leases/:leaseId` | renew or release |
| `GET /terminal/dispatches/:dispatchId` | a request's current state |

`send`, `start` and `screen` wait up to `waitMs` (default 20 s) for the outcome and answer 202 with
the dispatch when it has not arrived yet. A refused request is still a 200 with
`status: "refused"` and a `code`: the request was handled, the session was not ready. Starting a
CLI in `bypass` mode, where it asks before nothing, needs a fleet administrator.

The host list (`GET /hosts`) carries `automation: { enabled, lease, pending }` on each session a
person has allowed.

## 6. MCP tools

| Tool | Tier | Does |
|---|---|---|
| `session_find_free` | read | sessions that are allowed, not held, with nothing waiting, in the state asked (`idle` AI CLI or empty `shell`) |
| `session_dispatch_status` | read | a dispatch's state |
| `session_send` · `session_screen` · `session_lease` · `session_release` | operate | as the routes above |
| `session_start_agent` | operate; `bypass` needs admin | as the route above |

A host outside the token's scope is not found, never forbidden. `host_sessions` reports each
session's id, what runs in it and whether automated input is allowed, so a model can pick a
target without guessing.

## 7. What is recorded

Allowing and stopping are audited as `session.automation.enable` / `.disable`. Each request is
audited as `session.dispatch.<action>` and its outcome as `session.dispatch.<status>`, with the
target, the length of the text and the result code.
**Never the text** — a prompt can carry anything. MCP tool calls follow the same rule.
