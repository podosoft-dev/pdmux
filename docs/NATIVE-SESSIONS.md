# Native persistent terminal sessions

The agent includes a local terminal engine for macOS, Linux and Windows. Creating a
native session needs no tmux, WSL, language runtime or additional installation.
Existing tmux sessions remain available through the separate tmux adapter.

## Persistence and isolation

The network agent starts a detached helper from an immutable copy of its own
executable. The helper owns the PTYs (ConPTY on Windows); the network agent, browser,
desktop and command-line clients are disposable viewers. Closing a panel or quitting
the desktop disconnects that viewer. Network-agent restarts, server deployments and
replacement of the installed agent binary leave the helper and its programs running.

Only explicit session termination, a program's own exit, OS shutdown or helper failure
ends a native session. This is process persistence, not checkpointing: programs cannot
be restored after the computer reboots or the helper crashes. Within one boot, a
missing UUID produces an error; reattachment never substitutes a new empty shell.
After a confirmed reboot a saved pane reopens a new shell under the same identity and
says so — see "After the host restarts".

Each agent configuration path selects a separate engine under its state directory.
A config file may name an engine root instead (`"sessionRoot"`, an absolute path); two
agents of the same OS user that name one root serve the same sessions. That is meant for
exactly one pair: a desktop app's embedded agent and its server link (see
[`DESKTOP.md`](DESKTOP.md) "Server link"), which names the embedded agent's root. Two
agents sharing a root must keep separate state directories (their `link.json`, update
lock and pid file); the link keeps its own beside its config. Never point two agents of
different users, or two unrelated host installs, at one root.
`pdmux-agent session root --config <file>` prints the root a config resolves to, so
another program never has to re-derive it.

A session's shell gets the same environment whichever agent started the engine: the
agent's own settings (`PDMUX_*`), the launching terminal's state (`TMUX`, `NO_COLOR`,
`FORCE_COLOR`, `TERM_PROGRAM`, coding-CLI markers) are removed, and `TERM=xterm-256color`,
`COLORTERM=truecolor` and `TERM_PROGRAM=PDMux` are set. PATH, the login shell and the
locale come from the engine's environment; a server link carries the desktop's values
in its service definition so an engine it starts matches one the app starts.
The shell starts with that environment and then runs its own startup files (a login shell
with `-l` on macOS and Linux; PowerShell loads its profile on Windows), so a value the
person sets there (`PATH`, `LANG`, `TERM`, `NO_COLOR` and the rest) still wins over what
the engine passed.
When the agent opens a session for the server, the shell also gets the host's credentials that are
variables ([`AGENT_GO.md`](AGENT_GO.md), "Credentials of the host"). They travel in the request that
starts or reopens the session, over the private socket, and the engine hands them to the shell and
keeps nothing of them: they are not in `restore.json`, and a session that already runs is never given
them. An engine older than agent 0.1.56 ignores them, so they are in none of its sessions. A program in
the session that prints one shows it: what a terminal draws is not masked, in the browser, in the
history or anywhere else.
The IPC endpoint requires a random local secret. Unix directories are owner-only,
sockets and metadata are private, and Windows uses a named-pipe ACL restricted to the
current user and SYSTEM. Agents that share a root must therefore run as the same OS user,
which the desktop's embedded agent and its server link do. No server token is passed to the helper. An empty engine
exits after one minute; an engine with running sessions remains alive without viewers.
Linux service units need `KillMode=process` and `OOMPolicy=continue`, as they already do for
agent-created tmux servers. The agent adds them to an older unit
([`OPERATIONS.md`](OPERATIONS.md) §2-3).

## After the host restarts

A reboot ends every program, so a saved layout would otherwise come back as a grid of
dead panes. The helper therefore keeps `restore.json` in its state directory (owner-only,
replaced atomically, not tied to the helper's secret) with the UUID, name, working
directory and size of each live session and the boot it was recorded in. The boot is
Linux `/proc/sys/kernel/random/boot_id` or macOS `kern.bootsessionuuid`; where neither
is available, restore is off. On Linux the working directory is refreshed from
`/proc/<pid>/cwd` every 30 seconds; elsewhere it stays the directory the shell started in.

- A session that exits by itself, or that a person terminates, is removed from the
  record. Only sessions that were alive when the machine went down can come back.
- A helper that stops settles the record before it says that it has ended, without waiting
  for its shells, and writes it no more: the sessions it ends stay in it, a terminated one
  and one whose shell had ended before do not.
- An attach for a UUID the helper does not have succeeds only when the record holds it
  from an **earlier** boot. The helper then starts a new shell with the same UUID and
  name in the recorded directory (or the home directory when it is gone), once, however
  many panes ask at the same time. In the same boot the attach fails as before.
- A saved tmux pane carries its tmux id and name. When the tmux server is gone, or the
  id now names a different session, the agent does not start tmux: it opens a native
  session of that name instead (attaching one that already exists). A live id with its
  own name attaches tmux as before; a pane opened by name only still uses `new -A`.
- Each session says when its shell was started (`createdAt` in the heartbeat, whole seconds). The
  reopened one has another time than the one before it, and that is how a prompt sent for the old
  session stays out of the new shell ([`CONTRACTS.md`](CONTRACTS.md), `sessionCreatedAt`). An engine
  from before this field says nothing, and nothing is compared.
- Either way the ready frame carries `restored: { reason: "reboot" }`, the pane shows a
  one-line notice that the session was reopened and that earlier programs were not
  restored, and the layout saves the pane as the native session from then on.

The previous programs, their output and their scrollback are not recovered. The notice
is what keeps a fresh shell under an old name from being mistaken for the old session.
A tmux session renamed outside PDMux is no longer followed by id: the same id after a
restart is a different session, so a saved pane only matches its id together with the
name it was saved with. Renames made through PDMux update the saved panes, in every
window: the API records each tmux rename it makes and lists the earlier names on the
live session (`previousNames`), and a pane follows the new name only when its id matches
and its saved name is one of them. The window then reconnects and reloads under the new
name. A record lasts while the host reports that id under the new name (or the old one,
until the heartbeat that shows the rename arrives). It is dropped when the session ends,
when it is renamed outside PDMux, or when the agent reconnects. Records are kept in the
API's memory and shared between replicas through the event bus. After an API restart a
window that still holds the old name reopens it as a native session, as before.

## Existing tmux sessions

Native and tmux sessions have independent namespaces. Both may be called `main`.
Targets identify their backend, and native targets additionally carry a UUID. The
picker distinguishes PDMux and tmux entries even when their names match. Saved legacy
layouts without a backend continue to use tmux; they are not converted automatically.

Creating, resizing, detaching or terminating a native session never invokes tmux or
changes its socket, options or processes. Attaching to an existing tmux entry uses the
existing adapter and preserves its program. tmux sessions attached through PDMux follow
the same size-owner rules as native sessions (below); only their windows are sized, and
each window's own `window-size` comes back after the last PDMux viewer leaves. Native
terminal creation does not require the tmux adapter to be installed or available.

## Several viewers, one application

There is one PTY and one application screen per session, and one size: that of the
session's size owner, a single viewer. Output wraps to the owner's pane. Every other
viewer receives its own viewport of that screen with the original font size and a
cursor-following policy. The terminal menu provides manual movement and a return to
cursor following. A smaller viewer does not receive tmux's unused-area filler. A single
application cannot have independently reflowed TUI layouts for every viewer at once.

A viewer becomes the size owner when:

- it types into the session: keys or a paste. Wheel, mouse and focus reports sent to
  the application are not typing, nor are the answers a viewer's terminal sends by
  itself when a program or tmux asks for its attributes, colours or cursor (every
  viewer answers, and tmux asks each client it attaches), nor input the agent puts
  into the session for automation;
- it asks to fit the session to its pane (a `resize` with `take`);
- it is the only viewer: at once when the session has had no owner for the grace
  (5 seconds) or never had one, otherwise when the grace runs out. After the agent
  connects to the server, a viewer alone in a session also waits out the grace, so
  panes coming back after a restart do not hand the session to whichever reattached
  first.

Only the owner's resizes size the session; another viewer's resize changes only what
that viewer draws. Attaching, reconnecting, focusing or becoming visible changes
neither the owner nor the size. When the owner leaves, the size stays and the session
has no owner until one of the rules above applies. After the last viewer leaves, the
size remains. The agent tells every viewer the session's size and whether it owns it
(the `size` frame) whenever either changes. A viewer is sent the terminal modes when it has
not got them or they changed, not with every redraw, so a program that asked for focus
reports hears nothing when the owner changes.

A passive viewer, one opened with `passive` on its target, never becomes the owner,
never changes the size and does not count when deciding whether a viewer is alone. The
pane the server opens to create a session or press keys for a tool is passive, so a
session it creates has no owner and the first person alone in it owns it. A passive viewer
that attaches joins only a session that is running: one that ended, with the host's restart
too, answers `SESSION_NOT_FOUND` and stays stored until somebody who may type there opens it.

In the browser, a pane shown at another screen's size says so in its head and offers
"Fit to this screen" (in the pane's menu when the head is too short for it); a phone's
terminal header holds the same button. A session in an
engine or agent that sends no `size` frame offers nothing. A phone's on-screen keyboard
does not resize the session either: while it is open the pane keeps the rows it had with
the keyboard closed and shows the part of the grid around the cursor.

## Wrapped lines and resizing

The helper records which rows are soft-wrap continuations: a row the output
wrapped onto because the row above filled up, as opposed to a row after an
explicit line break. A wide character that does not fit in the last column wraps
whole and leaves that column as filler, which is not part of the text. The
records follow rows through scrolling, erasing (with xterm's rules) and the
history.

When the screen changes size, the helper rewraps the main screen and its history
the way tmux and xterm do: rows that were one line before are joined and wrapped
at the new width, so narrowing a pane never cuts text off and widening it joins
the rows again. The newest rows stay on screen when the screen gets shorter; a
screen that was cleared keeps its prompt at the top. The cursor keeps its place
in its line, and a viewer reading the history keeps reading the same text. The
alternate screen is not rewrapped: a full-screen program redraws it after the
resize. A shell redrawing its prompt after a resize can still leave the
artifacts it leaves in any terminal that rewraps.

Where a view shows whole rows of the main screen (the same width as the screen,
not panned), a continued row is drawn so that the viewer's terminal records the
wrap as well (xterm.js `isWrapped`): the last glyph of the row above is printed
again with autowrap on, followed by the row's first glyph. Selecting, copying,
triple-clicking and link detection then treat the rows as one line. The history
sheet receives whole lines. Rows are drawn without trailing blanks, so copies do
not end in spaces.

Sessions keep the helper that started them, so these behaviours apply to
sessions opened after an agent that includes them is running.

The helper parses VT output, answers terminal queries once, and sends rendered rows
and cursor state. Raw application control sequences are not broadcast to every
viewer. Input modes such as bracketed paste, cursor keys and mouse tracking are
preserved; mouse coordinates include the viewer's viewport offset. Slow viewers have
bounded queues and receive a fresh snapshot. A congested browser transport reconnects
for a complete snapshot instead of dropping arbitrary screen changes.

Main-screen history is bounded by 5,000 lines and an estimated 8 MiB of cell storage.
Alternate-screen applications expose their current screen; their private transcript
remains the application's responsibility. The engine allows at most 16 programs and
64 simultaneous viewers. Input and snapshot queues have explicit limits. Image
protocols and arbitrary OSC side effects are not forwarded; text a program copies and
its notifications are reported separately (see "Text a program copies" and "Program
notifications").

## Scrolling, colors and selection

The browser's rendering buffer is separate from the application's buffer. A wheel
at a normal shell scrolls the engine's history, without sending arrow keys to the
shell. A fullscreen program that enables mouse tracking receives the wheel itself;
its private transcript is not part of the engine's history. Shift+wheel reaches
main-screen history. Touch gestures use the same wheel path.
History stays still while new output arrives. Typing or choosing cursor following
returns to live output.

Drag to select shell text. Hold Shift (or Option on macOS) to select the visible
screen of a mouse-capturing program, then use the usual copy shortcut. Selection
copies on release. Multiline paste preserves the application's bracketed-paste
mode. A program that selects the text itself copies it with OSC 52, described below.

Wheel input carries its origin separately from keyboard input. On return from a
fullscreen program, momentum is cancelled and mouse/focus reports are accepted
only while their corresponding input modes remain enabled. This prevents delayed
scroll or focus reports from appearing as escape characters at the shell prompt;
ordinary keyboard arrows and literal pasted text remain intact.

On a phone, the output/history sheet provides selectable plain text and a copy
button without requiring a desktop selection modifier. A fullscreen program's
private transcript still belongs to that program. Device emulation verifies
routing and layout; native selection handles, the clipboard permission prompt,
the software keyboard and paste menus require checks on the physical browser.

Desktop terminals advertise `TERM=xterm-256color`, `COLORTERM=truecolor` and
`TERM_PROGRAM=PDMux`. Color-disable flags inherited from the process that launched
the desktop are removed before starting its embedded agent. Choices set inside a
shell still apply to that shell's programs. Indexed colors and truecolor attributes
are retained in snapshots and history.

Native views enable xterm's Unicode 11 width provider so common emoji occupy the
same two columns as the engine, including when a program paints a different
background immediately after them. Legacy tmux views keep their existing width
provider.

Application window titles (OSC 0/1/2) are discarded before screen emulation;
the pane header uses session identity and personal display metadata instead.
Title filtering tracks UTF-8 characters across output chunks so a continuation
byte cannot terminate a title early and print its suffix in a coding client's
input row. Other output, including colors, hyperlinks and terminal queries,
continues to the emulator.

Hyperlinks (OSC 8) reach the viewer as one link over the cells' own text, opened once
per run of linked cells, so a long link wraps like any other text. A link whose URL or
parameters contain control characters is left out and its text stays plain: the program
chose them, and a control character could end the sequence early in the viewer.

A running helper retains its own executable and environment across updates. Before
opening a terminal the updated agent compares its version with each running helper:

- An older helper with no sessions is stopped through its atomic idle-only shutdown
  operation.
- An older helper that still runs programs keeps them (updates never kill programs to
  replace a helper) but takes no new sessions. The installed agent's helper starts
  beside it, in a slot under the state directory (`sessions/<id>/slots/<random>`), and
  every new session opens there.
- Equal or newer helpers are reused. Concurrent agent/CLI opens share a startup lock, so
  one helper starts.

The agent treats the helpers as one: lists are merged, a session is reached in the helper
that runs it, names stay unique across helpers, and history, rename and terminate go to
the right one. A session is gone (`SESSION_NOT_FOUND`) only when every helper said so; one
that may run it and gave no answer makes it `SESSION_CONNECTION_LOST`. Its names stay taken: the
agent reads them in that helper's restore record, where every session is written when it starts and
when it is renamed. A new session or a new name that stands there is `SESSION_EXISTS`, a pane that
opens by such a name is `SESSION_CONNECTION_LOST` instead of a second session, and so is every new
name while a record cannot be read.
An older helper stops by itself a minute after its last program exits, and
the next helper to start removes its slot. After a restart, the first helper to start
takes over the restore records of the helpers that stopped, so their sessions reopen too.

Engine parser and rendering changes therefore apply to sessions opened after the update.
A session that was already running stays in the helper it started in until it exits.
Going back to an older agent (for example when an automatic update rolls back) lists only
the sessions of the helper in the state directory itself; sessions in a slot keep running
and show up again with a newer agent.

## Text a program copies

A program that handles the mouse itself selects text itself too, and hands it to the
terminal with OSC 52: `ESC ] 52 ; c ; <base64> (BEL | ST)`. In a native
session, and in a plain shell pane (a shell opened without a session), that text reaches
the clipboard of the screen a person is using, under these rules:

- **One screen.** It goes to the viewer that last typed, pasted, or pressed, dragged or
  released a mouse button in the session, and only within 5 seconds of that. Other
  screens on the same session, including the ones of people it is shared with, are not
  sent the text. The wheel, a pointer that only passes over, focus reports, automated
  input, passive viewers and view-only shares do not count as use. The page asks the same
  of its own pane, within 10 seconds, and does not count what its terminal answers by itself
  to a host's query, so a host cannot write the clipboard of an idle screen.
- **Nothing is kept.** A copy while nobody is using the terminal is dropped, not handed to
  whoever opens it next. The text is in no log, notification or audit record.
- **Writing only.** A request to read the clipboard (`?`) is never answered.
- **Plain text, whole.** Up to 256 KiB of UTF-8; a larger copy is dropped rather than cut.
  Control characters other than tabs and line breaks are removed. An empty or malformed
  copy, and one for the primary selection only (`p`), leaves the clipboard as it was.
- **The iOS app too.** It asks the same of its own terminal, within 10 seconds, before it puts
  the text on the device's clipboard ([IOS.md](IOS.md)). An iOS app built before it read these
  copies ignores them, so one made while it is the screen in use reaches no clipboard.
- **A browser may refuse.** The text arrives outside the gesture that caused it, which Safari
  does not accept. The page then shows a notice with a Copy button.

In a native session the session helper does this, so a session that was already running when
the agent was updated keeps ignoring OSC 52 until it is opened anew. A plain shell has one
screen, its own pane, and the agent takes the sequence out of its output; the rest of that
output reaches the pane unchanged. In a tmux session tmux reads the
sequence itself, and pdmux does not pass the copy on: whatever `set-clipboard` says, the
browser's clipboard stays as it is. Select with Shift held and copy there, as before.

## Program notifications

A program in a terminal can ask for attention: a build that finished, a coding agent
waiting for an answer. The helper captures these whether or not anyone views the session,
and the agent reports them to the server in the heartbeat (`notices`, see
[`CONTRACTS.md`](CONTRACTS.md) §C3), so a person can be told on the desktop, in a browser
or on a phone.

What is captured, in native sessions:

- **OSC 9** `ESC ] 9 ; message (BEL | ST)`: a notification with a body. ConEmu uses the
  same number for numbered commands, and many tools send its progress report
  (`ESC ] 9 ; 4 ; 1 ; 50`), so a message that starts with one or two digits and a semicolon
  is not a notification.
- **OSC 777** `ESC ] 777 ; notify ; title ; body (BEL | ST)`. The body may contain
  semicolons. Other 777 commands (shell integration marks, for example) are ignored.
- **OSC 99**, the kitty desktop notification protocol: `p=title` (the default) and
  `p=body`, `e=1` for base64, and chunks joined by `i=<id>` (`d=0` continues, `d=1` or no
  `d` completes). Queries (`p=?`), `close`, `alive`, icons, buttons and actions are ignored;
  an icon or button chunk only ends the notification it belongs to. An unfinished
  notification holds at most 4 KiB of text, a session at most four of them, and each is
  forgotten 30 seconds after its first chunk. Nothing is answered back to the program.
- **The bell** (BEL that does not end an escape string): a notice with no text. A bell
  within three seconds of a person typing into the session is theirs (a shell rings it at
  a completion with no match) and is not a notice.

The text is the program's and untrusted. It becomes plain text: invalid UTF-8 is replaced,
line breaks and tabs become spaces, other control characters are removed, and the title is
cut to 120 and the body to 400 characters (code points, never inside one; Korean and emoji
survive). Each session raises at most one notice every two seconds and twenty a minute;
the rest are counted, and the agent logs the count at debug level. Notification text is
never logged.

The sequences never reach the screen. They are taken out of the output before the
emulator, as window titles are, which also keeps a notification with Korean text from
printing part of itself: the parser would otherwise end the string at a UTF-8 byte that
looks like ST.

The helper keeps notices in a small ring (sixteen per session) with an increasing sequence
number. A reader asks for what came after the sequence it last saw and keeps its own
cursor, so several readers (agents, the CLI) each see every notice. A reader that meets a
helper for the first time takes only notices raised after the reader started: an agent
that restarts does not report again what it reported before. A helper that predates
notifications answers the request with `INVALID_SESSION_ACTION`; the agent then reports no
notices for its sessions, with no error, and asks again a minute later. An older agent
never asks, and a newer helper behaves for it exactly as before.

The agent reads the helpers once a second and asks for an early heartbeat when there is
something new. A notice stays queued (at most 64) until a heartbeat that carried it was
written to the socket, so delivery is at least once and the server dedupes; a notice still
unsent after two minutes is dropped, because a late notification is worse than none.

**tmux sessions.** tmux consumes OSC notifications itself, so only the bell can be seen
there. The agent reads tmux's bell flag (`#{session_alerts}`) in the session list the
heartbeat already runs: no control-mode client, no attach, and no option changed on the
user's server. tmux sets the flag only for a window no attached client is looking at, and
keeps it until a client selects the window. So a window reports a bell when it starts
ringing, at most once until somebody looks at it, with the next regular heartbeat (not an
early one), and timed when the agent saw it. Flags already set when the agent starts are
not reported.

## Interactive CLI over SSH

Run these commands as the same OS user as the agent. The normal agent configuration
lookup selects the same engine as `run`; use `--config` to choose another instance.
Desktop-specific engine roots can be selected explicitly with `--root`.

```sh
pdmux-agent session new work
pdmux-agent session list --json
pdmux-agent session attach work
pdmux-agent session history work
pdmux-agent session terminate work
pdmux-agent session list --config /path/to/agent.json
```

In an attached terminal, `Ctrl+] d` detaches, `Ctrl+] [` / `Ctrl+] ]` page through history,
`Ctrl+]` followed by an arrow moves the viewport, and `Ctrl+] f` resumes cursor
following. Press `Ctrl+]` twice to send a literal prefix to the application.
Names or UUIDs select sessions for history and termination; interactive attachment
uses the listed name. Native CLI commands manage native sessions only. Existing tmux
sessions keep their usual `tmux attach` command as well as the PDMux picker entry.

## Personal pane names and tags

Choose **More pane actions → Name and tags** to add an optional display name and
up to six tags, each with a name and color. The device and original session name
remain visible. Clear the display name or remove tags to restore the original
header. Names support Unicode and spaces; display names are limited to 64
characters and tag names to 32.

This metadata belongs to the user's saved layout, on the local SQLite runtime or
the connected server. It follows the pane when moved and survives reloads. A
detached window carries a snapshot in its URL; edits there apply to that window.
Display edits never rename a native UUID or a legacy tmux session and never
restart the program or reconnect its terminal.

## Compatibility

The agent advertises `terminal.nativeSessions` and `terminal.screenProtocol` in
`hello`. A supporting server returns `terminalScreenProtocol: 1` in `welcome`.
These are additive protocol fields with legacy defaults. An older agent is offered
its existing tmux/shell paths. Native targets are refused explicitly when the agent
does not support them; they never fall back to a same-name tmux session. An existing
local engine with an incompatible IPC protocol is reported rather than killed.

An open pane comes back after its agent, the server or both restart, for every agent version that has native
sessions. To check that with real agents (Linux with a local Docker engine), build each version and name the
binaries; the page's relay, the server's sockets and the agents are real, and each agent runs in a disposable container:

```bash
reconnect=$(mktemp -d)
(cd agent && CGO_ENABLED=0 go build -trimpath -buildvcs=false -o "$reconnect/agent" ./cmd/pdmux-agent)
(cd apps/api && PDMUX_RECONNECT_AGENTS="$reconnect/agent" bun test integration/terminal-reconnect-runtime.spec.ts)
```

The engine's `tail` and `send` operations, which report a session's activity and let the agent
put automated input into it ([`AUTOMATION.md`](AUTOMATION.md)), are additive. A session in an
engine that predates them refuses automated input with `SESSION_ENGINE_UPDATE_REQUIRED` and is
read through `history` instead; sessions started after an agent update run in the new engine.

So is `end-untyped`, by which a workflow ends a session it opened only while nobody has typed in
it. An engine that predates it ends nothing for it (`SESSION_ENGINE_UPDATE_REQUIRED`), and the server then asks with the plain
`terminate`, which works on every engine and is also what a person's own End sends.

Size owners are additive: `take` on a resize, `passive` on a target and the `size` frame
are optional, and an older server or browser ignores them. An engine keeps running its
sessions after an agent update, so a session in an engine that predates size owners keeps
that engine's sizing until its last session ends. Its screen follows the viewer that last
typed into or resized it (an engine before agent 0.1.38 takes the largest viewer, and the
agent reports every other viewer no larger than that one). It sends no `size` frame, so a
viewer cannot tell whether it owns the session, and it ignores `passive`; the server's
tool pane still resizes to the screen's own size before it types, which keeps the size
there. An engine with size owners serving an older agent treats each of that agent's
resizes as taking the session, which is the sizing that agent expects.

Agents that share an engine root follow the same rules as one agent across an update. A
newer agent starts its own engine beside a busy older one, new sessions go to the newer
engine, and both agents list, attach to and type into the sessions of either engine. An
older engine keeps the shell environment rules of its version until its last session ends.


## Rename and manage sessions

The pane menu offers **Rename session** for the current persistent terminal. The
profile menu and pane menu also open **Manage sessions**, a searchable, paginated
list across all accessible hosts. The list includes sessions without an open pane,
identifies the engine and attached viewer count, and disables changes for offline
hosts. Select a row to rename it or end it. Ending requires confirmation showing
the host and session name; it stops the programs running in that session.

A real session name is shared by everyone viewing the host. It differs from the
personal **Display name and tags** saved in a user's layout. Each tag has a name,
background color and optional text color. **Auto text** restores a contrasting black
or white foreground that follows the background. Existing tags keep automatic contrast;
custom colors persist across reloads and detached windows. Renaming preserves
those personal fields, the PTY, its history and attached viewers. Names accept
1–32 ASCII letters, digits, underscores or hyphens. Duplicate names are rejected
within the selected engine; native and tmux sessions remain independent.

Native control addresses the session UUID. The additive `renameSessions` terminal
ability prevents requests to an older agent. An updated agent can rename sessions on an
older, protocol-compatible helper even when that helper lacks the rename operation.
It stores shared names by UUID in an owner-only, generation-scoped local catalog.
The updated CLI, host session list and new attachments resolve those names consistently;
renames survive network-agent restarts. Name collisions are serialized across clients,
and a freed name can create a distinct session without selecting the renamed program.
The helper keeps its original PTYs, history and viewers. Replacing the helper itself
still waits until its programs exit; renaming never forces that replacement. An
incompatible IPC protocol remains an explicit error.

Legacy tmux sessions report `tmuxId` (`$` followed by digits). Rename, termination,
attachment and reconnect use this ID within the running tmux server rather than a
mutable name. Old layouts learn IDs from the host's session list; ready frames also
pin the server and browser relays to an acknowledged ID. Renaming does not send keys
to the program or create a replacement session. Older agents without IDs require an
agent update before these management operations are available. tmux IDs, as documented
in the [tmux manual](https://man.openbsd.org/tmux), belong to the lifetime of that tmux server.

The authenticated HTTP endpoints are:

- `POST /terminal/:hostId/sessions/rename`: `{ backend: "native", sessionId, name }`
  or `{ backend: "tmux", tmuxId, name }`.
- `POST /terminal/:hostId/sessions/terminate`: the same engine and identity, without
  `name`. The optional `session` field preserves compatibility with existing clients.
- `POST /terminal/:hostId/sessions/picture?backend=native&sessionId=…` (or `?backend=tmux&tmuxId=…`):
  the body is a picture, which is stored on the host so that its path can be pasted into the session.
  Judged on the session, as typing into it is. See
  [FILE-TRANSFERS.md](FILE-TRANSFERS.md#pictures-put-into-a-session).

Renaming and terminating authorize the current host scope, use the ordinary desktop bridge
when the host belongs to another backend, record an audit event, and refresh the
shared host list through the heartbeat path. No database migration is required.
