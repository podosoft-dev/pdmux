# Automated input into sessions

pdmux can put work into a terminal session on a person's behalf: paste a prompt into an AI
coding CLI that is waiting for one, start such a CLI in an empty shell, or read a session's
screen. [Workflows](WORKFLOWS.md) and MCP clients use this; a person never needs it to type.

⚠ **This is the one place pdmux types into a terminal itself.** Everything else forwards a
person's keys, and the rest of the product is built on never sending a key to the program in a
pane (renaming, scrollback and copy mode all avoid it). Automated input is a deliberate
exception: the server's own switch for it is off until an administrator turns it on, a person can
take any session out, and a prompt or a command is written only while the session is still what the agent
judged it to be.

⚠ **Once `automationEnabled` is on, every session takes it.** Every API key of the write or admin
tier and every MCP client of the organization with the operate or admin tier can then, in any session on the
organization's hosts that it names, a person's own included:

- write a prompt into an AI CLI that is idle, start a program in a shell that runs nothing, and read the screen. So
  can a person of another team to whom a host or a session is shared at operate;
- over MCP, press keys (Enter, `y`, a digit, the arrows) in a native session **whatever runs in it**, at the AI CLI's
  own question as well (`session_send_keys`, §6.1).

What an AI CLI then does without asking is its own permission mode. How to keep them out is in §1.1. What *picks* a
session by itself is held to more: it leaves a person's conversations and shells alone.

## 1. Four switches, all of which must be on

| Switch | Who sets it | Default | Refusal |
|---|---|---|---|
| `automationEnabled` application flag | server administrator (Settings → Application) | **off** | 403 `AUTOMATION_DISABLED` |
| Pause automation (fleet settings) | fleet administrator | not paused | 409 `AUTOMATION_PAUSED` |
| Allow automated input, per session | any member who can reach the host (pane menu); where nobody chose, the organization's default (fleet settings, a fleet administrator) | **on** | 409 `SESSION_AUTOMATION_OFF` |
| `"dispatch": false` in the agent's config | whoever administers the host | absent (on) | `DISPATCH_DISABLED` |

The pause is the emergency stop: one click stops every dispatch in the organization without
touching each session's switch. A damaged pause setting reads as **paused**, an unreadable
application flag reads as **off**, and a default that cannot be read or is damaged reads as **off**;
all three fail closed.

One request passes the third switch, and only that one: a person who asks an idle session to read its notes
(`POST /notes/nudge`). What it types is one fixed sentence of pdmux ([SESSION-NOTES.md](SESSION-NOTES.md) §9).
Beside the third switch stands a fifth, `wakeOnNotes`, which lets pdmux type that sentence by itself when a
note waits. It works the same way: on until the session or the organization turns it off. It needs the third
one, and does nothing while that is off.

The host-local switch exists because the host's administrator may not be the person who runs
the dashboard. It is enforced by the agent, so no server setting can override it.

### 1.1 Who decides for a session, and how to keep input out

What somebody chose for the session decides. Where nobody chose, the organization's default does: the fleet
settings `automatedInputDefault` and `wakeOnNotesDefault`, both on at first. The host list says for each session
how the two stand and where each comes from (§5).

| To keep automated input out of | Do this |
|---|---|
| one session | turn off *Allow automated input* in its pane's menu, or `session_automation_set` over MCP. It ends a hold on the session, and stays off whatever the default becomes and over a restart of pdmux. A tmux session's off ends with the session. With an agent that does not say when tmux made its sessions there is one exception on the safe side: after a restart of tmux, a session with the same number can be off too (below) |
| every session nobody chose for | turn off *Allow automated input in every session* in the fleet settings (Automation), or `automation_defaults_set` over MCP with an admin key. Sessions somebody turned on by themselves stay on |
| the organization, for now | *Pause automated input* in the fleet settings. It also stops the sessions that were turned on by themselves |
| one host | `"dispatch": false` in its agent's config file |
| the whole server | turn off *Automated input into sessions* in the application settings |

*Wake it when a note arrives* and *Wake every session when a note arrives* are the same two places for the wake. A wake needs
automated input as well, so while the one above it is off neither can be changed, and the page says which one to turn on first.

**A switch that is on says nothing while one above it is off.** Where the server's switch is off, or the organization is paused, the
pane menu shows a dash in place of the tick, with the reason behind the circled i, and the fleet settings say it above the
switches. The session's own switch can still be changed then, and holds again when the pause ends. The page knows both from when it
was loaded.

**The default is enough for input that names its session, not for being chosen.** A workflow's `session.pick` and MCP's
`session_find_free` take only a session somebody switched automated input on for. An AI conversation that is on only by
the default is somebody's own. A shell that is on only by the default may have half a command typed in it, and that
would run with the command a workflow starts there. So it is taken only where the host's agent says that it clears the line
before a start (`hello.terminal.startClearsLine`), and only while nobody has it open and it was left alone for ten minutes
([WORKFLOWS.md](WORKFLOWS.md) §4). A native session that does not say when it was created runs in an older engine, which may refuse
every start (§2), so it is not taken by the default either. The pane menu says who is offered behind the circled i
of the row. To offer a session, switch *Allow automated input* off and on again in its pane's
menu, or call `session_automation_set` with `enabled: true`: from then on the choice is the session's own.

**What a person switched off, a key does not switch on again.** A key of the write tier over the API, or of the operate
tier over MCP, that switches on what a person switched off in the pane menu gets 403 `AUTOMATION_OFF_BY_PERSON`, for
each of the two switches. A person can switch it on again, and so can a key of the admin tier. Every other change stays
open to keys: on where nobody chose, off, and on again after an off that a key made. pdmux keeps for each switch whether
a person or a key chose it (`enabledByKey`, `wakeOnNotesByKey`); a key that repeats a person's off does not take it over.

**A session a key switched on by itself counts like one a person switched on**: a workflow may choose it and go back to it
(§5.1 and §5.2 of [WORKFLOWS.md](WORKFLOWS.md)). Only the organization's default does not count. A key that may switch a session on may as well type
into it by its name.

A pane whose session its host has not reported yet, for some seconds after it was opened, shows the two switches as
not known, and neither can be changed until then.

- A tmux session's choice ends with the session (§4): tmux gives the number of a session that ended to a new one. Where the
  host says when tmux made each session (`createdAt`), the choice is kept with that time, and both an on and an off end with
  the first report that has another time under the number: the new session follows the organization's default. Besides, an
  **on** ends with the first report of the host without the session, and an **off** with the first report that names another
  tmux session of the host and not this one. A report without any tmux session is no
  proof that they ended: the agent sends the same while the tmux program is being upgraded, and the sessions are there
  again a moment later. So an off is never lost to that.
- With an agent that does not say the time, an off also ends after a day of reports without any tmux session, and there is a
  price: where tmux restarts, a new session that gets the number of one that was
  off is off too, until it ends or somebody turns it on. An off that was there when the agent was updated gets the time with
  the first report that has it. To keep a host out for good, use its agent's config.
- A host that moves to another organization keeps only what was turned **off** for its sessions. What the first
  organization turned on does not hold in the second, whose default decides.
- Up to 0.27.0 a session took input only after somebody allowed it. Those sessions stay on after the update. One that
  was allowed and then switched off stays off: 0.27.0 kept no row for it, so the update reads the last change of each
  session from the audit trail. Every start of the server does that again for the changes since, so what somebody switches off
  on the old server between the migration and its replacement is kept too. Where the trail does not have it (audit was off, or the entry is older than
  `AUDIT_LOG_RETENTION_DAYS`), nobody has decided and the organization's default holds. An old entry names a tmux session
  by its number, so a session that has the number by now is off as well, until somebody switches it on.
- A server that goes back to 0.27.0 reads only the sessions that were allowed then and not turned off since
  (`session_automations`). What somebody switches **off** there stays off after the next update, read from the audit trail as above. What
  somebody allows there is on after it, except for a session that was turned off before the server went back: that one stays off. A
  database restored from before the first update starts over.

A workflow's `agent.run` ([WORKFLOWS.md](WORKFLOWS.md) §3.21) writes into no session: it runs Claude as a job of the host's agent and waits for its end, so
what the agent checks before it writes into a session (§2) does not apply to it, and there is no terminal of it to look at. The run page shows what it does.

## 2. What the agent checks before it writes

The server decides **whether** a request may run. The agent decides whether the session is
still in a state where writing is safe, and writes nothing otherwise:

- **`send` goes only to an AI CLI that is idle.** A shell, another program (an editor, a dev server)
  or a CLI that is busy, asking a question or holding a draft gets `NOT_READY`. Text is never typed
  into a shell prompt. Codex in shell mode (`!`) reads as a draft, also with nothing typed after
  the `!`, because a text typed there runs as a command; Enter is never pressed behind a pasted text
  that landed in that box. A text that itself starts with `!` is sent to Codex with a blank before it, which
  keeps it a text. A long text whose first rows Claude Code has out of sight, under a rule such
  as `─── ↑ 6 more ───`, is a draft too; an older agent read it as unknown, or as idle where an
  older prompt showed above it, and the check of the input box below was what kept a dispatch out of
  it.
- **The CLI's own input box has to be on the screen.** A menu a person opened in the CLI (`/config`,
  `/permissions`, `/help`, `/hooks`, `/resume`) takes the box's place, and the session still reads
  `idle`, because the prompts echoed above the menu look like the box's row. A text pasted then
  would go to the menu, such as the search field of `/config`. So right before it types, the agent
  looks for the row with the prompt's mark, in its frame, with the cursor at its start (the
  profile's `box`, §2.1). It looks for one second, because a redraw can be read halfway; then the
  answer is `NOT_READY`, nothing was typed, and the menu is as the person left it. Claude Code's list
  of agents (Left on an empty box) has an input box in the same frame, where a text starts a new
  session in the background; the agent knows it by its hint and refuses it the same way. This holds for
  every text that goes in as a prompt: a workflow's, an MCP client's, the sentence about waiting
  notes, and the command that ends a program. Claude Code and Codex have a `box`. Gemini CLI reads
  `idle` by its empty box already. For opencode, and for a program an organization defined with
  patterns of its own, `idle` alone decides.
- **The input box has to be empty.** A person's half-typed text whose cursor was moved back to its
  start (Home, or a command Codex does not know) reads `idle`: by its text it is the same as the hint
  a CLI shows in its empty box, such as `Try "fix lint errors"` or a suggested next prompt. What
  differs is how it is drawn. So when there is a text in the `box`, the agent also reads that row with
  its attributes, right before it types and at no other time. It goes on only when the whole text is in
  the one style of a hint: faint, the grey of a light theme, or the colour a custom theme gives it. Any
  other text, and a row that cannot be read, is `NOT_READY` with nothing typed. The two cannot be told
  apart in two cases, and then the agent types as it did before: where Claude Code draws no colours at
  all (`NO_COLOR`, `TERM=dumb`), and in a native session whose engine is older than agent 0.1.54.
- **`keys` go only to a question.** Keys and answers are for an AI CLI that asks something
  (`NOT_WAITING` otherwise). Claude Code's menus `/model`, `/theme`, `/effort` and `/rewind` end like
  its questions, so a session with one of them open reads `waiting` too, and a digit in `/model` changes
  the model for every new session. The agent knows these menus by their title or last row and presses
  nothing there: `NOT_WAITING`, or `ASK_CHANGED` for an answer that names its question. The session
  still shows as waiting, since the menu waits for the person who opened it.
- **`start` goes only to an empty shell**, with the model, effort and permission mode given
  (`default`, `acceptEdits`, `plan`, `bypass`, `planBypass`, `auto`, `cli`). The values become words of a
  command line, so they are limited to `[A-Za-z0-9._:/@-]`. The agent waits until the CLI is ready for a prompt and
  reports `START_WAITING` when it stops to ask something first (a trust dialog, for example).
  The only questions it may answer itself are the CLI's first-time bypass warning and its question
  about trusting the folder the start named, for a workflow whose owner allowed bypass (§5).
  ⚠ **An empty shell is not an empty line.** Half a command left at the prompt would run as one with the
  CLI's, so the agent first presses Ctrl-C there, which drops the text and leaves it readable on the
  screen, and types only when the screen then shows one more prompt right below that line, with
  nothing after it. Ctrl-C can close a search or a menu of the shell's and leave the text, so the agent
  presses it up to three times. The key goes in only while the shell reads key by key, as its line
  editor does: one that still runs its start file is waited for, and a loop or a `wait` of the shell's
  own is neither stopped nor typed into. ⚠ **A bash `read -n1` that waits for one key looks the same
  from outside: the Ctrl-C ends it**, with the function it stands in, where the command used to be
  typed into it. Where the agent cannot be sure of the line it types nothing and answers `NOT_SHELL`:
  a shell that ignores the key, a person typing, jobs that keep printing, bash without its line editor
  (`bash --noediting`), or a prompt whose last row is empty in a shell that does not show `^C`.
  A native session whose engine is from agent 0.1.43 to 0.1.46 takes automated text and Enter but no
  Ctrl-C, and a `start` there answers `SESSION_ENGINE_UPDATE_REQUIRED` with nothing typed. The engine
  stays until its last session ends, so the way out is to open a new session, which runs in the
  current engine, and to start the CLI there.
  It judges only the CLI's own rows: the shell output above the command line it typed, which an
  inline CLI such as Claude Code leaves on the screen, is left out until the CLI's output pushes
  it away.
- **Compare, then write.** The agent records the session's output and input sequence numbers and
  its foreground process group when it judges the session. The native session engine writes
  only if all three are unchanged, and checks again under its lock immediately before the bytes
  reach the terminal. A person who types in between, or a CLI that exits back to its shell,
  makes the write refuse itself.
- **Pasted, not typed.** Text goes in as one bracketed paste when the program asked for that
  mode, and multi-line text is refused when it did not. Control characters other than newline
  are refused. The limit is 4084 bytes, a terminal's unread-input buffer less the paste markers.
- **Enter is confirmed.** After the paste shows in the input box the agent presses Enter, and
  presses it once more only while the box still holds that text (some CLIs drop an Enter that
  arrives with a paste); another text there is a person's, and gets no Enter.
  `PASTE_UNCONFIRMED` and `SUBMIT_UNCONFIRMED` say which step did not happen. Claude Code's
  input box shows at most half the window's rows less five (three at least) and hides the
  beginning of a longer text. Then what it does show has to be the end of the text that was
  sent, to the character, before Enter is pressed, and the prompt counts as taken only once the CLI
  works, asks, or shows its empty box. A CLI can start a turn by itself between the paste and the
  Enter, as when a command it ran in the background ends. Enter is then pressed while it works, only
  if the box holds exactly the text that was sent, and the CLI queues it. Nothing is pasted into a
  session that already works.
- **Enter is pressed only on the text that was sent.** The agent looks at the box again right before
  Enter. If the CLI asks something by then, or the box of Claude Code or Codex shows another text or
  more than the one that was sent, nothing is pressed and the answer is `PASTE_UNCONFIRMED`. In an idle
  CLI a folded paste, a command with its completion behind it, and characters that a terminal draws in
  another way cannot be compared in full, and count as the text. After Enter, a CLI that works with
  another text in its box did not prove that it took the prompt: the answer is `SUBMIT_UNCONFIRMED`.
- **A prompt that ends in a backslash gets a space before Enter.** Claude Code reads Enter right
  behind a backslash as a line break: it takes the backslash out of the text and submits nothing
  (2.1.353). So once such a text shows in the box, the agent presses the space key and then Enter. The
  CLI takes the spaces off the end of what it submits, and the model gets the text as it was given. A
  text that is left in the box (`submit: false`) gets no space. A native session whose engine is from
  agent 0.1.43 to 0.1.46 cannot press that key: Enter is not pressed either, the text stays in the box
  as it was given, and the answer is `SUBMIT_UNCONFIRMED`.
- **One at a time.** One dispatch per session and four per host; more get `SESSION_BUSY` or
  `AGENT_BUSY`, which the server retries.

A session in a session engine older than this feature takes no automated input
(`SESSION_ENGINE_UPDATE_REQUIRED`); it can still be read with `screen`. A new session after an
agent update runs in the new engine. tmux sessions are supported on a best-effort basis: tmux
offers no compare-then-write, so before the paste and again before Enter the agent re-checks
that the same pane is active, not in copy mode, and read by the same foreground process group.
A tmux server that starts again numbers its sessions from `$0`, so a request can meet another session
under its id. Where the server sends the time the session was created, the agent compares it with what
tmux says each time, and a session of another time gets nothing (`SESSION_MAY_BE_ANOTHER`;
[`CONTRACTS.md`](CONTRACTS.md) C6-6). It compares a native session in the same way: after a restart of
the machine its id opens a new shell.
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
  the built-in. The built-in's `box`, the frame of its empty input box (§2), is kept as long as the
  definition has no screen or prompt pattern of its own. The built-in's `bypassWarning` and `folderTrust` (the dialogs the agent may
  accept, §5, with `folderTrust.declares`, which only names what a question declares) are kept the same way. A definition with its own screen patterns has neither, so
  both are left for a person. A program with no ready pattern can be typed but never finishes a `start`, so a
  workflow that starts it is refused (`PROGRAM_NOT_DETECTED`).
- **A flag that skips approvals stands only in the arguments of `bypass` and `planBypass`.** A definition that has one
  anywhere else (`--dangerously-skip-permissions` in its plan arguments, `--permission-mode bypassPermissions`, gemini's
  `--approval-mode yolo`, or such a flag whose value a workflow fills in) is not saved: `AI_PROGRAM_INVALID`, with the field and
  `AI_PROGRAM_ARGS_SKIP_APPROVALS` in `details.problems`. The flags known are those of the built-in profiles and the CLIs' other
  spellings: Codex's `--yolo`, `--ask-for-approval never`, `--sandbox danger-full-access` and the same two as `-c` settings, gemini's
  `--yolo` (`-y`, also among other letters, `-dy`), and the mode inside Claude Code's `--settings`, also one a workflow fills in
  (`"defaultMode":"{}"`). They are matched for the CLI the definition starts, and all of them for a
  command pdmux does not know, whatever the definition's id is. Many programs have `-a`, `-s`, `-c`, `--config`, `--sandbox` and `-y`
  for something else, so with a command pdmux does not know the first five count only with the value itself beside them (`-a never`)
  or with the setting named (`-c approval_policy={}`), and `-y` only as a word of its own. ⚠ What a settings file, a Codex profile or a list of allowed tools
  lets a CLI do without asking is not looked at. A definition
  stored before this was refused keeps working, but a start whose arguments hold such a flag counts as `bypass` wherever that needs
  permission: a workflow needs `allowBypass`, an MCP call the `admin` tier.
- **Gemini CLI** is read by its screen alone, as version 0.74.0 draws it; the agent sets up no hooks for it. It takes a model and
  the modes `acceptEdits`, `plan` and `bypass`, and no effort. The first start in a folder asks whether to trust it, and the first
  start on a host how to sign in: the session then reads `waiting`, nothing is typed, and a person answers. A folder that is not
  trusted takes no mode: the CLI comes up asking, and the session's `permissionMode` says `default`. A command that has printed nothing for
  five seconds reads `busy` although the CLI writes `Shell awaiting input`, because a quiet build shows the same row. An agent
  before this answers a start with `PROGRAM_NOT_STARTABLE`.
- **How a program is ended** is the definition's `exitText`: one line of 1 to 64 characters with no control character
  (`AI_PROGRAM_EXIT_INVALID`), typed by a workflow's `agent.stop` ([WORKFLOWS.md](WORKFLOWS.md) §3.17). A definition that
  replaces a built-in without one keeps the built-in's. It stays on the server: no agent is sent it.
- **An empty model, effort or permission sends no flag.** The CLI then runs on its own default
  (its config, its account). A value the program has no flag for is refused when a workflow is
  saved (`PROGRAM_MODEL_UNSUPPORTED`, `PROGRAM_EFFORT_UNSUPPORTED`,
  `PROGRAM_PERMISSION_UNSUPPORTED`), and the editor shows the same problems before Save.
- **A profile that does not compile is off, and only that one.** The agent leaves it out, keeps
  the built-in of the same id if there is one, applies the rest of the config, and reports
  `ai.profile_invalid` on the host's card, naming the profile and the rule.

### 2.2 Screen and hooks: who decides the state

A session's activity carries `source`, the evidence its `state` came from:

| `source` | Means |
|---|---|
| `screen` | the profile's screen rules matched what the terminal shows |
| `hook` | the screen rules matched nothing, and the CLI's own hook record (`pdmux-agent hooks install`) said what it is doing |
| `process` | neither: the foreground process alone (a shell, another program, or an AI CLI in `unknown`) |
| `quiet` | the hook said a turn runs, but the screen read idle and did not change for 90 seconds (below) |

**The screen decides whenever it can.** A hook record is a report of the past; the screen is
what a person sees now. So a tmux pane whose CLI writes fresh hook records still reports
`source: screen` as long as its profile recognises the screen: the record is read, but it
does not set the state. A record counts only when its process is in the pane's foreground
process group, so a record left by a CLI that has exited is ignored. There are two
exceptions: an idle-looking screen during a turn, below, and opencode's question dialog while its
hooks say that it is open: the hooks give the state, also where a person writes an answer of their
own into it, which looks like a draft.

**The hooks supply what a screen cannot say**, whatever `source` is:

- `model` and `effort` when the screen does not show them (Claude Code sends `effort` as an
  object, `{"level": "medium"}`; measured with Claude Code 2.1.345 on 2026-12-13).
- `ask`, while the state is `waiting`: the question, the plan or the permission the CLI is
  asking about (C6-6 in `CONTRACTS.md`). A question or a plan is followed by a permission
  request for the same tool; that request is the same question, not a permission.
  opencode's question dialog comes from the plugin's `question.asked` (1.19.6) and stays until it
  is answered, dismissed or its turn is over; without the plugin, or in an opencode that has no such
  event, the keys under the dialog still read `waiting` (measured at 40, 60, 80 and 100 columns), with no
  question text.
- `ended`, once the state is `idle`: `stop` for a turn that finished, `failure`, or `interrupt`.
- `humanInputAt`: the latest prompt a person submitted. Prompts the agent itself pasted are
  left out for as long as the CLI runs (agent 0.1.51; an older one forgets them after ten minutes,
  §3), and so are prompts Claude Code submits itself: a background command or subagent
  that finishes, and a message from another session, arrive as a prompt starting with
  `<task-notification>` or a similar tag (measured on 2.1.346). They still mark the turn busy.
  `humanInputBy` says what it was (below).
- `humanAnswerAt`: the latest time a person answered the CLI's own question through a pdmux
  terminal. Those keys do not move `humanInputAt` (WORKFLOWS.md §4).
- `conversation`: the CLI's current conversation, its `id` and the path of its `transcript` on the
  host (agent 0.1.49; below).
- `background`, only while the state is `idle`: what the CLI left running when its turn ended, as
  two counts, `agents` and `others` (agent 0.1.51; below).

**What the CLI left running** (`background`): Claude Code runs subagents and some skills in the
background. Its turn ends, the session reads `idle`, and the CLI goes on by itself when a result
comes back. Its `Stop` hook lists what is still running (`background_tasks`, since 2.1.145), and the
agent counts the list:

- `agents`: subagents and the CLI's own workflows. They end by themselves and wake the CLI.
- `others`: commands, monitors, MCP tasks and every kind the agent does not know. A command may
  never end (a dev server), so it is counted apart. Scheduled wake-ups (`session_crons`) are not
  counted.

⚠ **Absent means unknown, and zero means none.** There is no `background` from Codex and opencode,
whose hooks name no such list, from an older Claude Code, without hooks, before the first turn of a
CLI process ends, after `/clear` or a `/compact`, after a turn that did not end normally, and from an
older agent. Everything that reads the counts treats unknown as it treated an idle session before.

The counts stay while the subagents work: their tool calls reach the same hooks with an `agent_id`,
make the session `busy`, and say nothing about the turn that started them. The main conversation's
next prompt or tool call clears them. Claude Code sends its idle notice (`Notification`,
`idle_prompt`) about 60 seconds after a turn, and only when no background agent runs; it sets
`agents` to 0, which corrects a count left from an agent somebody stopped. Only the counts are kept
and sent: a task's description and command are the person's and the model's words, may hold a
secret, and are written nowhere.

**The CLI's conversation** (`conversation`): every Claude Code hook names the conversation it
belongs to and its transcript (`session_id`, `transcript_path`; 2.1.346, 2026-12-14), and the
latest one the process named is reported, so it changes when the CLI starts a new conversation
(`/clear` or a resume start it with a hook that names the new one). Codex's hooks use the same
keys and its notify program says `thread-id` (read from its documentation, not measured). It is
kept in the terminal's own hook record, for the process that wrote it, so two sessions with the
same name on one host never receive each other's. Only identifiers and a path leave the host,
nothing of what was said. The id must start with a letter or a digit and hold only letters,
digits, `.`, `_` and `-` (at most 128). The path must be absolute and clean (no empty, `.` or `..`
part), at most 1024 bytes of UTF-8 as JSON writes it (a `\` or a `"` takes two), and hold only visible characters: no control character, and none that
turns the text around it (U+202E, U+2066 to U+2069) or hides a part (zero-width ones). Anything
else is left out: a value the server refuses would take the whole heartbeat with it.
**The path goes out only from where Claude Code keeps transcripts.** The path is what the program
in the terminal says: a program the CLI runs can run the hook command itself, with a payload of
its choosing. So at every report, with nothing remembered from the last one, the agent reports
the path only when its folder, every link in it resolved, lies inside the folders it reads
prompts from (`projects` under `~/.claude` and under `CLAUDE_CONFIG_DIR`), and the file there,
opened without following a link, is a regular file of the agent user's own with exactly one name
(a hard link inside those folders to a file elsewhere has two), and still is after the open. A
file the CLI has not written yet is not reported: until it is there the id goes out alone, as it
does for anything else. Codex's transcripts are kept elsewhere, so a Codex conversation is its id
alone. The path is checked when it is reported, not when a later step uses it: what is at that
path then is whatever is there then, and a step that opens it does so with the host user's
rights.
**One terminal has one record.** A CLI started inside another CLI's shell in the same pane
replaces the record with its own conversation, and after it exits the outer CLI's conversation
is unknown until that CLI's next hook.
**Without the hooks installed there is no conversation**, nor before the CLI's first hook, nor
from an agent older than 0.1.49. A workflow's start and wait put it in their output
(`conversationId`, `transcriptPath`; [WORKFLOWS.md](WORKFLOWS.md) §3).

**Who reads the transcript's path.** It is a path on the host, so it is read at the `operate`
tier and above, on the MCP ladder ([MCP.md](MCP.md)): a fleet administrator, the owner of a
personal fleet, and an MCP token or API key at `operate` (`write`) or `admin`. Any other member
of the organization gets the conversation's id without the path, on the run page, in the host
views, a dispatch's answer and through MCP; an API key at `read` gets a run's status only, so
neither. The path is withheld below `operate` because it names a file on the host. Withholding it
is not what keeps the conversation private: a member who can open the session's terminal can read
the conversation there. What was said leaves the host only when a person who may open the host's files presses "Show conversation" on a
run's page: at most 1 MiB of the file, its end or the part before what was read, then goes through the server to that browser and is kept nowhere
([WORKFLOWS.md](WORKFLOWS.md) §3.20). The server stores it inside the organization's own
rows only: the host's last heartbeat (replaced by the next), the dispatch's `activity` and the
workflow step's output. pdmux never writes it to a log line, an audit row or a notice; a notify
step whose message names `transcriptPath` does put it in that notice, as it would a command's
output. The tier filter removes the path from what pdmux answers, not from where an author's own
step copies it: a later step that writes it into a command's arguments, a notice or its own output
shows it to whoever reads that. The one copy pdmux does take the path out of is the line a command
reports it with ([WORKFLOWS.md](WORKFLOWS.md) §3.16.2).

**What a person's input was** (`humanInputBy`, beside `humanInputAt`): `source` is `keys` for
keys typed through a pdmux terminal (below) or `prompt` for a prompt submitted in the CLI, and the
later of the two is reported. A prompt that starts with `<` and a tag name (lowercase letters and
hyphens, at most 40) that is not one of the CLI's own carries that name as `tag`, so a wrapper a
newer CLI adds shows up by name instead of passing for a person. `origin` is the CLI's own word for
how the prompt came in, where its transcript says (`typed`). Nothing of the prompt leaves the host with this report:
not its text, not its start, not its length. An older agent sends no `humanInputBy`, and the
dashboard says the source is unknown.

**A prompt the CLI submits without a tag is told apart by its transcript.** A wake-up or a
scheduled task fires its stored prompt as written, so the tag rule alone reads it as a person's.
Claude Code writes each prompt to the session's transcript with a `promptId` equal to the hook's
`prompt_id` and a `promptSource`: `typed` for a person, `system` for the CLI's own (2.1.346,
2026-12-14; a tool result shares the `promptId` but has no `promptSource`). The hook stores only
the transcript's path and the prompt id in its record. The agent, not the hook, reads the row:

- only a path that resolves, after links, inside `projects` under the CLI's data folder:
  `$CLAUDE_CONFIG_DIR` when the service has it as an absolute path, and `~/.claude` under the
  service's own home. The file must be a regular `.jsonl` file owned by the service's own user,
  still the same file after it is opened; it is opened without blocking and only its last 64 KiB
  are read, up to the size measured before the read. One deadline of 200 ms covers resolving the
  path, opening, the checks and the read, and only one read runs at a time: a read stuck on a
  home folder that stopped answering is not joined by another, and the prompts behind it wait out
  their second and fall back to the tag rule. A record cannot point the agent at any other file.
- nothing read from the transcript is logged, kept or sent: only the verdict, and the origin word
  (lowercase letters, `_` and `-`, at most 40; any other value is dropped and the prompt counts as
  a person's with no origin).
- the prompt's own row is the `user` row with the prompt id, a `promptSource` and the prompt as
  text. In the transcripts read (2.1.346, 2026-12-14: 104 prompts in four conversations) the other
  rows that share the id were its tool results (with `toolUseResult` and a list as content, no
  `promptSource`) and a meta row before a message from another session (`isMeta`, no
  `promptSource`); no prompt had two rows with a `promptSource`. If one ever has, the first decides.
- the row is written 68 to 292 ms after the hook (measured on 2.1.346), and the CLI's first prompt
  in a folder can come before the transcript file exists. A prompt that does not start with a
  known tag is not reported while its row or its file is missing; the agent looks again 400 ms
  later, and no later than one second after the hook, and reports it when the row is read or when
  that second is over. A prompt that starts with a known tag needs no wait.
- the hook's record keeps the last 8 prompts of a run of the CLI, and each is judged by its own
  row. A prompt the CLI submits right after a person's, or a run's own prompt, does not hide the
  person's. A prompt pushed out of the 8 before the agent read its row counts by the tag rule:
  nine or more untagged prompts of the CLI within one heartbeat therefore read as a person's,
  which stops a hold rather than missing one. Two hooks of one terminal that write at once take
  turns on a lock file beside the record (`<key>.lock`), so neither loses the other's prompt; a
  hook waits for it at most a second, within the CLI's 3-second hook timeout, and then writes
  beside the record (`<key>.late/`) instead of over it. Events are ordered by when they reached
  their hooks, on the host's monotonic clock, not by which file was written last: an event that
  reached its hook earlier never replaces what a later one said, and adds only its prompt. The
  next hook that takes the lock folds what was written beside the record into it. That clock
  starts again at every boot, so a record keeps the kernel's id of its boot (Linux and macOS): a
  record from another boot never outranks an event of this one and is not this boot's run.
  A record written before records kept the boot (by an agent before 0.1.49, or its hooks during
  the update) is this boot's when it was written at or after the boot began, as the system says
  (Linux `/proc/stat`, macOS `kern.boottime`), so an update with live sessions keeps a session's
  held question and prompt marks; one written before is an earlier boot's. Where the start of the
  boot cannot be read, it is this boot's, as before. A clock set back past the boot's start can
  misplace such a record once. While a host's hooks are being updated, the hooks a CLI already loaded (from a release before
  0.1.49) write with no stamp and no lock, and a late record a new hook left beside the record
  can outrank an old hook's later `idle` until the next new hook: a session can then read busy
  for that long.
- a prompt submitted after the agent's last heartbeat and before the agent restarts is not
  reported: the agent reports only prompts newer than its own start.
- `system` makes the prompt the CLI's own. A missing row, an unknown value, a renamed field, a row
  longer than the 64 KiB read, or an unreadable file falls back to the tag rule, so an unreadable
  transcript never turns a person's prompt into the CLI's.

⚠ **The agent's service must see the CLI's data folder.** If Claude Code runs with a
`CLAUDE_CONFIG_DIR` that the agent's service does not have (set in a shell profile, say, and not
in the unit), the CLI writes its transcripts outside the folders the agent reads. The agent then
cannot read any row, and every prompt without a known tag counts as a person's: a wake-up or a
scheduled prompt stops a run's hold, and the run page says a person submitted a prompt with the
source unknown. Give the service the same value:

```bash
sudo mkdir -p /etc/systemd/system/pdmux-agent.service.d
printf '[Service]\nEnvironment=CLAUDE_CONFIG_DIR=/absolute/path\n' | sudo tee /etc/systemd/system/pdmux-agent.service.d/claude-data.conf
sudo systemctl daemon-reload && sudo systemctl restart pdmux-agent
```

For a `--user` install, use `~/.config/systemd/user/pdmux-agent.service.d/` and `systemctl --user`;
on macOS, add the variable to the `EnvironmentVariables` of the agent's launchd property list.

Codex is not measured: its prompts are judged by the tag rule alone.

⚠ **An idle-looking screen does not end a turn the hook says is running.** In a narrow pane
Claude Code cuts its status line: with a background shell, `esc to interrupt` becomes
`esc to i…` or `esc to …` at 50 columns (measured on 2.1.346). The built-in Claude profile reads
that cut hint and the spinner row above it (`✶ Pollinating… (2s · ↓ 198 tokens)`) as busy, but a
profile without those rules, or a frame caught while the CLI redraws, reads the input row as
idle in the middle of a turn. So while the last Claude Code or Codex hook says busy or waiting,
that state stands (`source: hook`) until one of these says the turn is over:

- an end event: `Stop`, `StopFailure` or `Interrupt` (Escape, or a declined permission or
  plan; these fire no `Stop`);
- the CLI's own `Interrupted ·` notice as the last thing above its input box. A notice that was
  there before the last hook event ends nothing in the first 2 seconds after that event: the
  screen can have been read just before the prompt the hook reports, with the last turn's
  notice still on it;
- keys the agent pressed (an `interrupt` or `keys` dispatch) after the last hook event;
- while the hook says `waiting`: the CLI's input box, idle, for 3 seconds. A question, a
  permission or a plan dialog takes the box's place while it is open, so the box coming back
  means the dialog closed. The box is the prompt row with the box's top border right above it;
  a prompt's echo in the scrollback has no border. At 50 columns the plan dialog's footer wraps
  inside `esc to cancel` (measured on 2.1.346 and 2.1.353). An agent from 0.1.54 reads the last
  two rows of the screen as one, so that footer reads as waiting too, and the same words in an
  answer, above the input box, do not. Text typed while a question is open moves the footer away and puts a box below
  the question; `Send or clear your message to answer` above that box still reads as waiting;
- while the hook says `busy`: a screen that reads idle and has not changed for 90 seconds,
  with no hook event in that time. It ends as `interrupt` with `source: quiet`. During a
  four-minute turn at 50 columns, with a background shell and a foreground tool call, the
  screen never stood still for more than 0.42 seconds (sampled every 0.05 seconds; tmux's
  window activity moved at least every 1.2 seconds), because the spinner's timer redraws every
  second (2.1.346, 2026-12-14).

An end event sets `ended` itself; the notice, the keys and the box end the turn as `interrupt`
with `source: screen`.

**A turn found over this way stays over.** While the hook says `busy`, the end stands until the hook
speaks again or the screen shows work. An older agent judged each look anew: a letter typed and deleted,
another window size or a dispatch's own look changed the quiet screen, the old `busy` came back for 90
seconds, and a dispatch into the idle session answered `NOT_READY`.

**A draft does not end a running turn either.** A person often types the next prompt
while the turn runs, and a screen that shows no mark of work then reads `draft`. While the hook says
`busy`, the session stays `busy`; the notice, the keys and the 90 quiet seconds above end the turn,
and then it reads `draft`. Nothing is typed into a `busy` session, as into a `draft` one. While the
hook says `waiting`, the screen's `draft` stands: a box with text in it is no open question, and the
keys of an answer would land in that text.

When the main conversation's turn had already ended and only a subagent's hooks said busy or
waiting since, the keys, the box and the 90 quiet seconds keep the end the CLI gave (`stop` or
`failure`) instead of `interrupt` (agent 0.1.51): a subagent's command that runs longer than 90
seconds, or an answer to a subagent's permission question, interrupted nothing. An older agent
reports `interrupt` there.

#### The agent installs the hooks by itself

On Linux and macOS a running agent puts Claude Code's and opencode's hooks in, keeps them up to date and takes
them out again. It does this without asking, so it opens no file of the person's for writing:

| CLI | What it writes | From version |
|---|---|---|
| Claude Code | one folder, `~/.claude/skills/pdmux-agent/`, which Claude Code reads as a plugin when a session starts. `settings.json` is not changed by a byte. For 2.1.333 and later its hooks file also names a mod, `hooks/inlet.js` | 2.1.157 |
| opencode | one file, `~/.config/opencode/plugins/pdmux-activity.js` | 1.18.29 |
| Codex | nothing. Codex stops at every start until a person trusts a new hook, so a person runs `pdmux-agent hooks install --provider codex` and trusts it with `/hooks` | |

It looks after the first connection, when a look at the installed programs finds a new version, and
when one of the files changes (polled every 30 seconds). It waits until the CLI's own folder exists
and the CLI said its version. `StopFailure`, `PostToolUseFailure` and `Interrupt` are written only for
a Claude Code that knows them (2.1.78, 2.1.119 and 2.1.335): 2.1.157 drops every hook of a plugin that
names one it does not know. Where a person's own `settings.json` already calls pdmux for an event, the
folder leaves that event out, so no hook runs twice. A project's own settings are not looked at (see
"Installing by hand"). A session that was open before keeps running
without the hooks until it is restarted or `/reload-plugins` is run in it. Claude's status line, the
only place it reports plan limits, is still wrapped only by `hooks install`.

**The mod and the plugin also give the CLI what its person writes in pdmux's chat**
([CONVERSATIONS.md](CONVERSATIONS.md)). They start one more process beside each session a person has
open, `pdmux-agent hook <cli> inlet`, which keeps a connection to the agent and ends with its CLI. They
are put in and taken out together with the hooks, so a host, an account or an organization that has the
hooks off has neither. The mod's file is in the folder for every version, and a Claude Code before
2.1.333 is not told of it. In its state folder the agent keeps `inlet.json`: the ids of the messages it
handed over in the last day and the sessions they went to, without their text.

The text of the hooks is in the agent; the server sends none. The hook command runs the agent only when
its file is there, so an agent that was deleted leaves no error in a session. In the first session a
person opens afterwards, Claude Code shows one line saying what was added and how to undo it; a session
a workflow run holds, and `claude -p`, do not show it.

**Outside a session the hooks do nothing.** Claude Code loads the folder in every run of the account, a
`claude -p` of a script or a build among them. Where its environment names neither a tmux pane nor a
pdmux session, the hook ends at once: it writes no file, asks the agent nothing and prints nothing. To
leave the folder out of one run altogether:

```bash
claude -p --settings '{"enabledPlugins":{"pdmux-agent@skills-dir":false}}' "Summarize the log"
```

A CLI that the session's own conversation runs, such as a `claude -p` in one of its commands, reports
nothing for the session either: the session's state, its conversation and its notes stay those of the
conversation a person sees there, also when the inner one ends.

**Switching it off.** All of these have to allow it; one that is off is enough.

| Where | How | Who |
|---|---|---|
| the host | `"hooks": false` in the agent's config file, read when the agent starts; `install --no-hooks` and `install.sh --no-hooks` write it | whoever may edit that file |
| the account | `pdmux-agent hooks uninstall`, which also takes them out; `hooks install` switches it on again. It is `{"mode":"off"}` in `~/.config/pdmux/hooks.json`, which may be written before the agent is updated | the account |
| the organization | the setting **Install hooks automatically** in the dashboard. It can only refuse: it turns on nothing a host or an account has off | an organization admin |

Switched off by the host or the organization, the agent takes out what it put in, once: Claude Code's
folder when it wrote it last or the agent that did is no longer set up on the host (its config file is
gone), and opencode's plugin when it calls no other agent file that is there. Hooks another agent of the
same account put in stay as they are, so an agent installed with `--no-hooks` beside one with hooks
leaves that one's hooks and the account's record alone.

**What a person did stays.** The agent remembers what it wrote in `~/.config/pdmux/hooks.json`. Hooks a
person deleted, and entries a person took out of `settings.json`, do not come back, not after a restart
or an update either. A tool that replaces the whole `skills` folder gets them put back once. A folder or
plugin a person changed is not overwritten and not deleted.

In doubt nothing is written, and the host's report carries the reason (`reason`):

| Reason | Meaning |
|---|---|
| `off-host`, `off-account`, `off-org` | switched off there |
| `removed` | a person took them out |
| `edited` | a person changed what the agent wrote |
| `disabled`, `hooks-disabled` | Claude's settings switch the folder off (`enabledPlugins`), or every hook (`disableAllHooks`) |
| `symlink` | the CLI's folder, `skills` or `plugins` is a symbolic link |
| `read-only` | the agent may not write there |
| `unparseable` | `settings.json` cannot be read, so a hook could end up in both places |
| `managed` | an administrator's Claude Code settings keep hooks or this kind of plugin out |
| `unsafe` | another account could change the folder or the agent's file, which every session would then run |
| `taken` | something else has the folder's or the plugin's name |
| `old-cli` | the CLI is older than the version in the table above; the screens name that version and the CLI's own command that updates it |
| `pending` | nothing stands in the way: the agent has not looked yet, or the CLI has not run for this account or not said its version |
| `needs-trust` | Codex: a person has to trust the hooks |
| `failed` | it could not be written, or the account's own record of the hooks cannot be read |
| `no-signal` | on hooks that are `installed`: they run, but no signal of theirs reaches a session (below) |

**Installed is not the same as heard.** When a CLI's session ends two turns on screen and no hook of that
session arrived during either, a hook of that CLI ran from a process with no terminal of its own within the
last day, and no hook of it reached any session for ten minutes, the agent adds `no-signal` to that CLI's
installed hooks. Unheard turns alone are not enough: a session opened before the hooks were installed
never runs them while other sessions do, and that must not mark the CLI. The ten minutes keep one session
that is heard and one that is not from turning the state over every two turns. The host screen
then says "No signal" instead of "Installed", reads that CLI's turns from the screen (which can be late),
and asks nobody to act. The reason goes away by itself once a hook of the CLI reaches a session again.
Codex 0.178.0 is the case seen (measured 2026-12-17): its first session starts a shared background
process (`codex app-server`) with no terminal of its own, and that process runs the hooks of every
session. Each hook inherits the first session's `TMUX_PANE`, so the agent ignores a hook whose process
leads its own session and has no terminal: it would otherwise change the state of whatever runs in that
pane now.

Several agents of one account share the hooks. Whichever agent file a hook finds first serves all of
them; on a home several machines share, each machine's path is added, up to four. An agent does not
rewrite what a newer one wrote, so after going back to an older agent the newer one's folder stays and
keeps working, while an agent before 0.1.51 reports it as absent: do not run that older agent's
`hooks install` then, or each hook runs twice.

`pdmux-agent uninstall` takes an agent off a host: the hooks first, then its config and service files.
It prints the commands that stop the service, and leaves a hook folder a person changed.

#### Installing by hand

`hooks install` does the same at once, for Codex too, and wraps Claude's status line. For a Claude Code
before 2.1.157, or one it finds no version of, and with `--project`, it writes `settings.json` (a
project's `settings.local.json`) instead of the folder. There an event the CLI does not know shows a
blocking warning at every start, so run it again after updating such a Claude Code. An agent older than
0.1.51 installs no hooks by itself: there `hooks install` is run again after each agent update, too.

On Windows the agent installs no hooks by itself, and the host screen gives no command to run: the hooks
`hooks install` writes call the agent through a POSIX shell, and they have not been seen to run there.

A project that has Claude Code's hooks from `hooks install --project` runs them twice once the agent's
own folder is there: two processes for each event. What pdmux reports of the session stays right, and a
`ran` rule counts a call once; a `didNot` rule that fails gives twice the number of calls, and the record
of the last 500 calls (§2.4) holds half as many. The project no longer needs its own:
`pdmux-agent hooks uninstall --provider claude --project <dir>` takes them out and leaves the folder.

`hooks install` and `hooks uninstall` change a person's settings file (`settings.json`,
`hooks.json`) as text. Only pdmux's own entries are put in or taken out; every other byte stays:
keys, their order, values, the characters of a command (`&&`, `<`, `>`) and the indentation. Before
the first change of a command the file as it was is kept beside it as `<name>.pdmux-backup`, for
its owner alone; there is one such copy, and the next command that changes the file replaces it. The
new file is written whole and put in place in one step. If another program changed the file in the
meantime, the change is worked out again from what is there now; after five times it is left alone.
Nothing is changed, and the command fails saying why, when the file is read-only, when it is a link
to a file outside the CLI's folder, when it is not a JSON object, or when a key pdmux would edit is
in it twice.

A host's agent reports the hook state of each program (`installed`, `partial` with `n of m`
events, `absent`, or `unknown` when it cannot tell) and the CLI's version in its heartbeat
(`hookState`, `CONTRACTS.md`). It reads the settings with the code `hooks status` uses, at start,
when a settings file's modification time or size changes (polled every 30 seconds) and every 15
minutes (a CLI updated in place changes which events it knows). Only the state, event counts, version
string, the names of missing events (from the agent's own list), who installed the hooks (`agent`,
`person`, `both`) and when, the reason above, when a hook last ran, and the agent's own file path leave
the host; that path is left out when a shell would not read it as it is. Hooks that call another
pdmux-agent of the host count while that file is there. It looks at the account's own settings
from the service's environment, so a person who keeps them under `CLAUDE_CONFIG_DIR`,
`CODEX_HOME` or `XDG_CONFIG_HOME` in a shell is reported `absent` until the service has the same
variables. The host screen shows a Hooks block per program with the command to run on the host;
the hosts table and the home list show one chip for a connected host that is `partial` or `absent`
for a CLI that is on it, and nothing for `installed`, `unknown` or a host that never connected.
MCP `host_detail` carries the same under `hooks` (`reported: false` is an agent that never said).
The agent's file path, and the command made of it, go to a person signed in and to a key at
`operate` and above; a key at `read` gets the states and counts, without `hookState.bin` in the host
views and with `fixCommand: null` over MCP.
An older agent sends nothing and the dashboard says unknown.

A workflow step that rests on those hooks (`agent.start`, `agent.prompt`, `agent.answer`,
`agent.task`, `agent.wait`, `session.check`) records, as it begins on a host whose state for the
step's program is `partial` or `absent`, a hook note: the state, `n of m`, the missing events and
what the step falls back on, with about how long it takes. The table is `hookFallbacks` in
`packages/core/src/hook-fallback.ts`:

| Missing | Step | Falls back on | About |
|---|---|---|---|
| every event (`absent`) | turn steps | the profile's screen rules alone | no added wait |
| `Interrupt` | turn steps | a declined plan ends once the input box is back | 3 s |
| `StopFailure` | turn steps | a turn that fails on an API error ends at the idle notice, read as a normal end | 60 s |
| `StopFailure` and `Notification` | turn steps | that turn ends on an unchanged screen | 90 s |
| `UserPromptSubmit`, `PreToolUse` or `PostToolUse` | `session.check` | none: it can only answer `no-record` | — |
| `PostToolUseFailure` | `session.check` | a failed tool call reads as one whose outcome is unknown | — |

For `partial` the agent names the missing events (`missing` in the host's hook state): names from
the list it writes for the CLI's version, never text from the settings file. A state without them
gives the counts and no fallbacks. `unknown`, a host that never reported, and a program pdmux has no hooks for
record nothing. The note changes nothing about the step: its result, branch and timing are the
same with or without it. The run page shows it as one quiet line under the step, with
`pdmux-agent hooks install` and a link to the host's page.

Without those two events:

- a plan a person declines with Escape ends once the input box has been back for 3 seconds;
- a turn that ends in an API error ends when the CLI's idle notice (`Notification`,
  `idle_prompt`) arrives, about 60 seconds later, and it reads as a normal end (`ended: stop`),
  not a failure: without `StopFailure` nothing tells the two apart (measured on 2.1.346);
- where no hook speaks at all after that failure, the quiet screen ends the turn 90 seconds
  later (`source: quiet`).

A `/compact` typed at the prompt fires `PreCompact`, `SessionStart` and `PostCompact` and no
`Stop`; `PostCompact` with `trigger: manual` reads as idle.

### 2.3 Keys and interrupt

- **`keys`** presses up to 32 named keys (`enter`, `escape`, `tab`, `backtab`, the arrows,
  `space`, `backspace`, `ctrl-c`, the digits, `y`, `n`) into an AI CLI that is `waiting`, with
  a short gap between them, then pastes `text` if given and presses Enter when `submit` is set.
  It answers a question or a plan: a digit picks an option directly, a dialog of several
  questions ends on a submit row that needs one more `enter`, and on a free-text option the
  text follows the keys with no Enter in between. It works with no `ask` held (a trust dialog
  on first start is `waiting` from the screen alone). `KEYS_NO_EFFECT` says that the keys
  were pressed and nothing confirms the answer: the session still asks the same thing and nothing
  shows a text of it to be in, it has another answer than the text, or the agent had to stop
  between the keys (a person typed, another program came to the front). Nothing sends such keys
  again by itself. `KEYS_TEXT_UNWRITTEN` says the keys already changed what is asked, so `text` was not
  typed into whatever came next; the keys stay pressed. Before typing, the agent looks at the
  session for 300 ms after the last key, and types only if the same thing is still asked at
  every look: the CLI redraws after a key it took, and a look taken at once can still show the
  question the keys answered. Claude Code 2.1.346 in tmux showed the idle prompt 40 to 50 ms
  after the Enter that rejected a plan, and moved the cursor to a question's text row in under
  20 ms.
- **A typed answer can be in while the question stays open.** A dialog of several questions, and a
  question that takes several answers, ask the same thing until the whole of it is submitted (Claude
  Code 2.1.353). `keys` with `text` and `submit` then succeeds when the screen shows the text as the
  answer. Before Enter, the row held exactly that text. After it, the question has its tick and the
  next one is in front; after the last question, the page that lists the answers ends with the text;
  and with several answers, the ticked row holds the text and the cursor is on the row under it
  (`Submit`, in tabs `Next`). The result says `waiting` with the same ask: the rest still needs an
  answer, the submit row or page an `enter`. Anything else stays `KEYS_NO_EFFECT`: a person who went
  to another row before Enter, a text that went behind words the row already had, a text without
  `submit`, and keys without a text. ⚠ In tmux nothing counts a person's keys. One that goes to
  another row in the 3 to 6 ms between the look at the row and Enter is not seen, and where
  another question comes next the screen does not show which row Enter took.
- **A dialog that closed is a success only with the text as its answer.** One question with one
  answer, and a plan, close with whichever row Enter takes. Somebody who goes to another row behind the
  paste gets that row picked with the text as its note, or the plan approved and the text sent as the
  next prompt (Claude Code 2.1.353). So Enter goes only to the screen that shows the text in the row
  under the cursor: when another row has the cursor, or the question changed, nothing is pressed and
  the answer is `KEYS_NO_EFFECT`, with the text left in its row. A screen that shows neither in 300 ms
  (a loaded host draws late) gets its Enter. Afterwards the agent reads what the CLI printed of the
  dialog (`Which folder? → use the cache`, or `→ two · note: use the cache`; `Rejected Claude's plan:`,
  or the text as a prompt): another answer is `KEYS_NO_EFFECT`, and so is a dialog that closed with
  neither the row before Enter nor those words to say that the text is in. For the words of an
  `agent.answer` ([WORKFLOWS.md](WORKFLOWS.md)) it is `ANSWER_STILL_OPEN` when Enter was not pressed
  and `ASK_CHANGED` when another answer went in or the answer could not be confirmed.
  In tmux a person can change rows between the last look and Enter. On an idle host that gap
  measured 3 to 6 ms, or 23 to 33 ms for a plan with at least 800 letters out of sight.
  In pdmux's own engine a person's key in that time refuses the Enter.
  If a long answer scrolls out of view, the agent waits up to three seconds within the dispatch
  deadline for the matching tool result. For a question it compares the answer by its hash.
  A note on another option or an approved plan fails this check. Claude Code 2.1.353 sends
  no result hook for plan revisions. When the hooks identify the plan's call and transcript,
  the agent checks the last 64 KiB of that file under the same restrictions as for prompt
  origins. Only a rejection for that call in that conversation with the exact feedback confirms
  the revision. Missing or unreadable evidence leaves it unconfirmed. The text stays on the host.
  Without hooks or a transcript reference for the plan, the agent uses the screen and the last
  row before Enter.
- **A typed answer that ends in a backslash gets Left before Enter.** In the text row of a question,
  of each question in tabs and of a plan, Claude Code reads Enter right behind a backslash as a
  line break too: it takes the backslash out and leaves the question open (2.1.353). So the agent presses
  the left arrow once for each backslash at the end, by `keys` with `text` and by an answer in words
  alike, and then Enter, which submits the whole row from anywhere in it. It is not the space a prompt
  gets (§2): a question would hand that space to the model. No other text and no other CLI gets the
  key. An engine that cannot press it answers `SUBMIT_UNCONFIRMED`, as for a prompt.
- **`interrupt`** stops a busy or waiting AI CLI with the profile's interrupt key (`escape`
  unless the profile names another) and waits for it to be idle (`INTERRUPT_NO_EFFECT`
  otherwise). An idle CLI is answered at once. With `busyOnly` (agent 0.1.51) a waiting one gets
  no key and the answer is `NOT_READY`: the key would refuse its question. A question that opens
  between that look and the key is refused all the same. From agent 0.1.52, when the CLI's hook
  record holds a question reported from a second before the look up to the look that saw the CLI
  idle again, a `busyOnly` answer is `QUESTION_REFUSED` instead of `ok`; its message ends with the
  tool the hook named, in parentheses, when that name is 1 to 64 letters, digits, `_`, `-`, `.` or
  `:`. A question reported after that look began may have opened once the CLI was idle, and the
  caller sees it on its next look. Without hooks the answer is `ok`, as before.
- Both keep every check of §2: same foreground process group, same input sequence, and the
  session lock. A native session in an engine older than this feature answers
  `SESSION_ENGINE_UPDATE_REQUIRED`; in tmux the keys go through `send-keys` by name.
- **`SESSION_NOT_FOUND` is what tmux or the session engine said**, in every action. A tmux that ended
  with an error of another kind (its server broke off, its socket may not be opened) said nothing
  about the session, and is `DISPATCH_FAILED` too. A request whose
  time ends while one of them is being asked gets the answer of one whose time ends between two
  looks: `KEYS_NO_EFFECT`, `ANSWER_STILL_OPEN` or `INTERRUPT_NO_EFFECT` after the keys,
  `DISPATCH_TIMEOUT` otherwise. One that gives no answer with time left is `DISPATCH_FAILED`.
  `pdmux-agent session state|send|start` finds its session the same way: a tmux that gives no answer
  is `DISPATCH_FAILED`, an engine that gives none `SESSION_CONNECTION_LOST`.

### 2.4 What a session did: the record of tool calls

A workflow's `session.check` step ([WORKFLOWS.md](WORKFLOWS.md) §3.9) asks the host whether a
coding CLI ran what it was asked to after a prompt. The agent answers from a record the CLI's
hooks keep, and from git.

- **What feeds it.** Claude Code's hooks, through `pdmux-agent hook`: `PreToolUse` before a tool
  call, `PostToolUse` after one that succeeded, `PostToolUseFailure` after one that failed. A
  shell command that exits non-zero sends `PostToolUseFailure` and no `PostToolUse`; a call
  interrupted with Escape sends neither, so its start stays alone and its outcome is unknown
  (measured with Claude Code 2.1.346, 2026-12-14). Other CLIs keep no record, and a check answers
  `unsupported-cli` for them. From 0.1.51 the agent adds these hooks by itself (§2.2); for an
  older one, run `pdmux-agent hooks install` on the host.
- **What it keeps.** Per call: the time, the tool's name, whether it succeeded, failed or has not
  ended, and for a shell command its command line cut to 2,000 characters, for an edit or a write
  the file's path. Since agent 0.1.51 also the input of every other tool, for the `input` conditions
  of a check: its top-level fields that are text, a number or true or false, at most 16 fields of at
  most 500 characters each and 2,000 characters in one call. A value is kept whole or not at all; a
  longer one, a list or an object, and a field past those bounds are kept by name only, and so is
  what a tool writes into a file (`content`, `new_string` and the like, under the names MCP servers
  use for them too) and a field named as a credential (its name ends in `password`, `token`, `secret`, `access_key`,
  `secret_key`, `signing_key`, `pwd`, `jwt`, `otp` and the like). A condition on a
  field kept by name only, or on a call recorded by an older agent, answers "cannot tell". Before the agent pastes a prompt or presses keys into the session, it writes a
  mark with the request's id, so "since the prompt of step X" is "later in the file than X's
  mark" and no clock is compared between the server and the host.
- **Where, and for how long.** `<terminal key>.tools` in the hooks' folder
  (`~/.cache/pdmux/activity`, readable only by the agent's account), so an agent restart keeps
  it. At most 500 calls and 24 hours per session. It is removed about 10 minutes after the agent
  stops seeing the terminal, or after 24 hours with nothing written. A hook never blocks the CLI
  and never fails it: it answers at once, and a record it cannot write is skipped.
- **Which terminal.** A tmux pane is named by its socket, its tmux server and its pane id. tmux
  numbers panes from `%0` again on every server, so the server is a part of the name: its pid
  and, on Linux and macOS, the time that process started. The hook reads the pid from `TMUX` and
  the start time from the process table, without running tmux; the agent reads the same from
  tmux's `#{pid}`. When the agent sees another server on a socket, it removes the records of the
  one before, whose sessions no longer exist. Records written by an agent before 0.1.49 are
  among them, so for a session already waiting when the agent is updated, the dashboard reads
  its screen until the CLI's next hook.
- **What leaves the host.** Verdicts only: per rule, passed or not, a reason from a fixed list and
  a count. Never a command line, an input, a path or any output. The command lines and the inputs
  (an address, a search, what a subagent was told) can hold secrets, and they stay in the account's
  own file, as the CLI's own transcript does. Who may edit a workflow can learn about a value by
  asking with one pattern after another, as with a command line; they can also prompt that session
  and read its screen.
- **Git rules** are measured by the agent in the session's working folder with read-only git
  under time limits, not taken from the record.
- **The note of the folder, for what the run changed.** A `clean` rule with `scope: "run"` compares
  the folder with a note the agent takes at the run's first start or prompt on the session. The
  server asks for it on that request (`noteFolder: true`, only when the definition has such a rule
  for the session; never in a dry run). The agent takes it after the request's checks pass and
  before the mark and the typing, so a request those checks refuse notes nothing. The server then
  asks on the next start or prompt, as it does after a request that expired in the queue or that it
  refused before sending; one whose folder tmux or the session engine failed to name types nothing
  and is sent again with its note (`AGENT_BUSY`); any other refusal keeps the note, since it can come after a keystroke. The note is
  `<state folder>/run-notes/<request id>.json`, readable only by the agent's account: the
  repository's top folder, `HEAD`, the branch and its upstream, the commits that hold work (local
  branches, stash entries, other worktrees' `HEAD`s), and per changed file its kind and a hash of its content, mode and index state, with file
  names kept only as SHA-256 hashes. It is bounded (2,000 files, 32 MiB hashed per file, 256 MiB in
  all, 1,000 such commits, 5 seconds) and marked incomplete past them. It survives a restart of
  the agent; a note older than 24 hours is not read, notes that old are removed, and at most 256
  are kept. The server asks once per run and session on a host, and the check names that request
  whatever became of it once it reached the agent; a missing note answers "cannot tell" (`run-start-unknown`), never a pass. The note and the file names never leave the host and are never logged. What counts as the
  run's: [WORKFLOWS.md](WORKFLOWS.md) §3.9.

⚠ **EVIDENCE, NOT A BOUNDARY.** The hook is a command any process in the session can run, with a
payload of its choosing; a call the CLI made and a line a process wrote look the same. The record
catches the mistakes of a session that means well (tests forgotten after the last edit, a push it
was not asked for). It cannot stop a session that wants to cheat, and the git rules read a
repository the session can change. A session that must not act outward needs that permission
taken away, not checked after the fact.

## 3. Holding a session: leases

A workflow that needs several steps in one session takes a **lease**. While it is held, only
requests that carry the lease id are accepted (`SESSION_LEASED` otherwise). A lease holds the
session's input, not its screen: a screen read is accepted without the lease id, because it
types nothing and the pane already shows the same screen to a person. That is what lets an
approval that asks someone to answer the AI be decided over MCP with the question in view (over MCP
or the REST API, only a key its person gave the `workflow:approve` scope decides one,
[MCP.md](MCP.md) §11). A lease expires
(30 minutes by default, at most 4 hours) unless renewed. A tmux session's lease, and what was chosen
for its two switches (§1.1), end at the first heartbeat that no longer lists the
session: the next tmux server numbers its sessions from `$0` again, so an id names a session only
while the host keeps reporting it. What was still queued for it is refused as `SESSION_GONE`, so it is
not typed into the next session with that number. The same happens when the session is still listed but tmux made it at
another time: tmux was replaced while the agent was away. A tmux that does not answer ends nothing, because the agent
keeps reporting the last list it read. A native session's id is given to no other session, but after a restart of the machine
it comes back with a new shell.

**A lease is for one session, not for whichever has its key.** It keeps when its session was created (`createdAt`), and ends with
the first report that has another time, also where this server was restarted together with tmux or the machine and knows no
report from before; what comes under it until then goes out with that time, so the agent types it into no other session. A lease taken before the host said the time
gets it from the first report that does. This holds for a native session as well. What somebody chose for a native session's two
switches stays when it comes back.

**Every request says which session it is for** (`dispatch.sessionCreatedAt`): when it was created, as the host reported it
when the request was made, when its lease was taken, or when a run's `session.pick` took it. After a restart of tmux or of the
machine the server has the old list for a few seconds more, and the keys on it are new sessions' already. So the agent compares the time with the session it finds,
on every look and right before each key, paste and Enter:

| What it finds | The answer | The request |
|---|---|---|
| another time, or one it cannot read, before it typed anything (reading the screen too) | `SESSION_MAY_BE_ANOTHER` | `refused`: nothing was typed, and it is not tried again by itself |
| the session changed or ended after text went in | `SESSION_NOT_FOUND` | `failed`: some of the text may have gone in, so it is not tried again by itself |

`SESSION_NOT_FOUND` is also the answer for a session that was gone from the start. tmux keeps whole seconds: two sessions
with one number that were made in the same second cannot be told apart. An agent that does not report the time ignores the
field, and for a session whose time is not known the request carries none. Only this way of typing is covered: a pane that
is open in a browser, and MCP's `session_send_keys`, write to the session that has the number.

If a person types into a held session, the lease is marked **intervened** and stops accepting
dispatches (`LEASE_INTERVENED`) until its holder releases it. Keys that answer the CLI's own
question (a permission prompt, a choice) are not typing: the agent reports them as
`humanAnswerAt`, not `humanInputAt`, and they stop no lease (WORKFLOWS.md §4). The pane shows this, and its menu
can release the hold. A lease a workflow run holds is another matter: released, the session is gone for that
run. There the pane and the refusal point to the run's page, where the workflow's owner or a fleet
administrator, signed in, can let the run go on (WORKFLOWS.md §4), as an API key with `runs:override` can (MCP.md §1). The agent reports the last time a person typed in whole seconds, so a key
pressed in the same second the lease was taken counts as an intervention: a false one pauses a
workflow until somebody releases it, while a missed one would let it type over a person.

A prompt pdmux submitted itself is no intervention, also when the host reports it as a person's. An
older agent does that: it forgets a request ten minutes after it ended, and reports its prompt once the
next one goes to the same session. The server compares the reported second with the requests it sent
to that session, under this lease or any other, that the agent answered `ok`, and with the chat messages it handed over. Keys typed, input whose
source the agent does not name, a prompt at any other time, and text a request left in the input
box without Enter (`submit: false`) stop the lease as before.

**A host's clock may be wrong.** What an agent reports of a session (`since`, `humanInputAt`,
`humanAnswerAt`) is by the host's clock, and a lease, a request and a step are by the server's. The
server knows how far apart the two are from the host's reports: each says when the host made it
(`ts`), and the server knows when it arrived. Every comparison of one with the other moves the time
first (`apps/api/src/hosts/host-clock.ts`), so a host three minutes ahead or behind gets the answers
of one whose clock is right, to within a second or two. The smallest difference of the last three reports counts, since
a report can be late but not early, and up to two seconds count as none: times are whole seconds and
a report takes a moment to arrive. After a server start the clocks are taken to agree until the host
reports. What is stored stays as the host wrote it.

Known limit: a clock that is set **back** after somebody's typing was acknowledged makes the next
typing look older than that one, so it does not stop the lease until the clock has passed it.

The lease keeps what the input was (`intervenedBy`, §2.2: `source`, `tag`, `origin`) until it is
acknowledged. The pane's mark and menu say it, as do the `LEASE_INTERVENED` refusal's message and
`details.intervenedBy`, a dispatch that refusal ended (MCP `session_dispatch_status`), and
`session_lease`. The audit row `session.lease.intervened` is written once per stop and carries the
source and the tag only.

**Typing is the same on both engines.** A key a person types through a pdmux terminal stamps
`humanInputAt` with `source: keys`, in a native session and, since agent 0.1.49, in a tmux session.
One function in the agent judges both: keys only, not the wheel, mouse reports, focus reports or
the terminal's own replies, and not what pdmux itself sends for a run (a dispatch to tmux goes
through `tmux send-keys`, never through a terminal). Looking, scrolling, resizing, attaching and
"fit to this screen" type nothing. In a session a dispatch named in the last 24 hours, a typed key
asks for an early heartbeat, as a hook's prompt does, so a hold stops within the early beat's
2-second minimum gap rather than at the next regular beat. The agent is not told which sessions a
run holds; a run that starts the CLI or sends it a prompt names the session that way. A session a
run only picked and waits on is not named, and there, as everywhere else, a key waits for the
regular heartbeat, as typing in every session would otherwise raise the beats from 12 to up to 30 a
minute (about 1.8 KB a beat, plus 0.3 KB a session, measured on one host). The list of named
sessions lives in the agent's memory: after a restart, a session has the early beat again from its
next dispatch. In a tmux session the time of a key lives in the agent's memory until a heartbeat
carries it: an agent that restarts right after a key can lose it, and the hold then stops at the
next key or prompt. A native session's engine keeps its own.

⚠ **Behaviour change in 0.1.49.** On a tmux session a run holds, a person's first typed key in a
pdmux terminal now stops the lease, and a wait that settles after it takes `intervened`. Before,
only a submitted prompt did.

**Keys typed in another terminal attached to the tmux session** (ssh, a terminal app) are not seen
until a prompt is submitted in the CLI. tmux has no record of a person's keys: the client
activity time in `list-clients` moves for a key, but also for a focus report, a click, a wheel
turn and the terminal's reply to a device attributes query (tmux 3.4, measured 2026-12-14). Using
it would let a person who only looks at the session, or scrolls it, from another terminal stop a
run. Looking is not intervening, which is the same rule pdmux's own terminals follow.

## 4. Every request goes through the job queue

A request is stored first (`session_dispatches`), then a job carrying only its id is put on the
`pdmux.session.dispatch` queue. The job handler re-checks the switches, takes the resources the
request needs, sends the frame to the agent and returns without waiting. The agent's result
settles the row.

- **Resources** are rows with a unique key in `automation_slots`: the session (one at a time),
  the lease, and the host's AI-start slot (one start per host at a time). A workflow step's command
  and its job (`agent.run`) have rows there too, told apart by `kind`. A request takes all
  of them or none. One that cannot is left queued, and whoever releases a resource wakes the
  oldest waiter for it, so a session's requests run in the order they arrived.
- **Retries.** `AGENT_BUSY`, `SESSION_BUSY` and an offline host go back in line with a back-off.
  A queued request expires after 10 minutes.
- **A chat message that waits for the AI** ([CONVERSATIONS.md](CONVERSATIONS.md)) is a request of this queue
  with `inlet`: the agent gives it to the CLI by the CLI's own means and types nothing. It waits up to an
  hour, holds no resource meanwhile, and is not said to hold the session. Only a later chat message waits
  behind it; every other request passes it. On `INLET_LATER`, `INLET_GONE` and an offline host it has no
  back-off: the session's next change or the sweeper tries it again. `INLET_UNSURE` is `needs-attention`.
  A note's wake and a workflow's step never have `inlet`.
- **No resending when the outcome is unknown.** If the agent goes silent, the paste or Enter is
  not confirmed, or the time runs out, the request becomes `needs-attention`, not a retry:
  typing the same prompt twice is worse than asking a person.
- **No resending into another session.** `SESSION_MAY_BE_ANOTHER` and `SESSION_NOT_FOUND` are final (§4).
- **A sweeper** runs every minute. It wakes requests whose wakeup was lost, expires resources
  whose holder disappeared and closes old rows. Rows are kept for 30 days.
- **The text is kept only until an outcome.** A finished row keeps the length of what was sent,
  not the text. A chat message keeps it until the chat's history has it, its writer clears it or its time
  there is over.

A wake for a session's notes has `via: "note"`, and can hold nothing but pdmux's sentence about them.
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
| `POST /terminal/:hostId/sessions/automation` | `enabled`: turn automated input into a session on or off (off also ends its lease). `wakeOnNotes`: whether a note that waits may wake it; 409 `SESSION_AUTOMATION_OFF` when turned on where automated input is off. 403 `AUTOMATION_OFF_BY_PERSON` when a key of the write tier switches on what a person switched off (§1.1). At least one of them, from a person or a key of the write or admin tier; answers `{ enabled, enabledFrom, wakeOnNotes, wakeOnNotesFrom }` as they stand |
| `POST /terminal/:hostId/sessions/send` | paste `text` into an idle AI CLI, `submit` presses Enter |
| `POST /terminal/:hostId/sessions/keys` | a person signed in through the browser answers the CLI's own question: `keys` (1 to 32 dispatch key names), optional `text`, `submit` (default false) and `askId` (the id the agent gave the question shown, absent when it has none). An API key is refused. Under a lease a run holds it passes only when `askId` names the question the server last saw the CLI ask (`muxActivity.ask`); the lease is not marked intervened and the run's step records `humanAnswerAt`. The question is checked again when the keys go out |
| `POST /terminal/:hostId/sessions/start` | start `program` with `model`, `effort`, `permissionMode`, `cwd` |
| `POST /terminal/:hostId/sessions/screen` | read the session's screen as plain text |
| `POST /terminal/:hostId/sessions/lease` | take a lease (`ttlSec`, 60 to 14400) |
| `POST /terminal/leases/:leaseId/renew` · `DELETE /terminal/leases/:leaseId` | renew or release |
| `GET /terminal/dispatches/:dispatchId` | a request's current state |

`send`, `start` and `screen` wait up to `waitMs` (default 20 s) for the outcome and answer 202 with
the dispatch when it has not arrived yet. A refused request is still a 200 with
`status: "refused"` and a `code`: the request was handled, the session was not ready. Starting a
CLI in `bypass` mode, where it asks before nothing, needs a fleet administrator, and so does
a mode that the stored definition of the program turns into one that skips approvals
([WORKFLOWS.md](WORKFLOWS.md)), and `planBypass`: the CLI starts in plan mode, and in this mode choice 1 of the plan dialog approves
the plan and switches the session to bypass (Claude Code 2.1.346 starts it with
`--permission-mode plan --allow-dangerously-skip-permissions`). Without that flag, choice 1 of the
same dialog is `Yes, and use auto mode`.

`auto` starts the CLI in its own auto mode (Claude Code: `--permission-mode auto`), where the
CLI's classifier judges each action instead of asking a person. It needs `operate` like `default`,
not an administrator, and agent 0.1.49 or newer (an older one is never sent it: `AGENT_TOO_OLD`).
Where the CLI cannot use auto mode (the model, the plan, an administrator's setting) it starts in
its manual mode without an error. The agent reads the mode off the CLI's footer (the lowest such row
on the screen): the answer's `activity.permissionMode` is `auto` when the footer shows auto mode
and `default` when it shows the manual mode (WORKFLOWS.md §3.8). It is read off the screen, and a
program's output can print a line that looks like the footer, so it informs a person and decides
nothing.

On a host where Claude Code's bypass warning has never been accepted (`WARNING: Claude Code running
in Bypass Permissions mode`, `❯ No, exit` / `Yes, I accept`), the warning shows about 0.3 seconds
after the command line (measured 2026-12-14 on 2.1.346, both modes). What happens next depends on
who started the CLI:

- **A route above, an MCP tool, or a person.** `start` answers `needs-attention` with
  `START_WAITING`, the activity `waiting` from the screen. Nothing accepts the warning for you; a
  person answers it in the terminal.
- **A workflow whose owner allowed bypass** (`allowBypass`, [WORKFLOWS.md](WORKFLOWS.md) §6). Its
  `agent.start` sends `acceptBypassWarning`, and an agent from 0.1.48 accepts the warning itself,
  only when all of these hold:
  - the mode is `bypass` or `planBypass`;
  - the screen matches the program profile's `bypassWarning` as a whole: the text, the two
    options in order with one cursor, and the footer, read up from the bottom of the screen to
    the rule line that opens the dialog;
  - the option is found by what it says (`Yes, I accept`), not by its place in the list.

  The agent moves the cursor to that option and reads the screen again. It presses Enter only
  when that read shows the same dialog with that option selected. Anything else answers
  `START_WAITING`, and nothing more is sent: a reworded or different dialog, a cursor that did
  not move, a person's typing, a second question after the warning. The dispatch result carries
  `bypassWarningAccepted`: true when the agent pressed accept, even if a second question then
  stopped the start. The step's record and the audit say so ([WORKFLOWS.md](WORKFLOWS.md) §9).
  The server sends this consent only to an agent from 0.1.49, as it does the folder's (below).

The first start in a folder the CLI has never worked in asks a question of its own, in every mode
and before the warning when both show (measured 2026-12-14 on 2.1.346: 0.1 to 0.5 seconds after the
command line, the same question in `default`, `bypass` and `planBypass`):

```
 Accessing workspace:

 /home/user/work/issue-42

 Quick safety check: Is this a project you created or one you trust? (…)
 …
 ❯ No, exit
   Yes, I trust this folder

 enter to confirm · esc to cancel
```

Claude Code writes the folder as an absolute path with every link resolved. A folder with its own
settings gets one more sentence before `Security guide`, saying what trusting it loads, and a
folder whose settings declare hooks also gets a warning naming the files that declare them:

```
 ⚠ This folder configures hooks that can run commands without asking, declared in
 .claude/settings.local.json

 Trusting this folder loads .claude/settings.local.json (runs commands).
```

A `.mcp.json` in the folder or above it adds `.mcp.json here or above (MCP servers)`. Trusting a
folder loads everything it declares: hooks run, and settings can enable a plugin whose own hooks
and MCP servers start with it. A settings file that only enables a plugin gets the plain
`Trusting this folder loads .claude/settings.json.`, so the wording does not say what will run.

Claude Code 2.1.347 (measured 2026-12-15) adds one sentence to every form of the question, the plain
one included, right before `Security guide`: `Files here can run code and change settings without
asking.` The profile lists the two known forms, with that sentence and without it, and nothing
else: a question that differs from both in any other way is a form no agent knows, and the start
waits for a person (`START_WAITING`, with no cause in the record).

Claude Code 2.1.353 (measured 2026-12-19, at 40 to 120 columns) asks another question, and **it no
longer says what trusting the folder loads**:

```
 Trust this folder?

 /path/to/folder

 Files here can run code without asking. Learn more

 ❯ No, exit
   Yes, I trust this folder
```

A path that does not fit on one row stands behind a gutter (`│ `), and the address of `Learn more`
follows it in a terminal the CLI draws no links in. The rows are the same for an empty folder and
for one with hooks, permissions, an `.mcp.json`, agents or skills, so there the agent's own look
(below) is the only thing that tells them apart. The profile names the folder of this question in
the group `pathOnly`, which only an agent from 0.1.54 reads; an older agent finds no folder in the
question and leaves it to a person. Inside a repository, or in a worktree, the CLI asks `Trust this
repository?` about the repository instead of the folder: that always waits for a person, as the
older question about a folder *and its repository* did. So does a folder whose name ends with a full
stop: a sentence drawn after the folder must not be read as part of its name.

**pdmux answers the question only where it names nothing to load.** The profile's `folderTrust.text`
is the plain question above and nothing else; it is the key every agent reads, an older one
included, so no agent accepts a wording that names anything. The profile's `folderTrust.declares`
(one pattern for each of `settings`, `hooks` and `mcp`, searched for in the question; an agent
before 0.1.49 ignores it) only says what a wording named. The wording is not relied on either: a
newer CLI may say it differently. Before any key, the agent looks in the folder and in each folder
above it, up to the home folder or the file system root, for a `.claude` entry (settings, and
the agents, skills, commands and workflows 2.1.347 named too; an agent before 0.1.54 looked above
the folder for `.claude/settings.json` and `.claude/settings.local.json` alone) and an `.mcp.json`.
It only checks that a name is there (`lstat`) and never opens or reads a file. The home folder's own
`.claude` is the account's settings and is not counted there; a `.mcp.json` in the home folder is.
If any is there, or the question names anything, the start waits for a person, whatever the screen
said. A start folder whose path does not fit on one line of the CLI's question (98 characters in a
100-column terminal, 96 since 2.1.353) is drawn over several rows. The agent takes them for the
start's folder only when they are exactly what the CLI draws for that whole path: rows right below
each other with the same margin, each one broken where it had no room for what follows, in the
middle of a name or at a space, which the CLI then leaves out (measured with Claude Code 2.1.347 and
2.1.353, wide characters included). Because the left-out space does not show, `issue 42` and
`issue42` broken there look the same, and on one line or several a space of any kind at the end of
the path does not show either: when a folder on the host would be drawn like the start's, or the
agent cannot list the folders to see (for every start, the one that holds the start's folder), the
start waits for a person. So does every other path that is not letter for letter the start's. An agent older than 0.1.49 is not asked to answer these
questions at all, so its start waits for a person.

**The CLI keeps the answer for good.** Claude Code stores it for the host account in its own
settings file in the home folder (`~/.claude.json`, `projects["<folder>"].hasTrustDialogAccepted`)
and never asks about that folder, or any folder inside it, again. Measured on 2.1.346
(2026-12-14): after a person trusted a folder by hand, a new folder inside it started with no
question, and a `SessionStart` hook in that new folder's `.claude/settings.json` ran; a
`.mcp.json` there brought only the CLI's separate question about the project's MCP servers
(`New MCP server found in this project`), which no start answers. So settings that run commands,
added later to a trusted folder or to a new folder inside one, load at every later start, by a
run or by a person, with no question. **Trust lasts for good on that host account and covers
every folder that will ever be below the trusted one.** So the practical way to run real
repositories hands-free is that a person trusts the folder that holds the work folders once on
the host, after reading what is in it: the CLI then asks nothing below it, and pdmux has nothing
to answer. That covers hooks too: a repository cloned there later has its hooks run at the next
start with no question. pdmux's own answer is only for a new, empty kind of folder. Again it depends on who
started the CLI:

- **A route above, an MCP tool, a person, or a workflow in any other mode** (`default`,
  `acceptEdits`, `plan`, `auto`). `start` answers `START_WAITING`; a person answers the question once,
  in the terminal, for each new folder.
- **A workflow whose owner allowed bypass, in `bypass` or `planBypass`.** Its `agent.start` also
  sends `acceptFolderTrust`, and an agent from 0.1.48 accepts the plain question with the same care
  as the warning (the profile's `folderTrust` matched whole, the option found by its text
  `Yes, I trust this folder`, the screen read again before Enter), and one more condition: the
  folder the question names must be the step's `cwd`, with `~` expanded to the agent's home
  folder and every link resolved. Both reads compare it. A step with no `cwd`, a `cwd` that cannot
  be resolved, or a question about any other folder (a parent, a folder inside it, a path over
  several rows that are not exactly the `cwd`'s) gets no key and answers `START_WAITING`. A key the CLI drops is
  pressed again, at most three times, for either dialog: once, in a workflow on a loaded host,
  Claude Code dropped the first Down it was sent. Right before Enter on the folder-trust question
  an agent from 0.1.54 looks at the folder once more, and if something for the CLI to load came to
  be in the meantime it presses nothing more and leaves the question to a person. A question is read only from the CLI's own
  screen. Before any key, and at every read after, the program in front of the session must be
  the CLI this start ran from the session's shell (for tmux the pane's foreground process, for
  the native engine a child of the shell it started), or the start presses nothing and waits.
  Rows that were on the screen when the CLI came to the front are never read as its question,
  and a question already there at that moment is left to a person: a shell profile that prints
  a file holding the question cannot be told from the CLI asking it. That moment is the first
  screen the agent reads after a process check has already shown the CLI in front. The shell
  has run the CLI by then, but with tmux what it printed before may not all be drawn yet, so a
  row of the question's frame or text below the command line on that screen also leaves the
  question to a person, and every later screen must be read after a process check that showed
  the same CLI. Until it sees the CLI, such a start waits 20 ms between looks rather than
  250 ms, so a question the CLI draws after that first screen is answered; in a real run
  Claude Code 2.1.347 drew its bypass warning before the first look of a 250 ms wait in three
  starts of four. A CLI that draws its question before that screen is read still leaves it to a
  person. The result carries
  `folderTrustAccepted`, and when both dialogs show the agent answers them in the order they
  come. The step's record (`trustedFolder`), the run page and the audit row
  `workflow.run.folder-trust-accepted` (`folder`) name the folder the agent judged, with every
  link resolved, as its result reports it (`folderTrustFolder`), never the step's `cwd` text: with
  a `cwd` that is a link, the CLI trusts the folder behind it. A result without the field (an
  agent before 0.1.49) names no folder. Control characters, separators and format characters
  (direction marks, U+061C, zero-width characters) show as `�`, the folder is cut on a whole
  character after 512 UTF-16 units, and the run page draws it apart from the words around it with
  its direction isolated.
- **The same workflow, in a folder that declares something.** An agent from 0.1.49 presses
  nothing and answers `START_WAITING` with `folderTrustDeclares` (`settings`, `hooks`, `mcp`: what
  the question named and what the agent found) and the reason in its message (`a folder-trust
  question: the folder declares project settings and MCP servers, and a start answers it only
  for a folder that declares nothing`). The run page says it in the reader's language; an older
  server shows the agent's message. Only those fixed words leave the host, never the screen's
  text.
- **The same workflow, where trusting the folder would trust more than a new folder.** An agent
  from 0.1.49 also presses nothing, and says why in `folderTrustWhy` beside the folder:
  - `home`: the folder is the home folder, a folder above it, or `/`. The CLI words that question
    with a sentence of its own (`This is your home folder, so Yes lasts for this session only`,
    Claude Code 2.1.346), which no pattern relies on: the rule is the folder, not the words.
  - `below`, with the declares words: a folder below it holds a `.claude` entry (`settings`) or an
    `.mcp.json` (`mcp`). Trusting the folder would trust them at a later start there. The agent
    looks below the folder breadth first, by name only, opening nothing but folders, dot folders
    included. It compares the two names in any letter case on every host: a case-insensitive
    file system (the default on macOS) loads `.Claude/settings.json` as the CLI's own.
  - `shared`: another user could change the folder or a folder below it, and what they put there
    would load at a later start with no question. The agent waits when the folder (links
    resolved) or any folder the look below visits belongs to another user, can be written by
    every user (`/tmp`, `/dev/shm`), or can be written by a group other than the agent user's own
    primary group. A person's own folders that only their own group may write (a clone made with
    umask 002) are answered. It reads the owner and the mode bits, not access control lists, so a
    folder an ACL opens to another user is not seen. On Windows it cannot read this, so a start
    there always waits.
  - `unlooked`: that look could not finish. It stops at 2,000 entries or 250 ms, at a folder it
    cannot read or whose owner it cannot read, and at a link to a folder, which it does not follow. Nothing is skipped, `.git`
    included, so a real checkout reaches the bound and waits: trust its parent once instead.
    Measured 2026-12-14 on a host with load 17 on 8 cores: the CLI took 0.86 to 1.15 s to draw its
    question, and 2,000 entries took 3 to 10 ms with the folders cached and 300 to 490 ms without.

  The run page says why, and what a person can do: answer it in the session, or trust a parent
  folder once on the host. A word the server does not know is kept as `other` and shown with no
  cause; the word itself is never shown.
- **The same workflow, when a part of its folder filled in empty.**
  `~/work/{{ nodes.name.output.stdout }}` after a command that printed nothing names `~/work/`,
  and trusting that would trust every folder below it. The engine then sends only the warning's
  consent: the start still happens and waits at the question, and its record says
  `folderTrustHeld: true`. A part that fills in blank (only spaces) counts as empty. An input
  left empty is not in the run at all, so a folder that names it fails the step as
  `TEMPLATE_MISSING` and nothing starts.

A dry run's `agent.start` takes the session and starts the same CLI in the same folder
([WORKFLOWS.md](WORKFLOWS.md) §5.6), and **answers neither question**: both answers stay on the
host for good, outside the run. It sends `judgeStartQuestions` in place of both consents; an agent
from 0.1.49 judges them as a run's start would and presses nothing. The step waits at the first
question with `dryRunStart`: `would-answer` (with the folder, or for the warning), `would-wait`
(with why), or `could-not-tell` (an agent before 0.1.49 is sent nothing to act on, below). No
audit row says anything was accepted. The screen is left for a person, and the run page says the
dry run stops there until a person answers in the session or trusts a parent folder once on the
host. The folder of a start should be a fixed path, or come from values the workflow's author
controls. Trigger data (a webhook body, an issue's text) can fill the template, and a run's start
then trusts whatever folder it names, if that folder passes the rules above.

The server keeps `acceptBypassWarning`, `acceptFolderTrust` and `judgeStartQuestions` only on a
workflow's `start` in one of those two modes. It drops them from every other request, whatever
the caller sent, and sends `judgeStartQuestions` in place of the other two.

**It sends none of the three to an agent before 0.1.49.** An older agent does not look at the
folder (not above it, not below it, not whether it is the home folder) and would trust a parent of
every work folder; it ignores `judgeStartQuestions` and would press in a dry run. The server reads
the version the host reports when it sends the start, compares it as release numbers (`0.1.100` is
newer than `0.1.49`), and counts a version it cannot read as older. Such a start still happens and
waits at the CLI's first question, the bypass warning included; its record says
`startConsentFloor: "0.1.49"`, and the run page says that the host's agent is older than that
release and cannot check the folder: update the agent, or a person answers in the session. A dry
run's start there says the same, and that it stops for a person. An agent built from the main line
before these checks were complete also reports 0.1.49 and would be sent the consents; such builds
were only ever made for testing, and none may be shipped.

The host list (`GET /hosts`) carries `automation: { enabled, enabledFrom, wakeOnNotes, wakeOnNotesFrom, lease, pending }`
on each session. `enabled` and `wakeOnNotes` are what holds now; the two `…From` say `session` where somebody chose it for
that session and `organization` where the default decides. A server of 0.27.0 or older leaves the block out of a
session nobody allowed, and the two `…From` out of every one.

## 6. MCP tools

| Tool | Tier | Does |
|---|---|---|
| `session_find_free` | read | the sessions `session.pick` could take: on, not held, with nothing waiting, in the state asked (`idle` AI CLI whose subagents have ended, or `shell` with nothing running in it), and offered: somebody switched automated input on for that session (§1.1) |
| `session_dispatch_status` | read | a dispatch's state |
| `session_send` · `session_screen` · `session_lease` · `session_release` | operate | as the routes above |
| `session_start_agent` | operate; `bypass` and `planBypass` need admin | as the route above |

| `session_automation_set` | operate | turns automated input into one session (`enabled`), its wake on a note (`wakeOnNotes`) or both on or off, as the pane's menu does, and answers how both stand and where each comes from. What a person switched off, only a person or an admin key switches on again (`AUTOMATION_OFF_BY_PERSON`, §1.1) |
| `automation_defaults_get` | read | the two defaults of the organization |
| `automation_defaults_set` | admin, and only for a person who may change the fleet settings | changes one or both defaults, as the fleet settings do |
| `session_create` | operate | opens a named native session, as a new terminal does, and returns its id |
| `session_send_keys` | operate | presses up to 16 keys from a fixed list in a native session |

A session can also say what it is working on with a work claim (`claim_set`, `claim_check`),
which other sessions and people see on the home page. A claim is a signal between sessions and
puts nothing into a terminal: see [`CLAIMS.md`](CLAIMS.md).

A host outside the token's scope is not found, never forbidden. `host_sessions` reports each
session's id, what runs in it, how its two switches stand and where each comes from, so a model can
pick a target without guessing.

⚠ **An empty answer of `session_find_free` does not mean that input is off.** It lists no session that is on only
by the default. A session the person names takes `session_send` all the same.

### 6.1 Doing what a person does in a pane

The last three tools are not dispatches. They do what a person does in the dashboard, through
the same path: the API opens a terminal to the host as the token's person would, through the
relay the browser uses, with the same authorization (a parked host is refused, a host outside
the scope is not found) and the same `terminal.open`/`terminal.close` audit. There is no agent
change behind them.

- **`session_automation_set`** is the pane menu's two switches. Both are on by default (§1.1), so one
  that is off is somebody's choice, and the description tells a model to turn it on only when the
  person asked. Off also ends any lease.
- **`session_create`** opens a named native session at 80 × 24 and lets go of it at once. A
  shell runs in it and nothing else; its switches follow the organization's defaults, as in any new session. The name
  follows the pane's rule (1–32 letters, digits, `-`, `_`), and the engine's refusal comes back
  as its code (`SESSION_EXISTS`, `NATIVE_SESSIONS_UNSUPPORTED`).
- **`session_send_keys`** answers what a CLI asks with a key, not text: `enter`, `escape`,
  `tab`, `space`, `backspace`, the four arrows, `y`, `n` and the digits, at most 16 per call.
  Text goes through `session_send`, which checks that the program is waiting for it (§2);
  the list is kept to keys that answer, not keys that write. It needs the same switches as
  a dispatch (§1), apart from the lease.

⚠ **Pressed keys count as a person's typing, on purpose.** They reach the session engine as
input from a terminal, exactly as a person's keys do, so a lease on that session (the
token's own included) is marked intervened and stops taking dispatches (`LEASE_INTERVENED`),
and a workflow step waiting on the session reads it as a person carrying on. Doing otherwise
would need a second kind of input the engine trusts, and a key that "does not count" is a key
that can answer a question a person was meant to answer. The tool's description says so, so a
model knows before it presses anything.

⚠ **The screen keeps its size.** A native session's screen follows the viewer that typed last,
so a viewer that types at its own size would resize a person's pane. The tool attaches
smaller than any pane, reads the size the session's screen has, resizes to exactly that and
only then presses keys. A session nobody watches is typed into at 80 × 24. The order is the
assertion of `[TC-PDMCP-079]`; typing before the resize lets the first key land at the wrong
size.

## 7. What is recorded

Allowing and stopping are audited as `session.automation.enable` / `.disable`, letting notes wake a
session as `note.wake.enable` / `.disable`, and each wake as `note.wake`. Each request is
audited as `session.dispatch.<action>` and its outcome as `session.dispatch.<status>`, with the
target, the length of the text and the result code.
**Never the text** — a prompt can carry anything. MCP tool calls follow the same rule:
`session_send_keys` records how many keys it pressed, never which.
