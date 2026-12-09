# Workflows

A workflow is a saved graph of steps that runs on the fleet as the person who owns it: pick a free
shell, start a coding CLI in it, give it a prompt, wait until it is done, run the tests, ask a
person, give the session back. It starts from a button, a schedule or a webhook. This document is
the engine (milestone M3a) and, in §11, the screens that read it.

Workflows sit on top of [automated input into sessions](AUTOMATION.md): every prompt, start and
screen read a workflow makes is a session dispatch, through the same queue, slots, leases and
switches. A workflow adds the order, the waiting and the people in between.

⚠ **A workflow acts on hosts with nobody watching.** It runs with its owner's authority on a
schedule or from somebody else's request. Everything below that looks like friction — approval
before a webhook's run, authority read again at every step, never resending what may have
arrived — exists because of that.

## 1. Switches

| Switch | Who sets it | Default | Effect |
|---|---|---|---|
| `workflowsEnabled` application flag | server administrator | **off** | off: no run starts (403 `WORKFLOWS_DISABLED`) and no step runs; reading, editing and cancelling still work |
| `automationEnabled` application flag | server administrator | off | session steps fail with `AUTOMATION_DISABLED` |
| Pause automation (fleet settings) | fleet administrator | not paused | no new step starts; steps already waiting keep waiting |
| Allow automated input, per session | a member | not allowed | `session.pick` never chooses the session |

An unreadable `workflowsEnabled` reads as **off**. Turning either switch back on resumes runs
within a minute (the sweeper looks again); nothing is lost while they are off.

**Server only.** The desktop app does not load the workflow module, the same as VM providers:
whether a laptop should act on hosts unattended is a decision of its own.

## 2. The definition: `pdmux.workflow/v1`

```json
{
  "schema": "pdmux.workflow/v1",
  "name": "Fix an issue",
  "inputs": [{ "key": "issue", "label": "Issue", "type": "text", "required": true }],
  "hostScope": { "tags": ["lab"] },
  "concurrency": { "maxRuns": 1 },
  "allowBypass": false,
  "nodes": [
    { "id": "start", "type": "trigger.manual", "config": {}, "position": { "x": 0, "y": 0 } },
    { "id": "pick", "type": "session.pick", "config": { "want": "shell", "program": "claude" }, "position": { "x": 0, "y": 100 } }
  ],
  "edges": [{ "id": "e1", "from": "start", "to": "pick", "when": "success" }]
}
```

- **Exactly one trigger, and it is the root.** Every other node is reachable from it.
- **Edges carry `when`**: `success`, `failure`, or a branch of the source node (`idle`/`waiting`
  for `agent.wait`, `true`/`false` for `condition`, an option id for `approval`).
- **Nodes may set** `timeoutMs`, `retry: { attempts, delayMs }` and `onError: "stop" | "continue"`.
- **Validation is all-or-nothing and per node.** `parseWorkflow` in `@pdmux/core` reports every
  problem with its path and node id: unknown node types and fields, cycles, orphans, a second
  trigger, an edge condition the node cannot produce, a template that names an input or node that
  is not there. A definition with any problem is not saved, and the API answers 400
  `WORKFLOW_INVALID` with the list in `details.issues`.
- **Templates are path substitution, nothing else**: `{{ inputs.x }}`, `{{ trigger.body.x }}`,
  `{{ nodes.<id>.output.y }}`. No expressions, no functions, no code. A path that does not resolve
  is an error and the step does nothing.
- **A host command is not a template.** `host.exec`'s `command` is fixed when the workflow is
  saved; only its arguments and working directory are filled in.
- Saving a changed definition makes a new **version**. A run keeps the version it started with;
  export gives the saved document, and importing it gives the same definition.

Limits: 100 nodes, 200 edges, 32 inputs. Inputs are `string`, `text`, `number`, `boolean` or
`select`. A schedule or webhook trigger needs a default for every required input, since nobody
fills in a form for it.

## 3. Node types

| Type | Does | Output |
|---|---|---|
| `trigger.manual` | a person starts it with inputs | `{ type }` |
| `trigger.schedule` | `cron` (5 or 6 fields) in `timezone`; one run per minute of the schedule | `{ type }` |
| `trigger.webhook` | a token URL, optional HMAC signature (§6) | `{ type }`; the body is `trigger.body` |
| `session.pick` | a free session (§4) and a lease on it; waits in line when none fits | `hostId`, `sessionKey`, `sessionName`, `leaseId` |
| `agent.start` | starts `program` with `model`, `effort`, `permissionMode`, `cwd` in the picked shell; done when the CLI is ready for a prompt | `program`, `state`, `sentAt` |
| `agent.prompt` | pastes `text` (a template, at most 4084 bytes once filled in) and submits it | `textBytes`, `sentAt` |
| `agent.wait` | waits until the CLI is `idle` (or `waiting`, if that branch exists) after the last request this run sent it | `state`, `since`, `model` |
| `session.screen` | reads the session's screen | `lines` |
| `lease.release` | gives the session back | `released` |
| `host.exec` | runs `command` with `args` on the session's host or `hostId`, like MCP's `run_command` | `exitCode`, `stdout`, `stderr` (last 16 KiB each), `timedOut` |
| `approval` | asks a person (`title`, `message`, `options`); the option chosen is the branch | `decision`, `decidedBy` |
| `notify` | tells the owner (`title`, `message`, `level`) | `title` |
| `condition` | `left op right` with `eq`, `ne`, `contains`, `matches`, `gt`, `lt`, `exists` | `result`; branch `true`/`false` |
| `delay` | waits `ms` | `waitedMs` |

Session nodes work on the session of the nearest `session.pick` before them, or the one named in
`config.session`. A prompt is never part of a start: it goes in only after the CLI said it is
ready, as its own request, so it never appears on a command line.

**Not yet:** an HTTP request node, and any node that runs code or scripts. Both are later
milestones; until then a workflow reaches outside pdmux only through `host.exec`, which is held to
the same rules as a person's command.

`notify` has no delivery channel yet. Until one is wired in, the step is `skipped` with
`NOTIFIER_UNAVAILABLE` and the run continues.

## 4. Choosing a session

`session.pick` looks at the hosts in the workflow's `hostScope` and the node's own `hostIds`/`tags`,
online and enabled, and takes a session that is **free on all four counts**, as MCP's
`session_find_free` does: a person allowed automated input, nobody holds it, nothing waits for it,
and the agent judged it to be in the state asked for (`want: "shell"`, an empty prompt, or
`want: "idle"`, an idle CLI of `program`).

- **`keepFree: N`** leaves N such sessions on a host for people; a host with N or fewer free
  sessions is skipped.
- **Installed programs.** For `want: "shell"` with a `program`, a host that reports its CLIs and
  does not list the program is skipped. A host that reports nothing is **not** skipped: unknown is
  not "not installed".
- **Accounts.** Where the host reports which account a CLI uses, the pick also holds the slot
  `account:<provider>/<label>`, released with the lease, so two runs do not drive one account at
  once.
- **Nothing fits**: the step waits. Heartbeats and automation changes in its organization wake
  it; it does not poll. It fails with `NO_SESSION` at its timeout (30 minutes unless set).

The lease is renewed while the run is running and released when it ends, whatever the outcome.

## 5. How a run executes

**Tables.** `workflows`, `workflow_versions`, `workflow_runs` (status and a `revision` that every
transition compares and moves) and `workflow_steps` (one row per node a run reached).

**Queues.**

| Job | Deduplicated by | Does |
|---|---|---|
| `pdmux.flow.start` | the delivery id (`start:<workflow>:<delivery>`), then `run:<id>:rev:<n>` | a queued run takes its owner's authority and begins, or keeps waiting for room |
| `pdmux.flow.advance` | `run:<id>:rev:<n>` | creates the steps whose predecessors have settled, closes a finished run |
| `pdmux.flow.step` | `step:<id>:try:<n>` | one look at one step |
| `pdmux.flow.sweep` | a one-minute schedule | recovers lost wakeups, steps a dead loop held, leases, retention |

**One loop per step.** A look moves a step from `queued` or `waiting` to `running` only where it
still has the status and the wake count the loop read. Two jobs for one step — a wake and a
deadline, a retry and the sweeper — cannot both act on it. Every wake moves the count first, so
each has its own job key.

**Nothing waits inside a job.** A step that sends a prompt or runs a command records what it sent
and goes to `waiting`; the dispatch outcome or the command's answer wakes it. Session waits are
woken by heartbeats, approvals by the decision, delays and deadlines by delayed jobs. No step
polls a host.

**Joins and branches.** A node with several predecessors starts when all of them have settled. A
branch not taken, and everything only it leads to, is skipped. A failed step follows its
`failure` edges; with none, `onError: "continue"` follows its success edges; otherwise the run
fails.

**Retries.**

| Failure | Retried |
|---|---|
| nothing reached the host: offline, `AGENT_BUSY`, `SESSION_BUSY`, `EXEC_BUSY`, a queue expiry, a pause | always, with back-off (3 attempts from 5 s, or the node's `retry`) |
| a definite answer: a non-zero exit, a refusal such as `NOT_READY`, a command past its time | only as many times as the node's `retry` says |
| a template, validation or authority failure | never |
| **an outcome nobody can confirm** | **never — the step and the run become `needs-attention`** |

The last row is the important one. A paste or Enter that was not confirmed, an agent that went
silent while a command ran, a command with no answer past its deadline: each may or may not have
happened, and doing it again is worse than asking. A person reads the step and cancels the run.

**Resources.** Steps claim what they need in `automation_slots`, all or nothing: the session
dispatch's own slots, a host's command slots (`host:<id>:exec`, two per host), an account. A step
that cannot claim stays queued, and whoever releases the resource wakes the oldest waiter.

**AI-start load gate.** Before `agent.start`, the host's `load1` per core (above 1.5), CPU (above
90 %, used when the core count is unknown) and memory (above 90 %) are checked. A busy host defers
the start, rechecking every 30 seconds, and fails with `HOST_BUSY` after 15 minutes. An unknown
figure never blocks.

**Restarts.** All state is in the database. A job that was lost is found by the sweeper within a
minute; a step a dead process held is put back after two minutes, and a step that had already
sent something goes back to waiting for its answer, never to sending again.

## 6. Safety

- **Authority is read again at every step.** A run records its owner's tier on the MCP ladder
  (`read` < `operate` < `admin`) when it starts. Each step recomputes it; if the owner lost access
  to the organization or was demoted below that tier, the run fails with
  `OWNER_AUTHORITY_REDUCED` at that step and gives its sessions back.
- **What a node needs**: session, agent, lease and command nodes need `operate`, like MCP's
  session tools and `run_command`; a read-only owner's run fails them with `TIER_INSUFFICIENT`.
- **Bypass is an administrator's.** `agent.start` with `permissionMode: "bypass"` (a CLI that asks
  before nothing) needs `allowBypass: true` in the definition, saved by a fleet administrator —
  every later version that keeps it on is saved by one too — and an owner who is still an
  administrator when the step runs.
- **A webhook's run waits for a person.** It starts `pending` with a start approval; rejecting or
  letting it expire (7 days) cancels it. Only a fleet administrator can save a webhook workflow
  with `requireStartApproval: false`.
- **Who may do what.** Any member of the organization can read its workflows and runs. Changing,
  deleting, starting, cancelling, deciding approvals and rotating a webhook are the owner's or a
  fleet administrator's: a run acts with the owner's authority, so starting it is borrowing that
  authority.
- **Limits.** Five running runs per owner; more wait in line and start as others end. A
  definition's `concurrency.maxRuns` limits one workflow. Finished runs are deleted after 30 days.
- **The host-wide pause** stops new steps; a waiting step keeps waiting.

## 7. Webhooks

`POST /api/workflows/:workflowId/webhook` makes the URL (`/api/workflows/hooks/<token>`) and, when
the trigger has `signature: true`, a signing secret. Both are shown **once**; the server keeps the
token's hash and the secret encrypted. Calling it again replaces both.

A delivery:

- is refused with 404 for an unknown token, 403 while workflows are off, 409 for a disabled
  workflow, 401 for a missing or wrong signature, and 413 above 64 KiB;
- is signed as `sha256=<hex HMAC-SHA256 of the body>` in `X-Pdmux-Signature` or
  `X-Hub-Signature-256`;
- is deduplicated by `X-Pdmux-Delivery`, `X-GitHub-Delivery`, `X-Gitea-Delivery`,
  `X-Gitlab-Event-UUID` or `Idempotency-Key`: a redelivery answers with the first run;
- is answered at once with **202** `{ runId, status, duplicate }`. The run starts from the queue.

The body, parsed as JSON or kept as `{ text }`, is available to templates as `trigger.body` and is
never copied into step outputs. The route is public and has its own rate budget.

⚠ **The token is part of the URL, and request logs record URLs.** The web server's and the API's
request logs (and any gateway in front of them) see the path, so whoever reads those logs can
call the webhook. What that buys them is limited by the two defaults above: an unsigned call is
refused when the trigger has `signature: true`, and a run waits for approval. Turn signatures on
wherever the logs are read by more people than the workflow's owner, and rotate the URL if it
leaked.

## 8. HTTP routes

All except the webhook need a session.

| Route | Does |
|---|---|
| `GET /workflows` · `POST /workflows` `{ definition }` | list; create |
| `POST /workflows/import` | create from an exported document |
| `GET` · `PUT { definition }` · `PATCH { enabled }` · `DELETE /workflows/:workflowId` | read; save a new version; turn on or off; delete (no open runs) |
| `GET /workflows/:workflowId/versions` · `GET …/versions/:version` · `GET …/export` | versions; one version's definition; the current one as a file |
| `POST /workflows/:workflowId/webhook` | a new webhook URL and secret |
| `POST /workflows/:workflowId/runs` `{ inputs }` | start a run (202) |
| `GET /workflows/runs?workflowId=&status=&limit=` · `GET /workflows/runs/:runId` | runs; one run with its steps |
| `POST /workflows/runs/:runId/cancel` | cancel |
| `GET /workflows/approvals` · `POST /workflows/approvals/:stepId { option }` | approvals waiting on me; decide one |
| `POST /workflows/hooks/:token` | the webhook (§7) |

`/fleet/events` sends `workflows.changed` to the organization whose workflows or runs changed;
screens re-read the routes above. No run detail travels on the stream. A run's `ownerId` is in its
view so a screen can hide a cancel the API would refuse.

## 9. What is recorded

Audited: creating, importing, saving, enabling, deleting a workflow; rotating its webhook (not the
token or secret); a run requested, started, paused for attention and ended
(`workflow.run.<status>`); each decision; each webhook delivery (its length); each command
(`workflow.exec`: the command name, the number of arguments, the exit code and output lengths).
**Never** a prompt, an input value, a webhook body or a command's arguments — each can carry a
secret, and an audit trail that records secrets is a second place they leak from.

## 10. What other parts of pdmux will report

The engine asks four questions it cannot answer yet, each through a port that answers "unknown"
until something reports it:

| Port | Until reported |
|---|---|
| `programsOf(host)` — the CLIs installed | no host is excluded |
| `accountOf(host, program)` — the account a CLI uses | no account slot is held |
| `coresOf(host)` — the CPU count | the load gate uses CPU percent |
| `notifier` — where a `notify` goes | `notify` is skipped |

**One API replica.** Like session dispatch, the engine relies on the agent sockets and command
answers held in the API process.

## 11. Screens

| Screen | What it shows |
|---|---|
| `/workflows` — list | every workflow, its trigger, switch, last run and the day's counts; the template gallery and import |
| `/workflows?tab=status` | runs that have not finished, as cards: workflow, session (or host), the step it is on with its status and time, and the questions it waits on, answerable on the card |
| `/workflows/:id` | the canvas editor, the workflow's runs (`?tab=runs`) and its settings |
| `/workflows/runs/:runId` | the run on the graph of the version it started from, read-only: every reached node shows its status **in words** and its time, never colour alone; the waiting question inline; the step panel; a timeline of the newest 100 steps; cancel, asked first |
| header inbox | the approvals waiting on this person, answerable in place, on every shell screen |

- **Live without polling.** The screens listen to `workflows.changed` on the shell's one stream and
  re-read REST; a reconnect (`ready`) or `resync` reads again, since a notice sent while the stream
  was down is lost. A clock only advances elapsed times.
- **A session node reaches its session three ways**, all through the dashboard's own code: *View
  terminal* opens the dashboard's `TerminalGrid` in one cell inside a dialog, on the shell's relay;
  *Open in dashboard* reveals the cell already showing the session, and otherwise asks before adding
  it to the first empty cell — the layout is shared by every screen of the account; *New window* is
  the same `/terminal` address a pane's detach opens.
- **The inbox is drawn only where runs can start**: `workflowsEnabled` on, and not in the desktop
  shell, whose local API does not load this module.
- On a phone the inbox hangs from the servers tab's header and stops above the bottom tabs; the
  status cards and the run's graph fit 320px.
