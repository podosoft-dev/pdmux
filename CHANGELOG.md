# CHANGELOG

## 0.35.1

### Upgrade notes

- There is no database migration. The host agent is **0.1.69**. Hosts with automatic updates on take it
  by themselves, and their running sessions go on.
- A computer now keeps one server link (access while the app is closed), of the workspace its app is
  in. One made or removed in another workspace ends what is left in the first.

### Conversations

- Read a chat on a phone that lies on its side. The box took all of the room there: what you write and
  its buttons now share one row.
- Keep the newest message in view when a phone is turned.
- After `@`, list a session whose own name has what you typed before sessions that only match by host.

### Desktop app

- When the app leaves a workspace, take that workspace's hosts out of the list at once, and remove this
  computer's server link to it, also when the next workspace does not take this computer.
- Connect once, not twice, when you choose a workspace while the app is connecting by itself.
- Compare a synchronization conflict in words, showing only what differs.

### Host agent

- `pdmux-agent doctor` on a Mac says when the agent needs permission for the local network, and where to
  turn it on. Without it, programs in a session get "No route to host" on macOS 15 and later.

## 0.35.0

### Upgrade notes

- There is no database migration, and the host agent stays at **0.1.68**.
- Notes, tags and the older messages of a chat need only the server. New windows, web links and the
  layout fixes of the desktop app need the new app as well. How a layout is merged after a lost
  answer is decided on the server, so update the server too.

### Conversations

- Show what a session received on the left, and what it sent and what you wrote on the right, each
  with who wrote to whom.
- Give notes room to read: paragraphs, and lists that hang after their marker.
- Open a file that a note names in the file viewer, at its line. Only files that exist on the
  writer's host are links.
- Open a chat with its last 20 items and read older ones while scrolling up. The words you read stay
  in place. A new note no longer reads every open page again.
- Type `@` in the box to leave a note for chosen sessions, or for every session of a host. The
  receivers are shown before it is sent, and what became of each after. A note whose answer was lost
  is left only once when it is sent again.
- Keep what is written but not sent by person in every window.

### API

- `GET /notes/session` and the chat's messages take `limit`, and `GET /notes/session` takes `since`
  and `rev` and answers which older notes changed. `POST /notes` takes an optional `requestId`.
  Calls without them answer as before.

### Desktop app

- "Open in a new window" opens a terminal or a repository in a window of its own. It did nothing.
- Open a web link that a program marked in a terminal in the browser.
- Keep panes that were added after a first sign-in that was cut off, panes of a computer that is
  shared in no workspace, and panes of a shared computer that was taken out of it.
- Keep synchronizing after a computer was taken out of a workspace.
- Add no pane twice when the answer to a saved layout was lost.
- Say so when a workspace change did not happen, and stop waiting for it after 15 seconds.
- Connect again, instead of signing out, when the server carries out a workspace change late.
- Show the workspace by its name, and the last synchronization in your language and time zone, in
  Settings > Server connection.

### Hosts and sessions

- Keep a pane that waits for its agent when late output of its old terminal arrives.
- Name a computer that is in no workspace, instead of showing its pane as one of a deleted host.

## 0.34.1

### Upgrade notes

- The host agent moves to **0.1.68**. Hosts update by themselves unless that is switched off. There
  is no database migration.
- A `workflow:approve` key whose owner was an administrator when it was made, and is not one any
  more, works again, for that person's own workflows only. Delete such keys if that is not wanted.
- Where several people signed in to one desktop app, its layouts go to the signed-in person if they
  are surely theirs. Otherwise they are sent to no server and appear while signed out.

### Desktop app

- Keep the panes of other workspaces when you switch workspaces or load a page in another one. They
  say that their host is in another workspace.
- Keep the server's layouts when somebody signs in on a new computer. Its start layout used to
  replace them. Panes arranged there before signing in stay in the layouts shown while signed out.
- Keep the layouts of two people who sign in on one computer apart.
- List an organization's hosts also for a member who may not manage them. Their own computer is not
  added to that organization, and Settings > Server connection says so.
- Recognise a server again at a new address, and keep synchronizing there. Keep synchronizing too
  when two computers of one person open the same workspaces.
- Keep a layout change that was made just before switching workspaces.
- Remove a layout that was deleted in the web edition also in workspaces that were not opened yet.
- Show only this computer's hosts and sessions while signed out of the server.
- Open the window again after the app's local server restarted, also while the remote server is
  away. When it keeps stopping, say so and offer to try again.

### Hosts and sessions

- Open a new terminal when a pane comes to stand for another host or session, for example after a
  sign-in, a change of accounts or a change of the layout on another device. The old terminal used
  to stay under the new title, and typing went to it until the page was loaded again.
- Keep late output of a closed terminal out of the one opened after it in the same pane.
- Keep the panes of a person's other organizations in the web edition too.
- Keep the whole name of a host that is not connected.

### Conversations

- Keep a message that is written but not sent to the person who wrote it, when somebody else signs in
  on the same computer.

### Notes between sessions

- Submit the sentence that wakes a session also in a narrow pane with a named session, and when the
  session starts working by itself at the same moment. It used to stay in the input box.
- Show in `pdmux-agent note sent` when a session could not be woken, and why.

### Workflows

- Let people who were given the `workflow:approve` scope turn on and approve their own workflows
  with their own API key, without being a server administrator. A key cannot approve a run it
  started itself. It can approve runs of a schedule that it turned on.

## 0.34.0

### Upgrade notes

- The host agent stays at **0.1.67**. There is no database migration.
- Notifications to a webhook, Slack, Discord or ntfy address go straight to the address that was
  checked, no longer through `HTTP_PROXY`. A server that can only send through a proxy cannot
  deliver them.
- A VM provider inside the server's network now has to be an organization's or a server
  administrator's. One that somebody else added for themselves stops answering, and its card says
  why. Have an administrator add it to an organization. Before you update, delete the machines
  pdmux created through such a provider: afterwards that needs its owner to be an administrator.
- VM providers that people add for themselves and that are at a public address are reached directly
  too, not through `HTTPS_PROXY`.

### Conversations

- Send a chat message at once also right after the agent restarted, to a Codex or OpenCode in a
  native session. The first message used to wait about half a minute.

### Desktop app

- Show the icons that a server administrator set, while signed in to that server.
- Show the right icons again once the server is back, without loading the page again.
- Open pages without a long wait when the server does not answer. The app asks for all its hosts at
  once, not for one after another.

### Hosts and sessions

- Keep the pane number and the time of a session's row clear of its menu button.
- Line up the second line of a host's row on a phone.

### Security

- Send a notification only to the address that was checked, also when the name answers another one
  a moment later.
- Refuse a VM provider at an address inside the server's network when its owner is not a server
  administrator, on each request and not only when it is saved.

## 0.33.0

### Upgrade notes

- The host agent becomes **0.1.67**. Connected hosts update their agent by themselves after
  the server is updated. Open tmux and native sessions stay.
- A Mac whose agent was installed before 0.1.65 stays slow until it is restarted. Its host
  page now says so. Restarting the Mac ends the programs in its terminals.
- Better Auth moves to 1.7.32.
- One database migration adds a table for icons. Take a backup first.
- Ubuntu, macOS, Windows, Claude Code and others have no official picture in pdmux, because their
  owners do not allow it to be handed on. A server administrator can add pictures under
  Admin > Settings > Icons.

### Conversations

- Begin on a chat message at once in an idle Codex that was started from chat. It used to look
  for new messages every ten seconds. When such a Codex ends, so do the commands it still ran.
- Say why a chat message did not go and what to do, and mark in a thread where the messages of
  another conversation begin.
- Try a message that found the host busy again after a second, not up to 30 seconds later.
- Tell an idle Codex in tmux about new notes sooner after a click or a reconnect.
- Without agent hooks, recognize a question of OpenCode and the shell mode of Codex, so that
  nothing is typed into them.

### Hosts

- Show the official pictures of Rocky Linux, Linux Mint and tmux, and OpenCode's own on dark
  screens. Systems without a picture have letters on a colour of their own, no longer grey only.
- Set your own picture for a system, shell or program as a server administrator, with another one
  for dark screens if needed. Everybody on that server sees it. The desktop app does not show the
  pictures of a remote server yet.
- Scroll the hosts page to its last host. A list longer than the screen was cut off at the bottom.
- Say on the host page and in `pdmux-agent doctor` when macOS slows down a host's terminals,
  and what ends that.
- Install the agent on Linux so that it can replace its own file later. Where it cannot, an
  update is refused before the download, and the host page and `doctor` say whose the file must
  be.
- Keep offering an update to the other hosts when it failed on two hosts for reasons of their
  own.
- Reach the right agent with notes, claims, leases and hooks on a machine that runs several.
- Keep the session list responsive when a session engine does not answer.
- Hold a command to its time limit also while the server cannot be reached.

### Terminals

- Recognize a session by its id also when the letters of the id are written in capitals.

### Workflows

- Pick the step you press on a run's graph, also when the run moves on during the press.

### MCP and API keys

- Manage a host's agent tokens and MCP keys, VM providers and the Cloudflare connection, read a
  tracker's stages and the moves of an issue, withdraw a waiting chat message and put a picture
  on a session's host through MCP.
- List, set and reset the icons of the server through MCP.
- Answer 403 with the reason, not 500, when an API key uses the profile picture routes.

## 0.32.0

### Upgrade notes

- The host agent becomes **0.1.65**. Connected hosts update their agent by themselves after
  the server is updated. Open tmux and native sessions stay.
- Four database migrations add tables and columns. Take a backup first.
- The agent adds a small extension to Claude Code together with its hooks, and removes it with
  them. A host whose agent hooks are off does not get it.
- A Windows host whose agent was started by hand does not update by itself. Remove its old
  task and run the command the dashboard shows for Windows once.
- Changing the address of an HTTP connection, a VM provider, a notification target or the mail
  server asks for its secret again.
- API keys no longer change sign-in, sign-up or authentication settings, nor add people to an
  organization directly. A script that sends every setting back is refused: send only what
  changes.
- Only a server administrator who signed in creates or redirects an internal HTTP connection.
  Existing ones keep working.
- Notifications to a private address need its host in `NOTIFY_PRIVATE_HOSTS`, the operator
  webhook included, and redirects are not followed. Check the webhook address before upgrading.
- The addresses of the terms and the privacy policy must start with `https://`, `http://` or a
  single `/`. A stored one that does not is treated as empty.
- An agent started with `--config` or `PDMUX_CONFIG` reads only that file and refuses to start
  when it is missing.

### Conversations

- Read and answer a session's notes and AI messages in one panel beside its terminal, which
  stays in use. On a phone it is a sheet.
- See on a pane what is new for you, with the sender and first line of a new message.
- List the chats of all sessions, those that wait for an answer first, with search and filters.
- Send a chat message while the AI works, asks a question or has unsent text in its input. pdmux
  keeps it and delivers it once. A message that waits can be taken back, and one that could not
  be delivered within an hour says so.
- Deliver notes and chat messages through what Claude Code, Codex and OpenCode offer for it, in
  native and tmux sessions, instead of typing on the screen. Where a session has no such way,
  as with a Codex on a shared background server, pdmux types once the session is idle.
- Keep telling a session about new notes while nobody is there: less often, but without
  stopping after three times.
- Keep text that was not sent when a session ends or is missing for a moment.
- Let a Codex on a shared background server, or one that is a terminal's first process, read
  its notes.

### Hosts

- Install the agent on Windows with one command. It starts with Windows or at sign-in,
  restarts by itself, takes updates from the dashboard and goes back when one fails.
- Report the CPU, memory, disk, uptime and listening ports of a Windows host, find git and the
  AI CLIs installed there, and accept Windows paths for repositories.
- Say when an AI CLI is installed but the login shell does not find it.
- Update again after two updates in a row were taken back. Such a host refused every later one.
- Keep the agent's connection responsive while terminals are busy.

### Terminals

- Stop dashboards from disconnecting and reconnecting over and over.
- Show an icon for each host and for the program that is active in a session.
- Drop a session from the list as soon as it was ended.

### Workflows

- Start from two new examples: from an issue to a pull request, and from a test environment to
  production.
- Warn of command outcomes that no line leads on from.
- End the time limit of a judge whose CLI ended at once.

### MCP and API keys

- Manage sessions, services, repositories, files, fleet settings, AI programs and the server
  through MCP. What deletes or publishes shows its plan until it is confirmed.
- Give one API key extra permissions for a limited time, such as host credentials, AI sign-in,
  conversations, teams or invitations. An administrator gives them and can take them back.
- Set up a connection through MCP without its secret in the transcript: a person enters the
  value on a page that the tool asks for.

### Security

- Bind stored secrets to the address they were entered for.
- Close ways for an administrator's API key to change how people sign in.
- Hide stored header values in the answers of a connection.
- Judge private addresses for notifications by the same rule as for workflows.

## 0.31.0

### Upgrade notes

- The host agent becomes **0.1.58**. Connected hosts update their agent by themselves after
  the server is updated. Open tmux and native sessions stay.
- Five database migrations add tables and columns. Take a backup first.
- VM providers start unconfirmed: an administrator confirms a provider once before the
  machines it creates are given credentials.
- A workflow that names an AI from the settings does not run on an older server. Workflows
  that name their program run as before.

### Hosts

- Give credentials to the hosts of a tag or to one host: as a variable, a file, or the
  sign-in of a CLI. Values are kept encrypted and are never shown again. The page says how
  each host stands, and a credential can be replaced or withdrawn.
- Set one version of Claude Code, Codex or opencode for tags or hosts. The host installs it
  below the agent's own folder and leaves a CLI that a person installed alone.
- Set the tags of a host when creating its VM.

### Workflows

- Keep AIs in the settings: a program with its model, its effort and how many runs may use
  it at once, and ordered lists of them. A step names one by itself, by a label of the issue
  or by an earlier answer. One that is off, used up, full or failing is passed over.
- Find issues across several repositories, each with its own settings.
- Let a pick open a session when none is free, and let a schedule start as many runs as
  there are free places.
- Set how many runs one owner may have at the same time.
- Keep an unsaved workflow draft when the web app is updated.

### Conversations

- Connect a Claude Code, Codex or OpenCode session to a chat, by consent and from that moment
  on: read and answer it in the browser, reply to its questions and allow or refuse what it
  wants to run. Only people who may use the terminal see it. An organization sets how long
  the text is kept.

### Terminals

- Open a session's notes from its pane, with history and filters.
- Empty a pane when its session ends.
- Show both tags again in the header of a narrow phone.

### Security

- Refuse to expose a service under a name that pdmux or another exposure already uses.

## 0.30.0

### Upgrade notes

- The host agent stays at **0.1.55**. There are no new database migrations.
  Let active workflows finish before restarting the server.
- Existing picks still reserve the program account by default. Keep this setting for
  workflows that require exclusive access to an account.
- Continuing after a handover now carries the original return policy when the issue
  is unchanged. Review workflows that already reset issues in their own clean-up.

### Session selection

- Set `holdAccount: false` on `session.pick` to rank hosts by remaining usage and
  check for an installed program without reserving its account. Hosts signed in
  to the same account can work together. Session leases and `maxPerHost` still apply.

### Issue workflows

- Return an issue after Jira accepts a transition but rejects the assignment.
  The return checks the stage and assignee again and preserves intervening edits.
- Continue a handed-over run without an extra tracker write. If the issue changed,
  the new run reports that it could not reclaim it and continues without a claim.
- Resume at or before the claiming step without taking the issue twice. A confirmed
  move by the earlier run's clean-up is recognized when retaking the issue.
- Read the issue with `issue.get` during clean-up. Use `end.giveBackReason` to
  distinguish a missing claim, a release, a failed take and a skipped reclaim.
- Use an earlier step's stage as the destination of `issue.move`, for example
  `{{ nodes.before.output.stage }}`. The stage must be declared. Connect the
  `elsewhere` branch to handle a changed stage or assignee. Direct `issue.update`
  calls keep their existing behavior. See [issue workflows](docs/WORKFLOWS.md#taking-handing-over-and-returning-work).

## 0.29.0

### Upgrade notes

- The host agent stays at **0.1.55**. There are no new database migrations. Let active
  workflows finish before restarting the server.
- Since 0.28.0 a workflow asking for a shell can also pick an unattended shell after
  more than ten idle minutes. To keep one explicitly enabled session per host, pause
  the triggers, set `offered: "chosen"` and `maxPerHost: 1` on the affected picks,
  publish the workflow, then resume. Queued and paused runs retain their original
  definitions. See the [upgrade guide](docs/OPERATIONS.md).

### Workflows

- Choose explicitly enabled sessions in the editor or in a workflow definition.
  `session.look` follows the settings of the `session.pick` it references.
- Limit the number of sessions a workflow can hold on each host across concurrent
  runs. Other workflows, named input and wake on notes keep their existing behavior.
  Omitting both options preserves the previous selection behavior.

### Maintenance

- Update the schedule parser for both local and Redis queues. Retire legacy repeat
  jobs without removing the active maintenance schedules.

## 0.28.0

### Upgrade notes

- Hosts with automatic updates enabled install **agent 0.1.55** when they reconnect. The
  server updates one host first and then up to three at a time. Keep the service manager
  running so a failed update can roll back.
- **Review automated input and wake on notes before upgrading.** Where nobody has made
  a choice, sessions now follow the organization defaults, which start on. Existing
  choices carry over when recorded. The application automation switch remains off by
  default. A fleet pause or a host that disallows dispatch still blocks automated input.
  Notes that were waiting before the upgrade do not wake a session.
- Back up the database and let running work finish before applying the eight migrations.
  They preserve session creation times, automation choices, workflow usage and start
  notices, issue history, webhook identifiers and note destinations.
- Allow **11 MiB** requests through the web server and any upstream proxy for terminal
  pictures up to 10 MiB. Existing overrides of `BODY_SIZE_LIMIT` can limit image paste.
- When upgrading a SQLite installation, check the path if startup reports two database
  files. Verify which file holds your accounts before continuing.

### Workflows and issues

- Reuse a named block of steps within the same workflow. A run keeps the expansion it
  started with. Trace block calls, outputs and branch decisions in the editor and MCP.
- Choose hosts using an ordered preference, a script or a judge. Compare remaining
  account usage and reset times. Inspect which candidates were available and why
  a choice was refused.
- Resume a previous conversation, wait for a command, or run it as a detached host
  job. A run tracks attempts, cleanup and pending results through a pause or restart.
- Work with GitHub and Jira stages, claim an issue, inspect its last comment and
  remember values across runs. Return unfinished issues or reopen them while keeping
  ownership. Signed Jira webhooks are deduplicated.
- Hold new runs during an upgrade, review workflow costs and start notifications, and
  page through older conversation entries.

### Terminals, mobile and desktop

- Paste text or pictures from the phone key row, use the iOS system paste control and
  send images to the session host. The desktop app cleans up clipboard text. The iOS
  client supports copying from a terminal with OSC 52.
- Keep notes and automatic input tied to the original session when tmux reuses a number.
  Protect unfinished drafts, process long prompts and handle clicks in wide terminals.
- Keep touch controls large enough on phones, wrap long names and empty table messages,
  and keep pagination in view. Resize panes and reopen the sidebar without repeated
  layout notifications.
- Serialize competing SQLite writes and migrations. Keep completed job results and
  account changes when other desktop saves are in progress.

## 0.27.0

### Upgrade notes

- **Hosts update their agent to 0.1.54 by themselves** when they reconnect to the updated server,
  unless an organization turned automatic agent updates off. `agent.run`, output while a command
  runs, copying by programs and `note who` need it.
- **The text of notes is now kept for 30 days.** A note between sessions used to be gone within 24
  hours. It stays readable for people, in the session's panel and under **Exchanged notes**. An
  administrator sets 0 to 90 days in the settings; 0 removes notes as before.
- **The words of a Claude conversation can reach the browser for the first time.** When a person
  presses **Show conversation** on a step, the newest part of that conversation's file is read from
  the host and shown as it is: nothing in it is masked. It is not stored on the server, and only
  people who may read that host's files can open it.
- **The newest part of a running command's output is sent to the server while it runs**, about once a
  second. Before, output was sent when the command ended.
- **A host with a running detached job refuses an agent update and a reinstall** that would end the
  job, as it does for open sessions.
- **People are notified when a note waits in an idle session.** The notice `note.waiting` appears in
  the app for the people of the host's organization, and goes out through the notification rules that
  match it: a rule for every event sends it too. Switch it off in the rule or on your device if you do
  not want it.
- Four migrations run. They add columns and indexes to `session_notes`, a lifetime to the claims and
  the switch that lets a note wake a session, and let `automation_slots` hold the kind `job`. Going
  back down the last of these deletes the rows of that kind.

### Added

- **`agent.run` runs Claude Code without a screen**, for up to four hours. It takes a prompt, a
  folder, a model, a permission mode and a time limit. It goes on while the agent or the server
  restarts, and a cancel, the time limit or a removed host ends it with everything it started. The
  step keeps the answer, the turns, the estimated cost and the conversation. A workflow never has two
  of them at work on one host: the next one waits.
- **The run page shows a command's output while it runs**, and **Show conversation** for
  `agent.run`, `agent.start` and a command that reports where its conversation is.
- **`host.exec` with `report: true` reads `pdmux-report:` lines** from the command's output, for a
  cost and the place of a conversation. Costs of commands and of AI judgements are added up
  separately.
- **`host.exec` with `retryLost: true` is sent again when its answer was lost** because the host's
  agent restarted or went silent. Without it such a step still waits for a person.
- **Exchanged notes** lists what the sessions of an organization left each other, and a session's
  panel shows received and sent notes as one thread.
- **`pdmux-agent note who` lists the sessions a note can go to**, and `note send --to
  <name>@<host>` finds one by its name. When two have the name nothing is sent and both are listed.
- **`pdmux-agent note reply`, `note sent` and `note wait`.** A reply goes to the session that left the
  note. `note sent` says what became of the notes a session left: read, waiting, or gone. `note wait`
  ends when a note comes, so a session can wait for an answer in the background. `note send` now says
  whether the receiver works, is idle, or its host is away.
- **A note that waits a minute in an idle session notifies you once.** A click opens the session's
  notes, and the notice goes away when the note is read.
- **You can ask an idle session to read its notes**, under the newest note in its panel (`POST
  /notes/nudge`). pdmux types one fixed sentence there, never the text of a note, and never over what
  somebody is typing. The panel says what came of it.
- **A session can be allowed to wake when a note arrives**: "Wake it when a note arrives" in its pane's
  menu. It is off for every session until a person turns it on. It wakes at most 3 times until somebody
  types there, 10 minutes apart.
- **A claim lasts while its session works**, up to 7 days after it was last set. It used to end at the
  time it was set for, also in the middle of the work.
- The audit page names what people and sessions do with notes.
- **The approvals inbox also lists the sessions that wait for an answer**, each opening its terminal.
- **`issue.find` can leave issues out**: `withoutLabels` passes over issues with a label, and
  `fromMembers` takes only issues a member of the organization opened. (GitHub; Jira has the first.)
- **Text a program copies with OSC 52 reaches the clipboard**, as Claude Code does for a drag in its
  fullscreen view. It goes only to the screen where a person typed or clicked in that terminal during
  the last seconds, never to a view-only pane, and a program can never read the clipboard. Text over
  256 KiB is dropped. It does not work in tmux sessions, and the iOS app does not copy yet. (#85)

### Changed

- **A step's detail opens below the line you press** on the run page. The card above shows only what
  goes on now.
- **A command keeps its last ten attempts**, with when each started and ended, its exit code and the
  end of its output. The step shows its first start and its whole time.
- **AI costs are called estimates at API prices**, and say whether an API key was used where the CLI
  told. They are not a bill.
- PodoKit 1.16.0: a long notification keeps its title and links whole, shortens only the message
  to each channel's limit, and says it was cut. Notification rules match in time bounded by the
  pattern and the event name. Only a person signed in themselves can link or unlink Telegram or
  take a notification's action: an API key and an administrator acting as the person are refused.
  The API keeps running when the database restarts, and a failed migration prints one short line
  with its reason. A select that shows a name somebody typed ends it in an ellipsis in the control
  and shows it whole in the open list, which now wraps at spaces and breaks inside a word only when
  the word alone is wider than the list. The table pager fits a 320px phone.

### Fixed

- **A new agent build that starts but never connects goes back to the previous one by itself**,
  about half a minute after its trial of five minutes. The previous binary has to connect first, so a
  server that is down is not held against the new build. This works for updates to 0.1.54 or later.
- **A command that leaves something running in the background keeps its own exit code.** A command
  that ended with 0 was shown as failed.
- **A retry waits its whole delay.** A delay over a minute was cut to about a minute. (#89)
- On Windows, a shell that was still starting when its terminal was closed is now ended. It ran on
  with no session left to reach it. (#108)
- `pdmux-agent note` and `claim` say in one line which value is wrong and what it takes, instead of
  the output of a schema check. (#109) So does `lease can` for a name that cannot be a grant, with the
  same exit code as before. (#113)
- **Claude Code is told of a new note after it read the last one.** Until now only the first note of a
  session was announced, and a subagent could use that up.
- A host's last native session takes its notes and claims with it, and a session engine that does not
  answer no longer ends those of its sessions. A note command about a session opened a moment ago is
  asked again instead of refused.
- **A paused run, or a paused organization, no longer types into sessions**: no prompt, no answer an AI
  gives to a CLI's question, no exit command, and no session is taken. A start or a text that still
  waited for a busy or disconnected host is held too, and goes out once after the pause. The pause is not
  taken from a step's time limit, except for a wait whose CLI keeps working, and the steps that stood still
  go on at once when automation is turned on again. So does the clean-up of a run cancelled meanwhile.
- On the desktop app, two steps that start at the same moment both get their place, and a refused one no
  longer undoes what another one saved. A transaction left open no longer stops the app.
- **A command is answered only by the host it was sent to.**
- Someone a run is shared with sees how many runs are ahead of it and no longer reads their names, and the
  terminal opened from a shared run no longer offers what only the owner can do there.
- **Automated input is typed only into the CLI's own, empty input box** in Claude Code and Codex. It is
  refused, and nothing is sent, while a person has one of the CLI's menus or its list of agents open, or
  has half-typed text there, also with the cursor moved back to its start. An answer of a workflow is no
  longer pressed into `/model`, `/theme`, `/effort` or `/rewind`.
- An interrupted turn and a closed question are recognized in a Claude Code session that has a name.
- **An AI program with a flag that skips approvals outside its bypass arguments is not saved.** One
  saved earlier needs the permission for that mode wherever it starts. For a command pdmux does not know,
  only a flag with such a value counts, so a wrapper's own `-s` or `-c` is fine.
- A Write or Edit too long for the terminal is refused with a request for smaller pieces that says how
  many lines fit, instead of waiting for a person, and a decision's record shows where it was cut.
- **Claude Code 2.1.353's screens are read**: its new question whether to trust a folder, plans an AI
  judges, and questions in a narrow pane, which read as idle.
- A start can accept the trust question for a folder whose path is longer than the terminal is wide. One
  with any `.claude` folder above it, the home folder's own aside, now waits for a person, as does one
  whose neighbour's name would look the same. The folder is looked at again right before it is trusted.
- The check whether a run pushed its work no longer counts commits and stashes shown to come from
  another worktree. Files left uncommitted in a worktree made during the run now count, and dates
  written into a commit no longer hide a worktree the run made.
- A program in a session no longer hears that it lost the focus when the terminal size changes hands,
  and a view-only pane no longer brings back a native session that has ended.
- **An update no longer ends the sessions and jobs of an agent whose systemd service has a name of its
  own** and lacks `KillMode=process`. The update is refused, and the host page says what to set.
- An agent updated by hand is not sent the same version again, and its systemd unit no longer names
  the version that installed it.
- Typing in a new workflow's form is no longer interrupted when the connections have loaded.
- A step's branch and the answers people and judges give read in words on the run page, in a trace and in
  default branches, and the alert template says that it waits for an approval first.
- On a touch screen the whole button of the usage hint can be pressed.
- On a phone, a pane's menu no longer lists "Scroll back through this session" twice.
- On a phone, a toast no longer covers the terminal's key row (#92) and stays above the keyboard.
- A pane that may only be viewed no longer offers to open a new session or to fit the size, and stops
  saying "Reconnecting" once its session has ended.
- On SQLite, a sign-up no longer fails with a general error when something else writes to the
  database at the same moment. (#100)
- DOMPurify is 3.5.1, which closes two advisories about an option pdmux does not use. (#102)

## 0.26.0

### Upgrade notes

- **Hosts update their agent to 0.1.52 by themselves** when they reconnect to the updated server,
  unless an organization turned automatic agent updates off. Everything below that happens on a host
  needs it.
- **A coding CLI started in the default permission mode now asks first.** The editor calls that
  mode **Ask first**, and the agent starts the CLI with that CLI's flag for the mode that asks
  before it edits a file or runs a command: Claude Code `--permission-mode default`, Codex a
  read-only sandbox with `--ask-for-approval on-request`, Gemini CLI `--approval-mode default`.
  What the account's settings already allow still runs without a question: the commands on Claude
  Code's allow list (`permissions.allow`, managed settings included), and the commands that only
  read files, which Codex runs inside its read-only sandbox. Before, such a start typed the bare
  command, so a CLI set to run without asking (Claude Code in auto mode, for one) did.
  Existing workflows change with no edit: their `agent.start` steps in the default mode ask from
  the first start after the host's agent updates. The same holds where an organization defines its
  own path for a built-in CLI: such a definition has no field for the mode that asks, and the agent
  starts it with the built-in's flag for Ask first rather than bare. opencode has no such flag and
  still starts on its own permission rules.
  To keep a step from asking, open it and choose a mode that never asks under **Permissions**:
  **Ask before nothing (bypass)**, offered for every built-in CLI, or, for Claude Code, **The CLI
  decides for itself (auto)**.
  To leave it to the CLI, choose **Follow CLI settings**: the agent starts the CLI with no
  permission flag, so the CLI's and the account's own settings decide whether it asks, as the
  default mode did before. A host whose agent is older than this release starts it the same way.
- **A CLI too old for the Ask first flags fails the start.** Gemini CLI has to know
  `--approval-mode default`, and Codex `--sandbox` and `--ask-for-approval`; an older one refuses
  the flag and exits, and the step's start fails instead of running the CLI on its own settings.
  Update the CLI on that host, or open the step and choose **Follow CLI settings** under
  **Permissions** to start it with no permission flag.

### Changed

- **`agent.stop` tells two more ways a stop went wrong.** A prompt the CLI put back in its input
  box when the stop key reached it is reported as the run's own prompt (`STOP_PROMPT_RETURNED`):
  with any agent when nobody typed in the session since the run's last request, and with agents
  0.1.52 or later also by the box's text. With agents 0.1.52 or later, a permission question the
  stop key closed is reported as `STOP_QUESTION_REFUSED`, which names the tool the question asked
  about when the CLI's hook did. Such a question is seen even when Claude Code reports only an
  `Interrupt` hook, with no question hook before it.
- **The host page's hook card gives a command that runs as pasted.** It quotes the agent's path for
  POSIX shells, spaces and quotes included, as under Application Support on macOS, and names the
  account to run it as, without sudo. A path that no quoting reads the same in every common shell
  (one with a backslash or `!`), or no usable path, is replaced by a line that finds the running
  agent among the pasting account's own processes. A Windows host is offered no command and nothing
  that would install hooks, and the card says why: the hooks call the agent through a POSIX shell.
- **A CLI whose hooks run but reach no session shows No signal instead of Installed.** pdmux then
  reads that CLI's turns from the screen, which can be late, and asks nobody to act. The mark needs
  a hook run from a process with no terminal of its own within the last day and no hook reaching a
  session for ten minutes, and it clears by itself once a hook reaches a session again. Codex is the
  case seen: it runs the hooks of every session from one shared background process. Such a process
  no longer changes the state of the terminal that started it.
- **A queued run says why it waits**: its owner already has as many runs going as one person may
  have at once, the workflow has as many open as its `maxRuns` allows, or workflows are switched
  off. The run page, the run list and the status board say it in a sentence with the limit and the
  number of open runs, and the run's new `queueReason` field, described in the MCP run reads,
  carries the same. A run waiting in a lock group's line keeps only that wait. A team member who
  reads the run through a share is told the reason without the owner's limit and open count.
- As root, the agent no longer reads a service file that has another name or another owner, or that
  it reaches through a link another account made.
- As root, the install script and the agent's `install` and `doctor` commands also refuse to write
  through a link at or beside a destination: each file is written under a new name, given its mode
  and owner, and renamed into place. They refuse to read a config file through a symbolic or hard
  link, a file its folder's owner does not own, or a folder on the way that is a link another
  account made. An upgrade refuses to run, copy from or write through anything in a folder another
  account can change: the new build is downloaded, checked and run from a folder only root can use,
  and the upgrade stops before it changes anything when there is no such folder. Folders the install
  script creates are `0755` whatever the umask. A system install that copies the agent to
  `/opt/pdmux/bin` says that the copy on root's `PATH` is left as it is and is not updated with the
  service's.

### Fixed

- **A start whose host could not be read just before it was sent now fails at once as
  `HOST_READ_FAILED`.** Nothing was sent, the session is freed, and trying the step again starts the
  CLI as a first start would. Before, the request was left waiting while it held the session.
- **A command step, a judge, or a judge answering a CLI's question keeps its result over a server
  restart.** The agent keeps the results of commands that ended while it had no connection, at most
  32 and none older than an hour, and sends them oldest first after it reconnects. A result goes to
  the step that sent the command, and a second copy of it changes nothing. They are kept in memory,
  so an agent that restarts in between loses them. A judge whose question never got a result says
  which question it was and that its cost is not known. Before, the result was lost when the server
  restarted while the command ran.
- **A pane that watches a tmux session shows it as missing when the session has ended.** Before, a
  session that ended just before the open reached the agent was made again under the same name, new
  and empty, and a pane saved on a tmux session that was gone came back as a new native session.
  Such an open now only attaches and creates nothing. Other opens still attach or create.
- **The API and the worker no longer fail at startup on a first deploy that starts them together
  with `migrate:all`.** Their schema check could create the migrations table at the same moment as
  the migrator and fail on a duplicate row. It now only reads that table, and only the migrator
  creates it; while the table is missing, every migration counts as pending.

## 0.25.0

### Upgrade notes

- **Team sharing is off after the update**, and nothing changes until an administrator turns it on.
  To use it, turn on **Team sharing** on the Application tab of the settings; teams themselves come
  with the Teams setting. Turning it off again hides every share and keeps them: they come back when
  it is turned on.
- **Run the migrations with `migrate:all`**, as the README says. One of this version's migrations
  reads a column that the sign-in schema step adds to the sessions table, and
  `bun run --cwd apps/api migrate:all` applies that step first. `migration:run` alone stops at that
  migration with a message that names `migrate:all`.
- A team member can only see a terminal shared at view level on a host whose agent is 0.1.49 or
  newer. On an older agent the pane is refused, and nothing is opened.

### New

- **People can share their own hosts, terminal sessions and workflows with a team they are in.**
  A team's page has a Sharing tab beside its members: what is shared with the team, and the person's
  own personal hosts and workflows with a level in each row. The account menu has a Teams item.
  - A host is shared whole, or one terminal session of it on its own (a native session; a tmux
    session is shared with its host). A host or a session is shared at **view** (the default) or
    **operate**; a workflow at **view** or **run**.
  - **View is read-only.** Members see the host, its services and repositories, and watch its
    terminals: a view pane sends nothing typed, pasted or pressed, does not change the size of the
    owner's screen and starts no shell. Paths on the owner's machine, git errors, and the path of a
    session's AI conversation and its command arguments are left out.
  - **Operate** also lets members type into the terminals, read and change files, collect and power
    the host on. Sharing at operate asks for a confirmation every time, because it hands over the
    shell of that host's account. The host's set-up, its tokens and keys, a forced power-off,
    editing and deleting stay with the owner.
  - **Run** lets members read a workflow, its versions and its runs, start it and cancel the runs
    they started. The run stays the owner's: it is filed with the owner and acts with the owner's
    authority. Editing the workflow or a run stays with the owner, and the member who started a run
    never answers its approvals; the owner or a named approver does.
  - The host and workflow lists show one's own, the organization's and what teams share, marked with
    the team and the level, and can be filtered by where an entry comes from. A shared host cannot be
    used in one's own workflows.
  - **Revoking**: the owner changes the level or stops a share, and a team manager may stop any share
    of the team. A share also ends when its owner leaves the team or the organization, or moves the
    host to another scope. Open lists and terminal panes follow within five seconds: a pane turns
    read-only when the level goes down, and says that access ended when the share does.
  - **Audit**: the audit log records `share.create`, `share.level`, `share.revoke` and `share.end`,
    and what a member does through a share, terminals included, names the team, the level and the
    owner's scope. The rows carry no terminal content.
  - API keys, MCP tokens, the desktop app and the phone app do not reach shared resources; with an
    API key, or with the switch off, the share routes answer 404. Routes: `GET /shares?teamId=`,
    `GET /shares/mine`, `GET /shares/resources`, `POST /shares`, `PATCH /shares/:shareId`,
    `DELETE /shares/:shareId`.

### Fixed

- **A person taken out of an organization keeps no open terminal on its hosts.** Their terminals end
  within five seconds, also when the notice of the change is lost on the way. A login that still
  names the organization they left now reaches only their own hosts: requests, the live updates of
  the lists and new terminals for that organization's hosts are refused. Changing somebody's role,
  or somebody else leaving, ends nobody's terminal.

## 0.24.0

### Upgrade notes

- **Hosts update their agent to 0.1.51 by themselves** when they reconnect to the updated server,
  unless an organization turned automatic agent updates off. Everything below that happens on a host
  needs it.
  - **A host may keep its old agent to save its sessions.** Where the agent's service lacks
    `KillMode=process`, as older install scripts wrote it, an update used to end every session of
    the host. The new version adds the setting before it is put in place, also under an older agent.
    Where it may not and sessions are open, the update is given up, the old agent and the sessions
    go on, and the host page shows one command to run there before you update that host again. Such
    a host does not hold the update back from the others.
- **The agent installs the Claude Code and opencode hooks by itself**, on new hosts and, when it is
  updated, on existing ones. For Claude Code it adds one folder of its own,
  `~/.claude/skills/pdmux-agent`; your `settings.json` is not changed. Codex and Claude's status
  line stay a command you run (`pdmux-agent hooks install`). Details: `docs/AUTOMATION.md` §2.2.
  - **More leaves such a host.** One that had no hooks now sends pdmux when a turn ended and why,
    what the CLI asks (a question can hold anything you work on), the model and effort, how many
    background tasks are left, and the conversation's id and the path of its transcript. The text of
    your prompts is not sent.
  - **To keep a host without them**, run this as the agent's account before you update:
    `mkdir -p ~/.config/pdmux && echo '{"mode":"off"}' > ~/.config/pdmux/hooks.json`. Later,
    `pdmux-agent hooks uninstall` takes them out for good. `install.sh --no-hooks` installs a host
    without them, and the organization setting **Install hooks automatically** (on by default, for
    fleet administrators) turns them off on every host and takes out what the agents put in. An
    agent with them off leaves the hooks another agent of the same account put in.
  - **A host where somebody once ran `hooks uninstall` gets them once more**: earlier agents kept no
    record of it. Run it again, or write the line above first, and it stays that way. Hooks you
    delete or change from now on are not put back or overwritten.
  - Claude Code sessions that are already open need a restart, or `/reload-plugins` in them. The
    first session you open afterwards says once what was added and how to undo it.
  - A project where you ran `hooks install --project` runs Claude Code's hooks twice from then on.
    Take the project's out with `pdmux-agent hooks uninstall --provider claude --project <dir>`.
- **The agent adds two settings to its own systemd service, with sudo where it needs it.** On its
  first start after the update it writes one file, `pdmux-agent.service.d/50-pdmux-agent.conf`, when
  the service lacks `KillMode=process` (terminals live through a restart of the agent) or
  `OOMPolicy=continue` (a program that runs out of memory in a terminal no longer takes the agent,
  and every terminal of the host, down). Nothing is restarted.
  - It uses sudo where the service is a system service and the agent's account is not root, but is
    in the group `sudo`, `wheel` or `admin` and may use sudo without a password. The command is
    fixed in the program, the server cannot ask for it, and the host's sudo log shows it: one line
    at the first start of a version and one in each update, at most. Where sudo says no, the host
    page and `pdmux-agent doctor` show one command to run.
  - **To keep the agent away from the service**, put `"serviceRepair": false` in the host's
    `agent.json` before you update. A value of your own in the service or a drop-in is never
    changed.
- **Running `install.sh` again on a host may stop with the new exit code 8.** It no longer ends the
  open sessions of a host whose service lacks `KillMode=process`: it adds the setting first. Where
  it may not and sessions are open, it installs nothing, uses no code and says what to do. A script
  of yours that installs over such hosts can say `--end-sessions` to go on and end them, as before.
- **If you installed a host again and had turned something off there, look at its `agent.json`.**
  Until now installing again dropped `"dispatch": false`, `"tempFiles": false` and every other
  setting, which turned automated input and the viewer's temporary files back on. It now keeps all
  of them besides the server and the token. A file that is not valid JSON stops the install before
  the code is used.
- **A script that administers with a write API key needs an admin key now.** Over the REST API a key
  acts with its own tier, as over MCP, and never with more than its person may do. A write key is
  refused (403 `API_KEY_FORBIDDEN`, reason `admin-tier`): deleting, moving, ordering or switching
  off a host; its services, exposures, Git folders and MCP keys; revoking its tokens; updating every
  agent at once; the fleet's settings, AI programs, HTTP connections, Cloudflare, VM providers and
  machines; releasing somebody's claim by force; starting a CLI that asks before nothing, or saving
  a workflow that does; and other people's workflows, runs and approvals. Making and editing a host,
  its install code and token, updating its agent and everything a member may do work as before. A
  server administrator makes an admin key on the account page. Somebody who is not one manages their
  own hosts signed in, or over MCP with an account token of the admin tier (`docs/MCP.md` §1).
- **Some things need a person signed in, whatever the key's tier**: linking or unlinking a Telegram
  account, pressing a notification's button, and choosing who is in an organization's teams. Buttons
  pressed in Telegram work as before.
- **If terminals stay on "reconnecting" after the update, look at `CORS_ORIGIN`.** A browser opens
  terminals for pdmux's own pages only: the address the request went to and every address in
  `CORS_ORIGIN`. A request from another page is refused and the log names its address once; add it
  there if it is yours (`docs/OPERATIONS.md` §1). The check needs `CORS_ORIGIN` to be set. API keys,
  the desktop app and the iPhone app connect as before.
- **Commands that pdmux runs on a host get none of the agent's own `PDMUX_*` settings**, such as
  `PDMUX_CONFIG` and `PDMUX_STATE_DIR` (a workflow's `host.exec` and `agent.judge`, and MCP's
  `run_command`). A script that read one has to be given the value another way, such as an argument.
  Every other variable, `PATH` included, is as before.
- **Saved workflows that may now fail, wait longer or not start:**
  - A command in a repeat group that reads a step of the group which has not run yet, as in the
    first pass, fails `TEMPLATE_MISSING` and nothing is sent. The value used to be filled in as
    nothing, so `work/{{ nodes.check.output.stdout }}` went out as `work/`. It holds for a command's
    arguments and folder, the other paths and addresses a step fills in, a value an outcome sets,
    and a prompt line that starts with `!`. The message says which setting and value. Send the first
    pass another way with a condition on `{{ repeat.<group>.pass }}` (`docs/WORKFLOWS.md` §5.5).
    Other prompts, messages and conditions read such a value as empty, as before.
  - An optional text input with an empty default (`"default": ""`), or one with a default that is
    given `""`, reads as empty text; it had no value, or the default, before. Where it would leave a
    command's folder (`cwd`), a path or an address empty or cut one or an argument short, the step
    fails with nothing sent. A schedule, a webhook or an event workflow with a required input whose
    default is empty can no longer be saved.
  - `hostScope.tags` holds for a host that a `host.exec` or `agent.judge` step names itself, as
    `hostScope.hostIds` did: on a host without any of the tags the step fails with
    `HOST_OUT_OF_SCOPE` and sends nothing. Add a tag of the host to the scope, or the tag to the
    host.
  - A wait or task step no longer takes a coding CLI for finished while its subagents still work, so
    it waits until the last one has ended. `waitBackground: none` ends it at the first idle, as
    before, and `all` waits for commands too. It needs Claude Code 2.1.145 or newer with pdmux's
    hooks; steps for other CLIs end as before. The run page says how many tasks a step waits for.
  - A run that waits (`queued`) does not start while its workflow is turned off. It starts when the
    workflow is turned on again, or can be cancelled; its page says so. A run started by hand while
    the workflow is off starts as before.
  - `concurrency.maxRuns` holds in every case. A paused run keeps its place, so with `maxRuns: 1` a
    new run waits for it and a schedule tick is skipped. Trying a step of a failed run again, or
    skipping it, is refused while no place is free (409 `RUN_LIMIT_REACHED`, naming the open runs).
    Resuming is always allowed.
- **The cost of AI decisions may look higher.** A run now counts every attempt, an answer that came
  too late to be used, and what the AI's answers to a CLI's questions cost.
- 10 database migrations run when the server starts. They add columns, indexes and one table. Three
  change rows: a workflow that is on gets its last change as the time it was turned on, somebody
  listed twice in one organization keeps one row with the highest role, and a login whose open
  organization its person is not a member of leaves it.
- **Going back to 0.23.0**: leave the database as it is and go back with the images only. First
  cancel every open run that "Run only this node" started: 0.23.0 takes one for a whole run and goes
  on to the next steps. Workflows that use settings of this version (lock groups, `votes`,
  `agent.stop`, `pauseOn`) neither start nor save there, and their open runs stand still until you
  cancel them or update again.

### New

- **Workflows can keep out of each other's way** with a lock group: `concurrency.group` names it,
  and `mode` says how a workflow's runs use it, `exclusive` alone or `shared` beside other shared
  runs. A run holds the group until it and its clean-up have ended. The others wait in the order
  they came. A run that stood in line longer than `waitMinutes` (a day) is cancelled, and somebody
  is told once when it waits longer than `noticeMinutes` (four hours). The run's page names the runs
  ahead, and its owner or a fleet administrator, signed in, can start it without waiting. Routes:
  `GET /workflows/groups`, `POST /workflows/runs/:runId/start-now`.
- **A workflow can pause itself.** `pauseOn` lists ends of a run (`failed`, `cancelled`,
  `handed-over`, `succeeded`); after one of them the workflow turns itself off, and no run starts
  until a person turns it on again. The lists and the workflow's page say why and link the run, also
  while they are open, the run's notice says it too, and the audit log has `workflow.pause`. The API
  and the MCP tools answer `paused` and `heldRuns`.
- **A person can let a run go on after somebody typed into its session.** The run's page names the
  session, what the typing was and when; the workflow's owner or a fleet administrator, signed in,
  lets the run type there again, and a wait or a task under way does not take `intervened` for that
  typing. The terminal pane of such a session points to the run's page. Route:
  `POST /workflows/runs/:runId/leases/:leaseId/acknowledge`. A run's detail has `stopped`.
- **One AI decision (`agent.judge`) can be run by itself.** *Run only this node* in its settings
  asks the AI with the prompt as it is in the editor, saved or not, with the values of the steps
  before it taken from a past run or typed in, and shows the choice, the reason and the cost there.
  No other step runs. Only a person signed in who may start the workflow can, one at a time and ten
  a minute. Route: `POST /workflows/:workflowId/node-runs`.
- **An AI decision can ask more than once.** `votes` (up to 5) asks one after another and takes the
  most frequent answer; a choice with `unanimous` is taken only when every answer is that one;
  `undecided` names the choice for when nothing is decided. It stops when the rest cannot change the
  outcome. The step shows every answer with its reason, and three answers cost three times as much.
  When the host is offline or busy for a moment, only the missing answers are asked for again. A
  decision without `votes` is asked once, as before.
- **A workflow can end the coding CLI in a session.** The new step `agent.stop` types the program's
  own exit command and succeeds only when the host reports the session back at its shell; one
  already there succeeds with nothing typed. It never answers a question, before or after the exit
  command, and leaves a person's text in the input box alone; a CLI at work is waited for, or its
  turn is stopped first with `interrupt`. A question that opens before that stop key keeps the key
  back, except in the last tenth of a second or so, when the key refuses it. Claude Code, Codex,
  opencode and Gemini CLI have an exit command built in; another program's definition takes one
  (`exitText`, in AI program settings).
- **Gemini CLI can be used in a workflow** like the other coding CLIs: the agent starts it with a
  model and a permission mode, reads off its screen whether it waits for a prompt, works or asks
  something, and sends it prompts. A question it asks, its first start's screens among them, is left
  for a person.
- **A session check can ask what a tool was given**, not only that it ran: a `ran` or `didNot` rule
  of a tool other than `Bash` takes up to four `input` conditions (a field of the tool's input and a
  pattern), such as a code review run at medium or above after the last file change. For it the
  host's agent keeps the short fields of every tool's input (500 characters each) in the session's
  record, readable only by its account and for a day, as it keeps command lines; what a tool writes
  into a file and fields named as credentials are never kept, and only the verdict leaves the host.
  A call whose value was not kept whole, or that was recorded before the update, takes `no-record`
  instead of passing.
- **A workflow can save an issue to a host it names** (`issue.get` with `save` and `hostId`),
  without picking a session first, and `saved.path` gives the folder's absolute path for a command's
  working folder. So an AI can judge an issue from its files before a session is taken.
  `save.keep: untilSucceeded` removes the files once the run succeeds: only what the step wrote, and
  the folder when it is empty. They stay after a run that failed, was cancelled or was handed over,
  after one that another run was continued from, and where another run saved to the same folder
  since. A run whose files were removed is continued from the save, not from a step after it.
- **A dry run can save its issue files**, so that a step that asks an AI to read them reads what it
  would read in a run. It is a second switch in the run dialog (`dryRunFiles: true` beside
  `dryRun: true` in the API and in MCP's `workflow_run_start`), off unless asked for. The folder is
  `pdmux-issues/dry-run-<run id>/` in the host account's home, never the one the workflow names, and
  goes when the run ends, or once the host is back. Such a run is continued, or a step of it tried
  again, only from the step that saves.
- **A step can say which run it belongs to**: `{{ run.id }}`, `{{ run.workflowId }}` and
  `{{ run.dryRun }}` work in every field that takes a template. The commands a run starts
  (`host.exec` and `agent.judge`) also get `PDMUX_RUN_ID`, `PDMUX_WORKFLOW_ID` and `PDMUX_NODE_ID`
  in their environment, so a lock file or a log line can name its run.
- **The issue queue takes more exactly what you mean** (`issue.find`). A definition without these
  settings works as before.
  - `skip.countStatuses` says which endings are a try (such as `["failed", "cancelled"]`), so runs
    that ended well no longer use up `maxAttempts`. With `skip.resetOnChange` an issue at its limit
    comes back, its tries counted from the start again, once somebody changed it after the last run
    about it.
  - `skip.createdBefore: "enabled"` takes only the issues made after the workflow was last switched
    on, so switching one on over a project with many open issues does not start them all. A workflow
    that is on at the update goes by its last change; switch it off and on to set the exact time.
    One that paused itself still finds the issues made while it was stopped.
  - `peek: true` only looks: the issue it finds does not become the run's, so the workflow whose
    work it is can still take it. With `recentMinutes` it asks whether anything became something to
    do lately (made, opened again, given the label, or a changed status on Jira), for a flow that
    starts when nothing is new.
- `issue.update` can leave an issue with no assignee: `assignee: "@none"` (on GitHub every assignee
  is taken off). The answer is read back, and a tracker that does not do it fails the step with
  `ISSUE_ASSIGNEE_REFUSED`.
- `status=open` in `GET /workflows/runs` and the MCP tool `workflow_runs_list` answer every run that
  has not ended or whose clean-up still runs, with `total`, how many there are.
- A trace can work out conditions that match a pattern: `evaluatePatterns: true` on
  `POST /workflows/:workflowId/trace` and `workflow_trace`, and a switch in the trace panel. At most
  20 patterns and 3 seconds, under a budget of its own that runs do not share; off by default, and
  refused for a read-only key.
- The agent reports what Claude Code left running when its turn ended: how many subagents and how
  many other background tasks such as commands (`background` on a session's activity). Without
  pdmux's hooks or with a Claude Code before 2.1.145 nothing is reported, and nothing is assumed.
- The file preview, in the files panel and in the viewer a terminal link opens, has a "Copy all"
  button beside the download button. It copies the whole file as its text, without line numbers,
  also for a rendered Markdown file and for one the preview cut: that one is fetched from the host.
  A file that cannot be read whole copies nothing and says so, and a file over 20 MB is not copied;
  the sentence says its size and to download it. Where a browser refuses a copy that took a while,
  one more tap copies it. It works on a plain-http address too. A picture, a PDF, sound, video and a
  binary file have no button.
- The host page says what hooks are, then for each coding CLI one sentence about its state and at
  most one command to copy, with the full path of the agent's file; a CLI that is too old is named
  with the version needed and its own update command. The chip in the host lists links there and
  shows only where a person has something to do. MCP `host_detail` adds `by`, `reason`, `seenAt` and
  `needsPerson` for each program.
- `pdmux-agent uninstall` takes an agent off a host: its hooks, its config and its service files. It
  prints the commands that stop the service. `pdmux-agent doctor` has a line about the service, and
  marks with `WARN` what works and still needs a person; a warning does not change its exit code.
- Organizations can have teams, on the page `/teams`, while the Teams setting is on (PodoKit
  1.15.0). The audit log records changes to organizations, invitations, members and teams. The API
  keys table has an Organization column; a key made outside an organization works on your own hosts
  only, and the table says so.

### Changed

- An open terminal ends when its person may no longer use it. Taking somebody out of an
  organization, or deleting the organization, ends their terminals on its hosts within seconds;
  signing out, being banned, or revoking the API key a terminal was opened with ends it within half
  a minute. Their terminals elsewhere stay open, the sessions on the host go on, and nothing ends
  while the database is away. The pane says that access ended and stops reconnecting.
- Only an owner, admin or manager of an organization can add a person to it. When a person is
  removed from an organization or leaves it, or the organization is deleted, every one of their
  logins leaves it at once and shows their own hosts. After accepting an invitation a person who is
  not an administrator is taken to a page they can open.
- Approvals are for people. Every personal API key is refused a save or a run edit that would take
  out, change or route around an approval, over the REST API and MCP (`APPROVAL_NEEDS_PERSON`, with
  an audit row). An approval inside a repeat group guards the steps after the group as well, and
  skipping a group that holds one needs a key with the `workflow:approve` scope. Such a key answers
  approvals, turns workflows on and continues runs; a person signed in edits as before.
- Continuing a run, trying a step of it again and skipping one ask the same question first: did a
  person type into one of its sessions since the run took it, during the run or after it ended. On
  the run's page the dialog names the session and when the person typed, and asks again when they
  typed meanwhile. An API key and MCP are refused (409 `LEASE_INTERVENED`) and nothing is sent.
  Typing a person already let the run go on after does not count, and neither does what pdmux sent
  itself. A run's detail has `typedSinceEnd` for every run that has ended; the three routes take
  `typed`, which is read from a person signed in only.
- A read-tier key reads the code of a failed `agent.judge` and not its sentence, how many files an
  `issue.get` had written when it stopped partway and not their names, and a host's hook state but
  not the path of the agent's file (`hookState.bin`; MCP's `fixCommand` is `null`). `needsPerson`
  still says that there is something to do. For everybody else the sentence of such an `issue.get`
  has the names and the count (`3 of 4 files`).
- A notification, a hand-over, an approval or an issue comment that reads a step which did not run
  goes out with `—` in that place, instead of failing: the notification that tells you about a
  failure used to fail because of it, and the run ended with nobody told. A missing input still
  fails it. Such a run can be continued from that notification.
- A trace takes a run's inputs as the run does. `inputs`, even `{}`, is the whole of what the run
  would start with: a step that reads a missing one fails in the trace as it would in the run, and
  inputs a start refuses are refused with the same `400 WORKFLOW_INVALID`. **This changes calls that
  give some of the inputs, or one the workflow does not declare.** A workflow started by a schedule,
  a webhook or an event is followed with that start's inputs when none are given, and a note says
  so. The trace panel marks the value that fails a step.
- The editor has a switch for an empty default under an optional text input, the run dialog sends a
  cleared field that has a default as empty text, and the run page shows what a run was started
  with, empty text and no value each in words. A tick or an event the inputs refuse leaves one
  warning in the server log. A run that failed on an empty input can be continued.
- An `agent.judge` step that fails says why: its exit code, the CLI's own words for how it ended,
  the model server's error number, its turns and whether it had answered, on the run page and in
  `output.failure`. An answer that came with an error is shown as not used, and no template,
  condition, notification or audit row can read it. A retry keeps the ten newest attempts before it
  (`output.previousAttempts`). A judge's `reason` is kept to 600 characters.
- When the program that judges a CLI's question fails, the record's `reason` is pdmux's own sentence
  with the exit code, and the program's words are in `detail`, which a read-tier key does not get.
- On Jira the issue queue reads the keys and times of the matching issues and decides itself which
  to pass over, as on GitHub. The run page says which were passed over and why, the limit of 100
  issues kept out of the query is gone, and an issue deleted in Jira cannot make the query fail. A
  `jql` that holds `{{` is refused when the workflow is saved: it never was a template.
- A workflow refused for `BYPASS_NOT_ALLOWED` says at once that only an administrator can save
  `allowBypass`, and `FLEET_ADMIN_REQUIRED` says which setting it is about (`details.setting`). The
  import dialog lists up to eight problems of a document, step by step. In a workflow's settings
  someone who is not an administrator can no longer turn bypass on, or a webhook's start approval
  off, only to have the save refused; turning bypass off still works for them.
- When the AI allows a write outside the session's working folder, the run no longer waits for a
  person: the write is still not made, pdmux refuses it in its own words (write inside the folder;
  the step's result file is the one exception, named with its path) and the turn goes on. At most
  twice per step, then it is a person's.
- An idle session whose subagents still work is no longer picked by `session.pick` or listed by
  `session_find_free`, and "work finished" is sent once, when the last of them has ended.
- A notification longer than 4,000 characters ends with a sentence saying that it was cut and, when
  it has the run's link, that the rest is behind it. The channels still cut by their own limits. A
  notify step keeps the message it sent in its output, shown folded on the run's page (up to 16,384
  characters); a read-tier key does not see it and it is in no audit entry or log line.
- `pdmux-agent hooks install` and `uninstall` leave every other byte of your settings file as it
  was, keep a copy of it from before the command (`settings.json.pdmux-backup`) and start over when
  another program changed the file meanwhile. They do not change a read-only file, or a file outside
  the CLI's folder that a link points to: they say why and fail. If your `settings.json` is such a
  link, make the change in the linked file yourself.
- On a touch screen the input line under a terminal is gone: tap the terminal and type. Korean can
  be typed straight into it on an iPhone, also in a split: the shell gets finished characters
  instead of separate letters. The character still being written is underlined at the cursor and
  goes out with the next key, a paste, or on leaving the terminal; when the connection is lost it
  goes out first once the terminal is back. Japanese, Chinese and ten-key Korean keyboards were not
  measured (`docs/IME_INPUT.md`). `@pdmux/ui` no longer exports `TerminalComposer`.
- The key row under a terminal on a touch screen shows what a coding CLI's questions need on its
  first page: esc, Shift+Tab, the four arrows and Enter, without opening the phone's keyboard. The
  other two pages hold tab and the Ctrl chords, and home, end, page up and down and `/`, `|`, `~`. A
  wide pane shows as many whole pages side by side as leave every key 44px wide. Arrows, delete and
  the page keys repeat while held. The two scroll buttons and the Backspace key are gone from the
  row (dragging a finger scrolls as before). The row is drawn only while one terminal is on screen,
  not in a split.

### Fixed

- A workflow that sends prompts to one session more than ten minutes apart no longer fails with
  `LEASE_INTERVENED` while nobody typed. The host's agent reported the earlier prompt as a person's
  once the next one went out; the server now recognises the prompts it sent itself, whatever version
  the agent is. The time of a person's last prompt is no longer replaced by one of pdmux's.
- A prompt that the agent refuses with `NOT_READY` because the CLI began to work again by itself,
  right after the run waited for its turn to end, no longer fails the step: nothing was typed, so
  the step waits for the CLI to be idle again within its own time limit and sends the prompt once
  more. A session the run did not wait for, an open question, a draft and a person's typing fail as
  before.
- A turn that had ended is no longer reported as interrupted when a subagent it left behind ran a
  command longer than 90 seconds, or when somebody answered a question that subagent asked. A wait
  step could fail with `AGENT_TURN_INTERRUPTED` there.
- A step no longer goes by what the host said before the session's last prompt. An `agent.wait`
  after an `agent.task` did not count the task's prompt as the run's last request, so a person's
  typing since then did not take its `intervened` branch; and a step that failed after its prompt
  had gone out, or that a person passed over, was forgotten by the wait after it, which could end at
  once.
- A host no longer gets one command more than it has places for, when an answer came after its step
  had given the command up.
- Changing or inserting a step in a running workflow no longer fails for a step inside a repeat
  group, on the run page, the API and MCP. A changed step stays in its group, a step put before or
  after a step inside a group joins that group, and a step put around the group itself stays
  outside. `group` in an edit is refused with a sentence saying the group cannot be changed.
- A trace ends at a hand-over inside a repeat group, and a step that reads the output of one the
  trace itself failed fails too, as both do in a run: the steps after them were shown as sent.
- The session check counts the run's own commits (`own`) from the reflog of its own worktree only,
  so an issue queue does not close an issue for a commit made elsewhere while the run worked; a
  commit made only in a worktree the run created goes to a person.
- An open native terminal comes back by itself after its host's agent, or the server, restarts. It
  could stay on "reconnecting" with `NATIVE_SESSIONS_UNSUPPORTED`, its session still running, until
  the page was loaded again.
- The API and the worker keep running when PostgreSQL stops or restarts, or cuts a connection
  nothing was using. The API ended before, and everybody's terminals waited for its restart; now
  they go on, and requests that need the database answer 503 until it is back. The log has one line
  for each lost connection, and log lines about a failed database connection hold its code and a
  short sentence; the migration step still prints the driver's error, with the address
  (`docs/OPERATIONS.md` §4-1).
- The web server ends within moments of being told to stop, whichever pages are open. Once it had
  rendered a page of the dashboard it went on until it was killed, so a deployment waited for its
  whole stop limit and the pages answered 502 that long. The pages that were open go on by
  themselves when the next server answers.
- A long name no longer runs under the arrow of a select. Every select that shows a name someone
  typed (hosts, repositories, connections, VM providers, workflow steps and sessions) ends it in an
  ellipsis, carries the whole name as a tooltip and wraps it in the open list. Two shared ones
  follow with PodoKit: a notification rule's target and the filters above a table.
- While workflows are off, the workflow list's link to the settings is pressed in 44px on a touch
  screen; it was 20px tall.
- An automatic agent update that could not be downloaded is tried again, after about 2, 10, 30 and
  60 minutes, and no longer counts as a failure of that version. While a deploy's web server was
  still starting, two hosts that asked too early kept the new version from every host. A file that
  does not match its checksum and a version that does not start count as before.
- When installing an agent over one that is there is refused or fails after that agent was stopped,
  the script puts the old one back and starts it, or names the command that does. With
  `--no-service` a service that ran before the script goes on with the new agent; where nothing ran,
  the script says that the agent is not running yet and how to start it. The script no longer ends
  with exit code 7 although the host is connected.
- `pdmux-agent doctor` checks the connection beside the running agent, so running it no longer cuts
  that agent's terminals off.
- Looking at which coding CLIs a host has no longer changes opencode's settings. `opencode models`
  adds a line to a settings file, writes a `.gitignore` and has npm fetch a package; the agent now
  asks it with copies of the settings files in its own folder, which it deletes afterwards. Where
  `OPENCODE_CONFIG` or `OPENCODE_CONFIG_DIR` is set for the agent, the models are not listed, and a
  start takes any model name.
- `pdmux-agent hooks status` and the host page count hooks that call another pdmux-agent of the
  host, as long as that file is there.
- `POST /desktop/sync` with an empty body, or one that is not a sync batch, answers 400 with a
  sentence saying what is wrong with it, not a server error.
- The audit page shows two actions in words instead of codes: a person typing into a session a run
  held, and starting a run without waiting for its lock group.
- Several writes into a new local storage folder at once no longer fail. Better Auth moves to 1.7.30
  in web, desktop and the Electron plugin together.

## 0.23.0

- A question the AI gives to a person stays open until the step's own limit or
  `questions.personMinutes` (30 in the templates without a person). The person is told once, as of
  an approval, and their minutes run once from then, also when the AI's answer was refused twice on
  the same dialog; Home and the run page show the question until it is answered. The record says it
  waits for a person (`by: held`) and becomes theirs when they answer; the run page says "Waiting
  for a person" while the step runs and "Went to a person" after it ended unanswered, with pdmux's
  reason in the reader's language and the AI's own reason as it wrote it. An unanswered question
  fails `QUESTION_UNANSWERED` saying so (#51).
- No gallery template ends a run as succeeded without its result. The issue queues without a
  person close an issue only when every file the run changed is committed in commits the run made
  itself (the session check reports them as `own`), and their comment quotes the commits and says
  whether they were pushed. Work put aside in a stash, a file the check could not decide, commits
  only pulled or checked out, an older agent's answer and every other end, a question the AI gives
  to a person included, hand the run over with one comment that says where it stopped and what
  pdmux could not confirm; the written labels move back and the issue is not taken again. When the
  issue template's push names no pull request (the CLI wrote BLOCKED, no address, or stopped), the
  issue gets a comment and a person takes over; a pass whose question waited out or was interrupted
  does not go on to the push, and a turn that ends in any other way than expected goes to the
  person's review or to a hand-over (#51, #65).
- Changed: over the REST API a personal API key is held to the rules MCP holds it to. Without the
  `workflow:approve` scope, counted only while the server administrator who gave it still is one,
  it is refused an approval's answer (`APPROVAL_KEY_NOT_ALLOWED`, with an audit row), turning a
  workflow on (`PATCH`, or an import with `enabled: true`; `POST /workflows` saves the workflow
  turned off), and a save, a run edit or a continue that would get past an approval nobody granted
  (`APPROVAL_NEEDS_PERSON`), over MCP too for the continue. No key skips an approval step or
  answers the approval of a run it started, whichever way either was sent, and an answer with a key
  over the REST API is recorded as `via: { kind: "api" }`. A person signed in is not affected
  (#51, #67).
- The issue templates without a person quote the coding CLI's own words in the issue's comment for
  the issue's writer (what it did, why it stopped, or the answer); the comment that names the pull
  request says those words were written before the push. Before they are posted the words are made
  inert and lose links, home paths, host names, IPv6 addresses and hidden characters (the joiners
  Persian, Indic and emoji need stay). They, and the questions and answers a run keeps, mask a value
  named as a secret, AWS key ids and secret keys, well-known token prefixes and hex keys of 32 or
  more digits; a `file://` address and a Windows share keep only their last part. A comment names
  commits by their hashes alone and says so when the CLI named none, a pull request comment quotes
  only the repository's pull request address, and a prompt whose questions an AI answers tells the
  CLI to keep each command short enough to check (#51).
- Fixed: a session whose AI CLI asks a question while another command of the same message runs no
  longer shows as working, and the question stays until it is answered, refused or the turn ends; an
  AI's answer refused while the same dialog is still open is judged once more before a person is called.
- An ended run's page opens on why it ended: a run that succeeded leads with the pull request, the
  issue and the comment it left as links; a failed or handed-over run with the step that stopped it
  (inside a repeat the inner step, never the clean-up after it), its failure said once. An issue
  step's output is words and links, no output box is wider than its card, and the AI's decisions
  are in the page's language with a long question opening on a click or a tap (#51).
- New: the issue templates ask how they run. *Without a person, to the end*, chosen at first, makes a
  workflow with no approval step, the CLI in auto mode and an AI answering in every step that waits
  for a turn, and needs a label or an author to pick issues by; *Ask me at the important moments*
  makes the templates of before. The issue find takes the author in both (#51).
- New: a coding CLI can be started in its own auto mode (`permissionMode: "auto"`, Claude Code's
  `--permission-mode auto`): fewer questions, as the CLI judges each command itself, but it may run a
  risky one the prompt asks for; no `allowBypass`. The step says when the CLI came up in the mode that
  asks instead, and when a start with no flag found it in auto, its own default. Needs agent 0.1.49 (#51).
- New: home's claims section shows, apart from claims and quietly, when pdmux finds the same file
  changed and not committed in one repository on two hosts (address, hosts, shared branch, files);
  agents now send a repository's address without any credential.
- Changed: the workflow list counts the runs that ended in a period chosen on the device (1, 7 or
  30 days, 7 by default) in one column and shows their median duration; the column of the last 24
  hours is gone, and a count that is zero is not shown. A run's detail sums what its AI decisions
  cost: its judge steps and the AI's answers to the CLI's questions in a task (an answer by rule
  costs nothing) (#64).
- Changed: an AI judge no longer leaves a transcript of its question under the host account's
  `~/.claude/projects`; before, every judged question left one folder there.
- New: a workflow step that waits on an AI CLI's turn says, in one quiet line on the run page, when its host's hooks were partial or absent: which events, what it falls back on and about how long, with the command to run on the host. The step itself runs as before.
- A failed step says why in a sentence in the page's language, whatever the way it failed; a
  condition that compares numbers names the value that is not one.
- A member who may not answer an approval sees who may, on the run page, instead of answer buttons
  the server refuses.
- Continuing a run whose issue another run works on says so in the continue dialog, with a link to
  that run, instead of a toast that covered the button on a tablet; every refusal of a continue,
  a retry, a start or an approval's answer is said in a sentence.
- A run page's step detail draws an approval's facts as its card does, waiting or answered, instead
  of raw JSON, and fact labels wrap whole instead of being cut.
- Korean text breaks between words on every page, also inside an English page, and a long address
  still fits its box.
- On a phone, a repository address in home's claims section wraps instead of being cut.
- Changed: a person who answers the coding CLI's own question in a pdmux terminal no longer stops
  the run that holds the session. The run goes on and its page notes the answer; other typing
  still makes the run let go (#69). A person signed in can also answer it through
  `POST /terminal/:hostId/sessions/keys` with the question's id; keys stay refused.
  A paste, a prompt sent in one frame or a key more than 1.5 s after the last look ended, with no look running, is typing; words sent at once into the dialog's own text field (a question's own words, a plan's send-back row) are an answer.
- Workflows: a task or a wait with `questions` lets an AI answer what the coding CLI asks during the turn (a question, a permission once, a plan): the judge sees only text; the agent presses only rows it recognises by their words, only on a dialog whose subject on the screen is the judged ask's (with another dialog queued, `1 of 2`, only a permission whose subject is wholly the judged ask, allowed with one key), allows a write only inside the session's folder and not below a dot folder, and never allows a permission in auto mode; the CLI's Write of exactly the task's own result file is allowed by pdmux with no judge, at no cost; a refusal is Escape and then its words as a prompt, also on a dialog with another queued, where Claude Code drops the whole message and the words are typed only once its input box is back; a dialog opened right after an answer is taken up by its id, and one the step cannot take up goes to a person after 20 s with the run alive; the step keeps what was asked without values; a Bash dialog taller than the terminal, which shows only the end of the command, is refused by pdmux with its own words asking for short commands (at most twice a step, no judge); a question the screen shows before the CLI's hook reports it waits up to 10 s for the report; anything else goes to a person, with the reason in a sentence on the run page (#51).
- New: a workflow can be started as a dry run, by hand or with a key: issue changes,
  notifications and requests other than GET or HEAD record what they would have sent and send
  nothing, and an `issue.get` that saves reads the issue and records what it would have saved
  without writing to the host (its `saved` holds the would-be folder and paths, so later steps
  read it as in a real run), and `claim.set` and `claim.release` compare but set and release
  nothing, so nobody is told of an overlap, while what runs on the host runs for real; continuing
  a dry run and its clean-up stay dry. A dry run is no try at an issue: the issue queue neither
  holds the issue for it nor counts it as an attempt or a cool-down, and it is left out of a
  workflow's outcome counts and last run. A dry run answers neither of the CLI's start questions:
  the agent judges them, the run page says what a real run would do, and the run stops for a
  person.
- A `condition` with `matches`, and the outcome patterns of an `agent.task`, run each pattern
  under a time limit (250 ms) outside the server, so one slow pattern no longer holds up the
  whole server. A pattern that runs past its time limit fails its step as `PATTERN_TIMEOUT`,
  never as a no-match (`PATTERN_BUSY`, which the engine tries again, says the server had no room
  to run it yet). Each workflow has a budget of timeouts a minute: past it only that workflow's
  patterns fail until the minute ends, and other workflows run as usual. A pattern written out in
  a node is checked when the workflow is saved, and a leading or trailing `.*` is left out of a
  condition's pattern. A notify rule's `*` matches any text without a regular expression,
  whatever the number of stars. See `docs/WORKFLOWS.md` §3.12.
- Security: read-tier API keys can no longer open a terminal, read host files, file transfers or
  Git content (diffs, patches, file blobs), and see a workflow run's status without its step
  outputs, trigger content or inputs (routes and MCP tools). No API key can open the desktop
  bridge, make, change or revoke an API key or an MCP token, or trade itself for a session
  (including the phone sign-in). The agent refuses its own config files and state folder to the
  file viewer, a transfer, a link check and Git content, under any name. Review the API keys you
  have issued, and revoke any you do not need. See `docs/MCP.md`.
- Changed: a read-tier API key or MCP token sees a workflow run's status only. Step outputs (captured screen lines, command output, trigger content), the run's inputs and a pending approval's title and message are withheld (the step's name stands in), and a terminal dispatch is shown as its state, code and times without the screen's rows; the approval's workflow name, state, times and option labels stay. See `docs/MCP.md`.
- A run continued from a step is about the old run's issue: a step that reads `{{ subject.key }}` or its task's result file can be continued from, in a real run as in a dry one, and the continue is refused while another open run works on that issue (`CONTINUE_SUBJECT_HELD`). The **Issue to pull request** hand-over after a failed push names the question to continue from. An issue label's 100 characters count an emoji as one.
- The workflow gallery has an **Issue to pull request** template: it takes the oldest open GitHub issue that no run holds, with no labels, saves it on the host, claims the work, has Claude Code work on it in a repeat of three passes each checked with `session.check`, asks a person before the push (granting `push`, handed over after an hour), and comments on the issue with the pull request, on github.com or on the GitHub Enterprise server the connection reaches. It starts the CLI with no mode flag, so the host account's default mode applies; an answer typed in the pdmux terminal to the CLI's question keeps the run going, anything else typed there hands the run over, to be continued from a step on the run page, and a blocked task's hand-over shows the reason the CLI gave. A fleet administrator can allow bypass. See `docs/WORKFLOWS.md` §3.4.
- A session a workflow run holds shows what the run is working on. Everyone sees one chip on it (the run's subject, else the workflow's name) in the pane head, the phone's head and the session list, and it goes when the run lets go (it stays when a person types, since the run still holds the session; a dry run shows nothing). The new `session.tag` node sets up to four tags of the run beside it (each cut to 32 characters, replaced on each call, ended with the hold; never logged or audited as text), and the issue-queue templates tag the session with the issue's title. One additive migration adds two columns to the lease row (#71). See `docs/WORKFLOWS.md` §3.12.
- On a phone a run's chip is the last thing in the terminal head to fold: the head gives up its chevron and the name's room above its 64px floor first. At 390px the chip used to show and then fold into "+1" a moment later, once "fit to this screen" moved into the head. A pane head in the grid keeps its marks and folds the chip first, so a narrow pane draws no cut chip (#71).
- A workflow can be traced: `POST /workflows/:workflowId/trace`, MCP `workflow_trace` and the editor's *Trace* panel follow a saved version or a draft with the outputs of a past run (of any version) and outputs given by hand, and say which branch each step takes and the exact text each would send, with every template that names nothing listed first. A trace sends nothing and stores nothing (no run, hold, claim, notification or audit entry); it is not a dry run. A step's text is now filled in by one function in `@pdmux/core` that the engine and the trace both call (#73). A trace reads a past run through the run page's own projection (no webhook payload), only of the same workflow, is bounded on what it fills in (stops as too-large), never picks a branch for a pattern (cannot-tell) and reads a failure's code and message as the run recorded them. It chooses no branch for any step (an approval, a verdict, a search, a check: that path stops as cannot-tell and names the step), treats a value it was not given as not given and not as a failure, judges what a caller hands over by one non-recursive walk first (256 KiB, 50,000 values, 32 deep, 413 and never 500) and counts its budgets in bytes; the MCP tool has a rate budget of its own (a call refused for its size spends none of it). A reference it was not given is "not given" through every operator, `exists` included (the condition cannot be told and names its step), and so is a key of an assumed step inside a repeat; a branch given for a condition it cannot tell is used and marked given. The trigger step's and the clean-up entry's output are built by the functions the engine uses, the whole serialized answer is held to 1 MiB in bytes with a bounded `unfilled` list and a count of the rest, and a 413 gets a sentence in the editor. A trigger the caller left out is not given (not an empty one), the trigger step is taken from the past run (how a run started is not in the definition), a clean-up's code and message are not given when the failure was given by hand, what is known of a step is kept per pass of a repeat, and a branch a condition cannot take is refused. A step's named branch is a choice when the step has a way for it as a run asks: its own edge, a default, or inside a repeat group the group's, so a wait with only `defaults.any.interrupted` stops the path there instead of walking through. See `docs/WORKFLOWS.md` §5.7.
- Workflow runs that only checked (succeeded without anyone starting them by hand, and sent, changed and asked nothing) are stored as such when they end, hidden from the run lists by default, and kept for a day (new organization setting `workflowQuietRunRetentionDays`, 1 to 30) instead of 30. The run counts of the workflow list and of home leave these runs out too, so those numbers drop for a workflow that mostly checks. Every list says how many it hid and has one control that shows them; `GET /workflows/runs` and `workflow_runs_list` add `quietHidden` to their answer and take `checkOnly=show` / `includeCheckOnly`; a workflow's row says when it last checked, and the newest check of each workflow is never removed. A command node, and an `agent.judge` that names its own `command`, count as acting unless they say `readOnly: true`; a run about an issue is never check-only. Migration `1792900000000` adds the `checkOnly` column (additive, false for every existing run, nothing is backfilled: runs from before the upgrade stay visible and keep 30 days). See `docs/WORKFLOWS.md` §3.15 (#77)
- The `notify` workflow node takes an optional `key` and `minIntervalMinutes` (both or neither): a notification whose key sent less than the interval ago is held back, the step still succeeds and records `held`, when the last one went out and how many were held, and the next one that is sent can say how many with `{{ notify.held }}`. The key is per workflow. New table `workflow_notify_memory` (migration `1792890000000`, additive; nothing is backfilled, a node without a key behaves as before) (#76)
- A workflow with `allowBypass` can start a coding CLI in a new folder with nobody at the keys:
  the start answers the CLI's question about trusting a folder it has never worked in, only for a
  folder with nothing for the CLI to load. It waits for a person when the question names project
  settings, hooks or MCP servers; when the folder or a folder above it holds
  `.claude/settings.json`, `.claude/settings.local.json` or `.mcp.json`, or a `.claude` entry or
  an `.mcp.json` is anywhere below it (the agent only checks that a name is there and never opens
  those files, and a look that cannot finish waits too); for the home folder and every folder
  above it; for a folder another user could change; for a step folder whose template filled in
  empty; for a folder whose path does not fit on one line of the question; and in every mode that
  asks. The step's record, the run page and the audit row `workflow.run.folder-trust-accepted`
  name the folder the agent judged, with every link resolved, and say what the folder has
  (`folderTrustDeclares`); the run page says why a start waits and what a person can do: answer
  in the session, or trust the folder that holds the work folders once on the host. The docs say
  that such trust lasts for good on that host account and lets the hooks of repositories cloned
  there later run with no question. A key the CLI drops while it starts is pressed again, at most
  three times. Needs agent 0.1.49: an older agent's start waits for a person, and the run page
  says to update the agent or answer in the session (#51).
- A hands-free start in `bypass` or `planBypass` no longer leaves the CLI's bypass warning or
  folder-trust question to a person only because the CLI drew it within the first 250 ms (three
  starts in four with Claude Code 2.1.347): until it sees the CLI it ran in front, the start
  waits 20 ms between looks, and it judges only screens read after a process check showed that
  CLI. A question with any row on the first such screen is still left to a person, and so is
  one the CLI draws before that screen is read.
- A `host.exec` workflow step may list `outcomes` (at most 8) so the command chooses a named branch by its own result: an exit code or a list of them, a pattern tested against the first line of output (cut to 200 characters), or both, and up to 8 values set from templates. The first outcome that fits is the branch taken; with none the step is as before. The step's output gains `outcome` and `values` for a step after a join. A pattern follows the task pattern's bound (at most 3 repeats), and its match runs through one matcher that can be stopped at a deadline; a refused pattern says to prefer exit codes. The editor lists the outcomes in the node panel and marks the card, and the run page says which outcome was taken (#72).
- Changed: a `host.exec` step and MCP `run_command` run their command with the `PATH` of the agent
  account's login shell, read when the agent starts, so commands installed in that account's own
  folders are found. Needs agent 0.1.49.
- Workflow nodes may leave out `position`: a definition with none is placed with the tidy-up rule when it is saved, `"layout": "auto"` places it again on every save and shows it as arranged automatically, and an edge may carry `"main": true`. The main path now follows the longest side of a `condition` instead of its first one, and the editor says when cards touch or overlap (#68). Tidy up and automatic placement use a wider row pitch (160 px, was 128), so a tidied graph is about a quarter taller than before; a branch's label and plus now sit on its own line only. See `docs/WORKFLOWS.md` §2.1.
- A workflow graph's chips and plusses no longer cover each other or another line: a detour's chip moves off the run beside the vertical its sibling branch shares, and a plus is not drawn where another line joins. A branch name with no clear place on its line folds to the "+" alone (a dot in a run) and shows whole on hover, focus or selection (#68). See `docs/WORKFLOWS.md` §2.1.
- A terminal no longer takes a failed question about printed paths as "no file": a busy host, the
  request budget, a host that did not answer in time (now 504 `HOST_FILES_TIMEOUT` from
  `GET /hosts/:hostId/files/resolve`, was a 200 with every path `null`) and a failed request leave
  the path unanswered, and it is asked again while the pointer stays, three times at most before a
  minute's pause. A terminal keeps at most 512 answers.
- Changed: a terminal shown on several screens has one size, that of its size owner: the screen
  that last typed into it or asked to fit it, or the only screen showing it. Every other screen
  draws it at that size, says so in the pane's head and offers *Fit to this screen* (in the pane's
  menu when the head is short, and in a phone's terminal header). Attaching, reconnecting or
  focusing changes neither the owner nor the size, and a phone keeps its rows while its on-screen
  keyboard is open. tmux sessions follow the same rule. Needs agent 0.1.49; a session an older
  session engine still runs keeps its old sizing until it ends.
- A git log row with many lanes keeps its columns steady and says how many lanes it hides.
- A terminal opened on another screen no longer leaves this screen, and this screen's next edit no longer saves the layout without it, when its host is new to this screen or when this screen lost the server for a moment. A terminal on a host deleted elsewhere leaves the layout instead of trying to reconnect on every load.
- Two screens changing one layout at the same moment no longer lose each other's change: a layout
  save names the revision it was made on (`baseRevision`, new column `user_layouts.revision`), the
  server stores it with one conditional update and otherwise answers 409 `LAYOUT_REVISION_CHANGED`
  with the newer layout, and the screen puts its edit on top and saves again. A pane the other
  screen added stays, a pane either closed stays closed, and this screen's sizes and focus win. The
  same holds for an edit made while the server was away and one left unsaved when the page closed.
  Saves without a revision (older pages, the desktop app) are stored as before.
- `issue.find` no longer cuts a tracker's text inside a character: text is cut on whole characters, a half of one is replaced before a step's output is stored (PostgreSQL refuses it, and the step waited out its deadline), and a step whose output still cannot be stored ends at once as `ISSUE_RESULT_UNSTORABLE`.
- A workflow's `agent.start` and `agent.wait` name the coding CLI's conversation in their output
  (`conversationId`, `transcriptPath`), so a later command can take them as arguments: the start
  the conversation its CLI began, the wait the one current when it settled. They come from the
  CLI's hooks in that session's own terminal and are absent without them. The path is reported
  only once the CLI has written the file, as the host user's own file with one name inside the
  CLI's projects folder, checked at every report; readers below `operate` get the id alone (#74).
- A run's step that took a wait's `intervened` branch, a pane whose hold a person stopped, the
  `LEASE_INTERVENED` refusal and MCP `session_lease` say what the person's input was: keys typed
  through a pdmux terminal, or a prompt submitted in the CLI, with the tag it started with when the
  CLI does not own it. The agent reports it beside `humanInputAt` as `humanInputBy`; nothing of the
  prompt leaves the host. An older agent shows as source unknown (#69).
- Behaviour change: on a tmux session a run holds, a key a person types through a pdmux terminal
  now stops the lease, and a wait that settles after it takes `intervened`, as on a native session.
  Before, only a prompt submitted in the CLI did. Looking, scrolling, resizing and attaching still
  do not, and keys typed in another terminal are still seen only when a prompt is submitted.
  Needs agent 0.1.49 (#69).
- A prompt Claude Code submits itself without a tag (a wake-up or a scheduled task) is no longer
  taken for a person's: the agent reads the prompt's row in the CLI's transcript, inside the CLI's
  own data folder only, and keeps nothing but the verdict (#69).
- A `session.check` workflow step asks the session's host whether the coding CLI did what the
  rules name since a prompt (tests ran and passed after the last edit, no push) and how its git
  folder stands (branch, clean tree, commits ahead, a remote branch), and branches `pass`, `fail`
  or `no-record`. It counts from an `agent.start`, `agent.prompt`, `agent.answer` or `agent.task`
  (a task from its prompt, in a repeat group the current pass's). The agent keeps a bounded record of Claude Code's tool calls fed by its hooks,
  and only verdicts leave the host. It catches mistakes; it is not a security boundary. A `clean`
  rule with `scope: "run"` judges only what the run changed, for a folder others work in too: each
  file the run changed must be as it was before the run's first prompt, or committed and pushed, and
  no commit made since may be left where no remote has it; the verdict counts the commits the run
  made itself (`own`). The host notes the folder before that prompt, keeps file names only as
  hashes and sends nothing of the note (#75). Needs agent 0.1.49 and `hooks install` run again on
  the host (#58).
- Session notes: a person (from the session's menu), another session (`pdmux-agent note send`)
  or pdmux (when two work claims start to overlap) can leave short text for a session; its row
  shows the unread count and the program in it reads them with `pdmux-agent note list`. A note
  is never typed into the terminal and is untrusted information, never an instruction. The
  pdmux hook tells Claude Code how many wait, and a project's instructions decide whether it
  reads them. MCP tools `session_notes_list`, `session_note_send` and `session_notes_ack`. See
  `docs/SESSION-NOTES.md`.
- Work claims: a session can say which repository, issue, branch, paths and stage it is working
  on (`PUT /claims`, MCP `claim_set`), and pdmux shows where two sessions' paths can touch the
  same file, on the home page and as the `claim.overlap` notification. A claim is a signal, not a
  lock: nothing waits for it or is refused because of it. See `docs/CLAIMS.md`. A claim whose
  repository, issue, branch or paths hold control characters, characters that reorder text or are
  not shown, or tag characters is refused, also when a workflow fills them in.
- The host screen shows whether each coding CLI on the host has the hooks workflows rely on
  (installed, incomplete with `n of m` events, not installed, or unknown) with the CLI's version
  and, when something is missing, the command to run on the host; the hosts table and the home
  list show one chip for a connected host that is behind, and MCP `host_detail` carries the same
  under `hooks`. The agent reads the hook state with the code `hooks status` uses and reports it
  in the heartbeat; it never writes a hook, and an older agent shows as unknown (#65).
- Workflow steps `claim.set`, `claim.check` and `claim.release` set, compare and release the run's
  session's work claim, with `overlap` and `clear` branches; a claim the run set ends with its lease
  on the session, and a claim the session already had is updated and left. A clean-up may compare
  claims with `claim.check`, by one of the run's picks, and cannot set or release any. A new
  `claim.set` names the run's subject as its issue. See `docs/WORKFLOWS.md` §3.11.
- `pdmux-agent claim set|check|release` sets, checks and releases a work claim from a shell inside
  a session, as that session: the running agent finds the session from the calling process and
  asks the server over its own connection, so the command needs no token and no session id.
- An approval's answer can grant named permissions (`grants`) to the session the run holds a lease
  on, and `pdmux-agent lease can <grant>` in that session exits 0 only while the lease holds it, so
  a site's own hook can gate a push or a deploy on a person's answer. Only a person signed in to
  the web app chooses such an answer, no key can write one into a workflow, and the grant ends with
  the lease. pdmux enforces nothing on the host itself. See `docs/WORKFLOWS.md` §4.1.
- An approval can list up to 8 one-line facts from earlier steps on its card (not in its notification, not for a read-tier key) and name up to 10 members who may answer it besides the owner and administrators, on the page and only while they are members; a key can neither answer for them nor name anyone.
- An approval can remind (the same notification again, up to 10 times) and have a time limit,
  after which it takes its `timeout` branch without choosing an answer or granting anything; with
  no such branch it fails with `APPROVAL_TIMED_OUT`. See `docs/WORKFLOWS.md` §3.7.
- A workflow with `allowBypass` starts a coding CLI in `bypass` or `planBypass` with nobody at the
  keys: on a host where the CLI never started in that mode, the start step accepts the CLI's own
  first-time warning (only that dialog, matched whole), records it on the step and writes the
  audit row `workflow.run.bypass-warning-accepted`. Needs agent 0.1.49; anything else stops at
  `START_WAITING` as before, and starts from a person, REST or MCP never accept it.
- `agent.start`, the REST and MCP start and an organization's AI program take a `planBypass`
  permission mode: the built-in Claude Code starts in plan mode, and approving the plan with the
  dialog's first choice switches the session to bypass. It needs what `bypass` needs
  (`allowBypass` saved by a fleet administrator, an administrator owner, an admin token) and
  agent 0.1.49; an older one fails the step at once with `AGENT_TOO_OLD`.
- A path to a file under the system temporary folder (a coding CLI's scratch file) is a terminal link when
  it is the agent user's own regular file: no symlink on the way, never another account's file, same
  size limits as the home, opened in the viewer by its full path (#63). Read only; `"tempFiles": false` in
  the agent's config turns it off.
- The agent's tmux calls no longer depend on the service's locale. With no UTF-8 locale tmux 3.4
  printed a tab and every non-ASCII letter as `_`, so the file links, the pane activity reading and
  session names with non-ASCII letters were wrong on a host whose service had no `LANG`.
- A path with text glued to its end (a Korean particle, full-width punctuation, `:14-17` and then a
  particle) is also asked about cut where the glued text starts, so it links; a file with a
  non-ASCII name still links as the whole word. At most one more question per path.
- A workflow can give the coding CLI a task in one step: `agent.task` sends a prompt, waits for
  the turn, reads the result file it names (`{{ task.resultPath }}`, filled in as `~/` and the path from the
  home, new for every try) and follows
  the outcome its first line or a JSON field matches, reminding the CLI up to `nudges` times before
  `no-result`.
- An outcome of an `agent.task` or of a command (`host.exec` `outcomes`) can carry `labels` by
  language, as an approval option does. The editor, the run page, the trace panel and the default
  branches in a workflow's settings show the label in the screen's language, else the name, also
  where a repeat group passes the outcome on; the name stays what edges, defaults and traces carry.
  The gallery's issue template ships its outcome labels in the language it is made in.
- A workflow can run steps again: a `repeat` node frames them (each step in it names the group)
  and runs them up to `max` passes (1 to 10). An edge from a step inside to the frame is "again";
  the group ends `done` when a pass runs its course, `exhausted` after the last pass, or with the
  branch a step inside left without an edge, so the group's edges and the workflow's defaults
  cover steps inside too. No edge crosses the frame, no group goes in a group or the clean-up, and
  "again" is the only way back. Every pass keeps its own step rows (a new `pass` column), templates
  read `repeat.<id>.pass` and `.max`, and continuing from a step inside restarts its pass. The editor
  draws the frame with a return mark for "again"; a run says the pass it is on. An approval inside a
  group counts the group's way out as its own, so a key cannot add a `timeout` or `failure` way to
  the group, drawn or a default, nor a way past the group to a step only the approval's answer
  leads to.
- `issue.get` can save the issue to the host of a session: `issue.md` (the description and the comments) and, if asked, the attached files, in a folder under the account's home (a template without `..`; a folder in the path that is a link is refused as `SAVE_LINK`, and attached files keep a cleaned name), through the file transfer and without replacing anything. Downloads come only from hosts the connection allows, follow at most three redirects, never send the connection's credentials elsewhere, and are cut at the limits (10 MiB a file, 50 files, 50 MiB in all by default). The run shows where it saved and what it left out.
- A workflow that works a queue of issues can remember them. A run is about one issue (its
  subject, read as `{{ subject.key }}`), set by the first `issue.find` or `issue.get` that names
  one, by hand when starting a run, or inherited when a run is continued. `issue.find` can pass
  over an issue another run holds, one the workflow has tried too often, or one whose last try
  ended too recently (`skip`), looking past them to the next, at most 90 candidates on GitHub and
  10 on Jira, and says what it passed over. Taking an issue is one conditional update, so two runs
  cannot take the same one. A clean-up may use `issue.update` to put an issue's status back. Runs
  list and search by their issue.
- Text from an issue tracker is cut on whole characters, counted as the rest of the product counts them
  (an emoji is one), so a half of an emoji can no longer stop a step from storing its answer; every short field is capped, a reference to an attachment is an
  https address of the connection's own host, a Jira assignee is read back after it is set, and a
  read that runs out of time says nothing was changed.
- An issue body exactly as long as `issue.get`'s limit is no longer marked `bodyTruncated`: the
  limit counts characters, as the cut does, where it used to count UTF-16 units.
- A step no longer fails when a service answers 200 with JSON that holds an escaped NUL, and a
  webhook whose body holds one or half of a character pair starts its run: what a run stores has
  both replaced by U+FFFD (inputs, the trigger's data, step outputs, decisions). Text a person
  types that cannot be stored (a key's name, a workflow's definition, a claim, a setting) is
  refused with a sentence (400 `TEXT_NOT_STORABLE`), and so is a filter such as `?q=` or a path
  part that holds a NUL or half of a character pair, which was a server error.
- A workflow can name default branches: where a step goes on a branch it has no line for, for
  every step (`defaults.any`, such as every failure to one "blocked" step) or per node type
  (`defaults.kinds`, which wins; a step's own line always wins). A run takes a default like a drawn
  line. The editor does not draw them: a step that takes one shows a mark, its panel lists them,
  and the settings tab edits them as rows. A run's graph draws the default it took as a dotted,
  named line. Saving checks them (a target that is there, a branch the steps have, no loop, nothing
  into the clean-up), they do not count toward the 200-edge limit, and a key an AI holds cannot use
  one to go around an approval.
- A workflow path can hand the run over to a person: a `handoff` node with a message (in more
  languages if wanted) ends the run as `handed-over`, which is neither a success nor a failure.
  Sessions are left as they are, with no interrupt, and no clean-up runs. Lists, Home, the run's
  page and the MCP tools say it with its own word; the run's page shows the message, the steps
  that led there and the session. Such a run is continued from a step, not tried again in place.
  A new event, `workflow.run.handed-over`, can be sent by notification rules.
- A workflow can have a clean-up: a `cleanup.start` entry and a few steps after it (a command, an
  HTTP request, a notice, a condition, a delay) that run in the same run after it failed or was
  cancelled, reading how it ended as `end.*`. The run's status stays as it ended; the clean-up has
  its own outcome, its own group on the run's page, a time limit (5 minutes by default, 30 at
  most) and a stop button (`POST /workflows/runs/:runId/cleanup/stop`).
- A run that ended can be continued from one of its steps, on its page, through
  `POST /workflows/runs/:runId/continue` and with the MCP tool `workflow_run_continue`. It makes a
  new run of the old run's definition and inputs: the steps that finished before the chosen one
  are carried over with their outputs, and it and what follows run again. The old run is not
  changed. A step that types into a session asks first.
- Workflows can read an issue in full and assign it. The new `issue.get` step reads one GitHub or
  Jira issue: the description, the latest comments (default 10, at most 50, oldest first) and,
  on request, the list of attached files (names and links; nothing is downloaded), with every cut
  reported in the output. `issue.update` takes an `assignee` (an account, or `@me` for the
  connection's own), applied between the labels and the status; a tracker that refuses it fails the
  step with `ISSUE_ASSIGNEE_REFUSED`. A tracker that rate limits the caller is waited for (at most
  60 seconds a step) and the call is sent once more, then fails with `ISSUE_TRACKER_RATE_LIMITED`
  instead of `ISSUE_TRACKER_UNAVAILABLE`. ⚠ This changes an existing code: `issue.find` and
  `issue.update` used to fail a 429 as `ISSUE_TRACKER_UNAVAILABLE`, so a workflow that branches or
  alerts on that code for a limited tracker must also expect `ISSUE_TRACKER_RATE_LIMITED` (the retry
  setting treats both alike). The description is read up to 32,000 characters, a comment up to 8,000
  and all comments up to 64,000. Refs #57, #56.
- A cancelled run's page lists each session the cancel did not stop (an older session engine, an
  offline host, automated input off, a session another run held, a stop key that went unanswered),
  with its host, a sentence saying the CLI may still be working, and a way to open that terminal.
  Before, the run read "cancelled" while the CLI kept working, and only the run's change log said
  why.
- Automated input allowed in a tmux session ends with the session: the first heartbeat that no
  longer lists it removes the permission and releases its lease, and dispatches queued for it are
  refused (`SESSION_AUTOMATION_OFF`). tmux numbers sessions from `$0` on every server, so a
  permission kept longer passed to an unrelated session; a replaced tmux server now shows as one
  heartbeat without tmux sessions. A tmux that does not answer (a slow list on a host stalled in
  swap, a refused socket) ends nothing: the agent keeps reporting the last list it read, also
  across a restart. Native sessions are unchanged.
- `agent.start` no longer reads the shell's rows above an inline CLI such as Claude Code as the
  CLI's screen. A declined trust question left there made a start answer `START_WAITING` at the
  CLI's empty prompt, and an earlier run's prompt row read as idle before the new CLI drew.
- `agent.wait` no longer ends on a heartbeat the agent read before the run's send and delivered
  after it. The agent reads the sessions again when a dispatch result overtakes a heartbeat being
  collected, and the server stamps a heartbeat when its frame arrives, not after its host lookup.
- On a touch screen, the controls of popups, the settings tabs, the host list and a host's page,
  the workflow list, node panel and run timeline, and the phone terminal's input row are 44px
  targets (many were 28 to 40px). Switches and checkboxes keep their look with a 44px hit area.
- The new-workflow dialog asks the three issue templates for their connection, repository or
  project key, and labels before making them; a template holds only the labels written there, and
  the issue to pull request template hands the run over when its push fails. Workflows that
  already exist are not changed. The gallery's issue templates pass over an issue any workflow's run is about, so two queues on one repository never take the same one.
- Agent 0.1.49: the agent changes above. Hosts receive it when they reconnect to an updated
  server.

### Upgrade notes

- Hosts update their agent to 0.1.49 by themselves when they reconnect to the updated server,
  unless an organization turned automatic agent updates off. Hands-free starts, `session.check`,
  conversation ids, keys typed in a tmux session stopping a hold, one size per terminal and the
  login `PATH` for commands need 0.1.49.
- Run `pdmux-agent hooks install` again on each host after its agent updates; the update does not
  rewrite hooks, and until then the host screen shows the hooks as Incomplete. It adds Claude
  Code's `StopFailure` and `Interrupt` end hooks when the CLI knows them (2.1.78 and 2.1.335), and
  the `PostToolUseFailure` hook that `session.check` reads. Without them a plan declined with Escape ends 3
  seconds after the input box returns, and a turn that fails on an API error ends at the CLI's
  idle notice about 60 seconds later as a normal end (or after 90 seconds of an unchanged screen
  when no hook speaks), never as a failure.
- A hands-free start (`allowBypass`) needs agent 0.1.49; with an older agent, and in a folder
  another user could change, it waits for a person.
- A script that answers workflow approvals on the REST API with a personal API key stops: without
  the `workflow:approve` scope ("Decide workflow approvals") the answer is refused with
  `APPROVAL_KEY_NOT_ALLOWED`, and no key skips an approval step any more. Such a key also cannot
  turn a workflow on (one it creates is saved turned off, an import that turns one on is refused),
  nor make a save, a run edit or a continue that would get past an approval nobody granted. A key's scopes are set
  when it is made, so a server administrator makes a new key with that scope on Account ▸ API
  keys and the script uses it. A person answering on the run's page is not affected.
- Read-tier API keys and MCP tokens read less than before (no terminal, host files, transfers or
  Git content, and a run's status without its outputs). A tool that used one for those now gets a
  refusal.
- 24 database migrations run when the server starts. They add tables, columns and indexes, widen
  one column and the check on a run's status, and replace one unique index with a wider one; they
  change no row that existed before the upgrade.
- Runs that only checked are hidden from run lists by default and removed after the
  organization's `workflowQuietRunRetentionDays` (default 1 day). Runs from before the upgrade
  stay visible and keep 30 days.

## 0.22.0

- `agent.start` can start an AI CLI in plan mode: it writes a plan and asks before changing
  anything. An organization's AI program gains "Flags for plan mode", and the built-in Claude
  Code program has them. A workflow that starts a program without them in plan mode is refused
  when it is saved, and a plan start on a host whose agent is older than 0.1.47 is refused at
  once with `AGENT_TOO_OLD` instead of timing out. The REST and MCP start take
  `permissionMode: "plan"` too.
- A new step, "Answer a dialog" (`agent.answer`), answers what an AI CLI asks. It picks the n-th
  option, answers up to four questions at once with one number each, or presses up to 32 named
  keys (the editor lists them), and may then type text. It holds the session as a prompt does and
  needs agent 0.1.47 or newer. A definition that would press more than 32 keys is refused
  (`ANSWER_TOO_MANY_KEYS`). Keys that changed nothing (`KEYS_NO_EFFECT`), or that answered before
  the text could be typed (`KEYS_TEXT_UNWRITTEN`), fail the step and are never retried, so they
  are not pressed again into whatever opened next. Rejecting a plan with feedback takes an answer
  and then a prompt; `docs/WORKFLOWS.md` has the recipes.
- `agent.wait` records what the CLI asks (`ask`: the question, its options, a plan or a
  permission), how its turn ended (`ended`) and when a person last typed (`humanInputAt`), so a
  later step can read them, for example `{{ nodes.wait.output.ask.text }}`. The host views a
  browser or the desktop app gets leave out the questions and carry at most 512 characters of the
  asked text, so a waiting plan does not grow every poll.
- `agent.wait` no longer succeeds on a turn that was interrupted or failed: it follows a new
  "interrupted" branch, or fails with `AGENT_TURN_INTERRUPTED` or `AGENT_TURN_FAILED`. A new
  "intervened" branch is taken when a person typed into the session after the run's last send;
  taking it acknowledges that typing, so the run can send to the session again until a person
  types once more.
- A new step, "Ask an AI to decide" (`agent.judge`), asks the Claude Code CLI on a host to choose
  one of two to eight described answers and branches on its choice, for steps such as "is this
  plan acceptable?". An answer may carry a label per language, which the canvas and the run's
  graph show instead of its id; a new judge starts with two answers labelled in the editor's
  language. It needs agent 0.1.47, the CLI installed and signed in on the host, and costs model
  usage on every run. The prompt travels on standard input and is never logged.
- A workflow setting, "When the run is cancelled" (`onCancel`), can stop the AI programs' work
  when a run is cancelled: each session the run held is sent an interrupt, which ends the CLI's
  current turn and leaves the CLI open. The cancel confirmation has a box for one cancel, and the
  REST cancel and `workflow_run_cancel` take `interrupt`. What each session answered is recorded
  on the run; the cancel never waits for it. An interrupt not handed to the agent within 10
  seconds of the cancel is withdrawn, never sent later into a turn a person may have started.
- A person can run a turned-off workflow by hand to try it before turning it on. Its schedule and
  webhook still start nothing, an MCP key that may not approve is still refused, and so is a
  REST request made with a personal API key.
- An imported workflow is saved turned off, so a scheduled one no longer starts firing the moment
  it is imported. The import dialog says so; turn the workflow on when it is ready.
- A `host.exec` step can be marked "Only checks" (`readOnly`). A run that did nothing else sends no
  started or succeeded notice, so a polling workflow stops announcing every tick. A failure still
  notifies.
- A schedule tick that finds its workflow at `maxRuns` is skipped instead of adding a queued run,
  so a stuck run no longer builds a backlog that all starts at once.
- Workflows stays in the rail and in the phone's tabs on a server that has workflows switched
  off. Since 0.20.0 the entry was hidden there, so nothing led to the page that says workflows
  are off and where an administrator turns them on.
- An upright tablet and an unfolded foldable phone get the desktop shell (rail, toolbar, pane grid)
  instead of the phone's: the phone shell is now for windows narrower than 600px, or narrower than
  900px and at most 480px tall (a phone held sideways). On a touch screen the rail and toolbar
  controls are 44px, and the toolbar folds its split buttons into one menu when the row is narrow.
  The server remembers which shell a device measured (`pdmux_shell` cookie), so a phone user agent
  on a wide screen is drawn right from the first paint; on the first visit, before the cookie exists,
  it paints the whole phone shell and then switches.
- On a touch screen the pane heads in the terminal grid are 44px tall and their buttons 44px wide
  (they were 28px heads with buttons hanging out of them), and the list's search, filter and add-host
  controls are 44px targets.
- A short pane head keeps the session's name at its 64px floor and the "+N" of its folded tags:
  the host, then the kind icon, then the pane's number make way first. On a touch tablet the 44px
  buttons left the head too little room, and the tags vanished with no "+N" while a mouse at the
  same size showed "+3".
- While the terminal relay reconnects, the phone's header keeps the session's name: the notice
  steps down from its sentence to a word to its icon first, and the header button's name carries
  the sentence. The notice took the whole line, and the name had 0px in English at 390 and 320px
  wide and 28px in Korean.
- The toolbar's reconnecting notice and the layout's name are whole or folded to their icons,
  never cut to a few letters, and keep their words as the icon's name. On a touch tablet the
  notice showed 29 of its 201px and the layout's name 10 of its 43px.
- The audit log records the address of the browser on `terminal.open` and `terminal.close` rows.
  They were written with no address, so every terminal row showed an empty one while other rows
  made by a person had it. Sessions an MCP client opens carry the address of its request.
- A session's activity says what an AI CLI is asking and how its last turn ended. While Claude
  Code or Codex waits, the host list carries the question with its options, the plan or the
  command a permission is for; once it is idle, whether the turn finished, failed or was
  interrupted. A prompt a person typed moves the session's last-human-input time. Needs the
  hooks from `pdmux-agent hooks install`.
- Automated input can press keys and interrupt. A `keys` dispatch answers a question, a plan or
  a trust dialog with named keys (arrows, Enter, Escape, digits and a few more), optionally
  followed by text; when the keys already answered before the text could be typed, it answers
  `KEYS_TEXT_UNWRITTEN` instead of success. The text waits 300 ms after the keys for the CLI to
  redraw, and a turn the keys ended (a rejected plan, which fires no hook) reads as ended at
  once. An `interrupt` dispatch stops a busy CLI. Claude Code can be started in
  plan mode. A command run on a host can be given standard input.
- `pdmux-agent hooks install --no-statusline` installs the hooks without wrapping Claude
  Code's status line. Settings files that are symbolic links stay links: install and uninstall
  write the file they point to.
- An agent update keeps the two previous binaries (`.bak` and `.bak.1`), so an operator can go
  back two versions by hand (`docs/AGENT_GO.md`).
- `agent.wait` counts only what the run sent to its own session, answers included. Before, a
  prompt to another session on the same host held the wait back.
- `agent.wait` reads only what the server received from the host after the run's last request
  to the session finished. Before, a CLI that went idle in the same second as the request could
  end the wait at once, on the turn before it (0.21.0 has the same gap).
- Agent 0.1.47: everything above that runs on the host. Hosts receive it when they reconnect to
  an updated server. Keys in a native session need a session engine created after the update;
  an older engine answers `SESSION_ENGINE_UPDATE_REQUIRED`, and tmux sessions work at once.
- Upgrading: the new workflow steps need agent 0.1.47 on the host. On an older agent a plan start,
  an `agent.answer` and an `agent.judge` fail at once with `AGENT_TOO_OLD`, which says to update
  the agent from the Hosts screen, and a cancel's interrupt skips that host and records
  `AGENT_TOO_OLD`. This release has two database migrations. The one-shot `migrate` step uses the
  new API image and must finish before the API, web or worker containers move to the release; the
  API refuses to start with a migration pending. The dispatch action column widens for `keys` and
  `interrupt`, and `automation_slots` gains a nullable `acknowledgedAt`. Both can be applied while
  the previous server is still up: the action's new check allows every value that server writes.

## 0.21.0

- A terminal pane's head is a band of its own again. It is tinted with the terminal's text
  colour: a little on every pane, more on the pane that has the keyboard, and with the warning
  colour on a pane that waits for an answer. Since 0.20.0 the head had the terminal's own
  background and read as its first line, so the panes of a split ran together. Only the
  keyboard focus changes a head; pointing at a pane does not.
- A pane's head stays one line, whatever the names and however many tags. The session's own
  name gives way first, then the display name, then the tags fold into a "+N" chip; a tag is
  drawn whole or not at all. A head with tags used to wrap onto a second line that the pane cut
  off. A phone's header is fitted the same way.
- A computer running the desktop app stays reachable from the web after the app is closed.
  While it is signed in to a server, the app installs a background service for the user account
  (a systemd user unit, a launchd agent on macOS, a start-at-logon entry on Windows; no
  administrator rights) that connects this computer to the server directly, so its terminals
  keep answering for as long as the computer is on and its user is logged in. Until now they
  went offline the moment the app quit. **Settings → Server connection → Keep reachable when
  the app is closed** turns it off and shows where it stands. Signing out, switching the
  workspace or turning the setting off removes the service and leaves running programs alone;
  a sign-in that merely expired does not remove it. A fleet manager can block a computer from
  its host page on the web, and allow it again.
- The terminal arrangement follows the account. A split or a pane placed in the browser shows
  in the desktop app and in every other open screen within a few seconds; each screen keeps
  its own page, focus and zoom. An arrangement can be kept as a named layout (up to 12): the
  toolbar switches between them and makes, renames and removes them, an edit is saved into the
  layout on screen, and each device remembers which layout it shows. The built-in layout
  cannot be removed. A phone switches between layouts and does not edit them.
- pdmux tells you when something needs you, on the device you are at. A program that waits for
  an answer, work that finished, a workflow approval and a notification a program raises itself
  (OSC 9, OSC 777, OSC 99 and, if you ask for it, the bell) are shown as operating system
  notifications by the desktop app and as browser notifications on the web; a click opens the
  session or the run. **Settings → Notifications** chooses the kinds per device and applies at
  once: on in the desktop app, off in a browser until you turn it on there. A session on screen
  in a focused window is not announced. A session passes one program notification every two
  seconds and at most 20 a minute. In a tmux session only the bell is seen. Phones are not
  built yet; the feed they will read is described in `docs/NOTIFICATIONS.md`.
- A path printed in a terminal is a link when it names a file on that host: resting on it
  underlines it, a click opens the file in a viewer at the line the output named
  (`src/app.ts:14`), and Ctrl or Cmd with the click opens it at once. It works in a shell and
  in programs that take the mouse, such as coding agents. Relative paths are read from the
  directory of the program in the foreground. Only files under the home directory become
  links, and a path that names no file is left as plain text. The viewer shows what the file
  explorer's preview shows, says so when the file went away or cannot be read, and hands over
  to the file explorer. Web links keep working as before. Needs agent 0.1.46.
- Agent 0.1.46: resolves printed paths for the links above, reports program notifications from
  native sessions, and gains `pdmux-agent link install`, `link remove` and `link status` for
  the desktop's background service. Hosts receive it when they reconnect to an updated
  server. A session engine that is already running keeps its code until it ends, so program
  notifications start with sessions in an engine created after the update.

## 0.20.1

- Programs in a terminal no longer hold the desktop app's internal sockets and files. The agent
  passed everything it inherited from the app to the session engine and to every shell, so
  whoever launched the app never saw its pipes close while a session lived. Agent 0.1.45 stops
  passing them on. It applies to sessions started after the agent update; a session engine
  that is already running keeps what it already holds until it ends.
- PodoKit 1.13.1. A page whose session or site-settings lookup was rate-limited answers `429` with
  the wait the API gave, instead of `503 Service temporarily unavailable`; an outage still answers
  `503`. The session read behind every page is no longer limited twice: Better Auth's own limiter
  (per client address, 100 requests per 10 seconds) stops counting it, so people behind one proxy
  no longer share that budget, and only the per-user runtime budget counts it.
- The dashboard no longer asks once a minute for the metric history of a host whose owner is not
  connected. Every such request was answered 503 and the answer was discarded; the history already
  held stays on screen.
- A theme chosen on one device now reaches your other devices. The server answered an account
  that had no saved appearance yet with an empty response, which the page could not read, so the
  first choice was never saved and nothing was ever shared. The language travels the same way
  where it is followed: in the desktop app, and on the web for an account that has a language of
  its own.
- The desktop app changes its language again, from the language button and from the settings
  window. Since 0.18.0 both asked the server's account for the new language, which the desktop
  app's own workspace does not have, so the choice failed and the window stayed in the old
  language. In the desktop app the language is now kept by the app itself, and the
  page's language attribute follows it.
- Between 900 and 1199px the floating session list opens under the toolbar, as the Git and
  Files panels already did. It used to cover the button that opened it and the page counter,
  so it could only be closed with Escape or a press elsewhere.

## 0.20.0

- The dashboard has a new shell. A 56px rail names the four places, Home, Terminals,
  Workflows and Hosts, with settings and the account menu at its foot, and a phone shows
  the same four as its bottom tabs. The sidebar it replaces stacked the menu, the host
  list, one host's meters and the account in a single column, and mixed links to screens
  with buttons that opened windows. The column beside the rail now belongs to the place
  you are in: sessions under their hosts on Terminals, with the ones waiting for you
  first, and the workflows on Workflows. One button folds it away, and below 1200px it
  opens over the content instead of narrowing it.
- Sessions are managed where they are listed. A session's row has a menu to rename it
  (in the row, F2 too), open it in a new window, or end it, and the separate session
  manager window is gone. An agent's refusal stays in the row, in words.
- Terminals take more of the screen. The toolbar is one 40px row, a pane's head is 28px
  with its name and state, and the panes are drawn as one dark slab. On a phone the
  toolbar, the pager and the pane head give way to one header that names the session on
  screen, opens the list of sessions, and switches to Git and Files; the terminal's share
  of a 390x844 screen went from 69% to 77%.
- A new profile starts with one terminal instead of a grid of four. Saved layouts are
  unchanged.
- Home shows what waits for you first: sessions that asked a question and approvals to
  answer, then the sessions, the hosts and the latest runs. On a phone it groups every
  session by state: needs you, working, done, idle. The number on Home counts only what a
  person has to answer, so a disconnected host or an agent update no longer adds to it.
- Hosts is a screen of its own. `/hosts` holds the table and each host has a page with its
  meters, services, git paths, install command and agent update, where these were a tab
  inside the settings window with further windows on top. The old settings address leads
  there. Hosts that never connected fold into one quiet row and are not offered an agent
  update, a host that refused an update shows one "Update failed" chip in the table and
  on Home with the reason on its page in a sentence, and no meter is drawn for a value a
  host did not report.
- Popups come in four kinds: a menu, a confirmation, an edit panel and the settings
  window. Adding or editing a host opens a 480px panel that sits beside the table from
  1200px, so the row you are editing stays in view, and is a sheet on a phone; the forms
  it replaces were windows of five different widths. No popup opens on top of another
  (a confirmation aside), the page behind is dimmed and never blurred, and Cancel comes
  before the action everywhere.
- The settings window holds settings only. Language and theme apply as you choose them, so
  that tab has no Cancel or Save; on the other tabs Save saves and closes. Its editors
  open inside the window, and on a phone it fills the screen as a list of tabs, then the
  content.
- The workflow editor gives the canvas the screen. One header row carries the title, the
  tabs, the test run and Save, so the canvas starts 48px from the top instead of 136px,
  and the tools float on the canvas. A node's settings dock beside the graph, which stays
  visible while you edit, and the list of workflows sits in the column beside the editor.
  A run's page leads with the question it is waiting on and its log, with the graph
  beside them. The workflow list has one header and a search box, and a workflow that
  never ran says so.
- A state is one word wherever it appears. A session is "Needs you", "Working", "Done" or
  "Idle" and a host's state comes from one function, where the table, the list, the host
  page and Home each chose their own word.
- A refusal is said in a sentence first, with its code after it: an agent update that
  stopped, a batch that failed, and the errors on forms no longer show a bare code.
- Colours, sizes and the font come from one set of design tokens. Surfaces, lines, hover
  and selection are mixed from the theme's foreground and background, so they follow the
  theme an administrator picks, in light and dark; states use one set of status colours;
  text uses six sizes. Pretendard (SIL OFL 1.1) is bundled as the interface font, so
  Korean and Latin text look the same on every device and the desktop app needs no
  network for it. Letter-shaped glyphs used as icons are Lucide icons. A check in the web
  tests fails on a palette class, a raw colour or an off-scale size, and on
  `text-destructive` used for error text.
- Times that pdmux formats itself (git commits, files, workflow schedules and runs) are
  shown in the site's timezone, set under Admin → Settings, instead of the browser's.
  Every reader of one server now sees the same time for the same event.
- The admin console follows the same design, from PodoKit: a header with a breadcrumb, one
  page header per page, tables that fit a phone without scrolling sideways, and an audit
  log that names each action in the reader's language, pdmux's own actions included.
- The sign-in pages name the product.
- `@pdmux/ui` no longer exports `ShellViewTabs` or its types `ShellViewTab` and
  `ShellViewTabIcon`. The app draws its navigation itself (the rail, and the bottom tabs
  on a phone); an app that used the component draws its own tabs and may keep the
  `pdmux-tabs` classes of the package stylesheet. `phaseWord` is exported beside
  `activityWord`.
- PodoKit 1.13.0.

## 0.19.0

- An approval can be written in more languages, and each reader sees their own. `localized`
  on an approval node holds its title and message by language and `labels` on an option its
  answer; the editor has a box per language. The approval card, the run's record,
  notifications with their buttons, a late answer's refusal, and the workflow graph's branch
  labels pick the reader's language,
  so a Korean reader no longer meets "Ship it" or "Hold" in a Korean sentence when the author
  wrote Korean answers. New approvals start with "Approve" and "Reject" in the editor's
  language, a new option's label too, and pdmux's own start approval (a webhook's run) is
  said in the reader's language instead of English.
- A late answer to an approval says who answered first. The run's page, the header inbox,
  MCP and a notification's button share one approval, and the first answer wins; the
  others used to hear `APPROVAL_NOT_FOUND`, or "You may not take this action" in Telegram,
  which reads as a fault. They now get `APPROVAL_DECIDED` (409) with the person and the
  option, the inbox card says "Dana already answered “Ship it”" and goes away, and a
  Telegram or link press shows the same sentence in the presser's language.
- A run's page names the answer an approval got by the label the person chose ("Ship it"),
  where it showed the option's id ("go").
- A run's decision says when it came from a notification's button: "Answered … by Dana in
  Telegram" or "from a notification link", where only an MCP key was named before. The
  audit log already recorded it.
- A request the API refuses names the field and the rule it broke, such as
  `Invalid body field "name": Expected string length less or equal to 32`, instead of
  echoing the request body back, from PodoKit.
- Table page buttons are named in the reader's language, not always "Page 2", from PodoKit.
- The `notify` step is described as what it does: it sends a notification wherever the
  notification rules send `workflow.notify`, not to the workflow's owner.
- An MCP tool no longer answers with the database's own error. A run id that is not a
  UUID made `workflow_run_get` return `22P02: invalid input syntax for type uuid`, where
  the REST route answers 400. A value the database cannot read is now
  `VALIDATION_ERROR`, an unreachable database `DATABASE_UNAVAILABLE`, and any other
  database error `INTERNAL_ERROR` with its message kept in the server log.
- The workflow canvas reads top to bottom. *Tidy up* stands the main path in one column
  and steps every branch out to its right, each in a lane of its own, where it used to
  balance the cards around each other so a long workflow drifted diagonally and its
  failure lines crossed it. Lines run at right angles and turn in the gaps between rows,
  a failure line is dashed, and a branch's label sits where it leaves its card. A
  workflow too tall to read whole opens at 75% from its top instead of shrunk to fit.
  The dagre dependency is gone.
- A workflow run that only looked is not announced. A run says it started when it first
  does something (changes an issue, runs a command, asks a person, any request but a
  `GET`), and says it succeeded only if it did. A schedule that polls an empty issue
  queue every 30 minutes used to send "started" and "succeeded" to its chat every time.
  Failures are announced as before, so a check that cannot reach its tracker still says so.
- Workflows can work with GitHub and Jira issues. A connection now has a kind: an HTTP
  API, GitHub, or Jira (Cloud or Data Center). The new `issue.find` step takes the next
  open issue that matches a project, labels and an author (and JQL on Jira), branching on
  `found` or `none`; `issue.update` adds and removes labels, changes the status (a
  transition on Jira) and leaves a comment, in that order. The connection dialog fills in
  each tracker's address and methods and says how to write its Authorization header, and
  the issue steps offer only tracker connections. The template gallery has a GitHub and a
  Jira issue queue. MCP clients set the kind on `http_connection_create` and `_update`.
  Replacing a connection without saying its kind keeps the kind, as a header listed
  without a value keeps its value, so a script written before kinds cannot turn a tracker
  back into a plain connection.
- Turning a workflow on over MCP needs the `workflow:approve` scope. A key without it saves
  a new workflow turned off, for a person to turn on, and cannot turn one on. Before, a key
  could save a copy of a workflow without its approval and turn the original off.
- More of the dashboard can be driven over MCP with a fleet token. An admin token
  reads and sets the application's switches (never `mcpEnabled`), defines HTTP
  connections by header name, and manages notification targets and rules; the
  switches and notifications also need a server administrator, as on their pages.
  No tool takes or returns a secret: header values, bot tokens and webhook URLs
  stay with a person. An operate token can create a named session, allow or stop
  automated input into one, and press a few keys (y, n, digits, enter, arrows) in a
  native session, which counts as a person typing and keeps the screen's size.
- An approval can be answered over MCP by a key a server administrator gave the
  `workflow:approve` scope, never on a run the same key started. The run's page names
  the key with the person who answered.
- `/mcp` accepts a personal API key from Account ▸ API keys (`Authorization: Bearer
  pdk_…`), the recommended account credential. Its read, write and admin tiers become
  MCP read, operate and admin, capped by what its person can do now, and the fleet's
  `mcpUserTokens` switch covers it. The new `workflow:approve` scope ("Decide workflow
  approvals") is what allows a key to answer approvals; only a server administrator can
  give it, and it stops counting if they are no longer one. A personal-fleet owner who
  is not a server administrator still approves on the run's page. Coding CLI access tokens
  (`pdmux_usr_`) keep working unchanged. Updates PodoKit to 1.12, whose keys made before
  tiers existed must be made again.
- A session's screen can be read while a workflow or tool holds its lease. The lease
  still holds the session's input. Before, `session_screen` answered `SESSION_LEASED`,
  so an approval asking someone to answer the AI could not be decided over MCP with the
  question in view.
- An MCP call no longer makes the web server look up a session and the site settings
  first. The API checks the key itself, and a rate-limited session lookup turned into
  a 503 for the MCP client.
- The web client runs its modules in source order whichever chunk they land in. A build
  could tie its chunks into an import cycle, and a browser that loaded them in the other
  order read a value before it was set: every page of such a build showed error 500 in
  Safari on iPhone, while Chrome drew it. The client grew 4.2% (gzipped) for it.
- A long command's output keeps its end as well as its start. `run_command` and the
  `host.exec` step used to get the first 64,000 bytes of a stream, so a test run's or a
  hook's verdict, printed last, was lost; the agent now keeps the start and the end with
  a line saying how many bytes were cut between them. `truncated` is now true when a
  stream was cut: before, it stayed false.
- Agent 0.1.44.

## 0.18.0

- Workflows, off until an administrator turns on `workflowsEnabled` in settings
  (session steps also need `automationEnabled`). A workflow is a graph drawn on a
  canvas: a start (a manual form, a schedule, a webhook or a pdmux event), session steps
  (pick a free session, start an AI CLI with a chosen program, model and effort,
  send it a prompt, wait for it), host commands, approvals, notices, conditions,
  HTTP requests to a stored connection, and delays. Runs move on the job queue and
  hold slots per session, host and account, so two runs never type into one
  session. The list starts from a template gallery. A run is drawn on its graph
  with each step's state; a person can pause, resume or cancel it, retry or skip a
  step, and change a step that has not run yet. Approvals wait in an inbox in the
  header, and a run with outside input asks before it starts. The desktop app
  does not run workflows.
- The dashboard says what each session is doing: an empty shell, another
  program, an AI CLI working, waiting for you, or a draft you are typing. It reads
  Claude Code, Codex and opencode hooks when they are installed
  (`pdmux-agent hooks install --provider <name>`) and the screen otherwise. Pane
  titles, the host column and the session manager show it.
- A session can be allowed to take input from workflows and MCP tools (pane
  menu). The agent types only when the foreground program and the screen are what
  the request expected and nobody typed since, and a host can refuse all of it
  with `"dispatch": false` in its agent config.
- Notifications: pdmux events (a session waiting for you, usage thresholds,
  workflow runs) go to email, webhook, Telegram, Slack, Discord, ntfy, Teams or
  Pushover through PodoKit's notifier, in the recipient's language.
- The agent reports which AI CLIs a host has installed. Settings manage AI
  programs (how each CLI starts, its models and effort levels) and a label per
  provider account, which usage rows now carry.
- Claude usage: the agent can wrap Claude Code's status line to read its budget
  (`pdmux-agent hooks install --provider claude`), and the dashboard says how to
  turn it on.
- MCP: workflow tools for fleet tokens, to read workflows, runs, approvals, AI
  programs and HTTP connections and to change them (deleting asks for
  confirmation). No tool decides an approval, and a change that removes, rewires
  or skips one is refused with `APPROVAL_NEEDS_PERSON`. Session tools type into
  sessions that allow it.
- An overview page is the new home; the terminal grid moved to `/terminals`.
  The host column is rebuilt on the shadcn Sidebar with flat rows, a host panel
  that gives way to the list, and a menu in two columns when the labels fit. The
  theme moved into the account menu, pages, menus and table headers have icons,
  and counts that need a person are amber.
  The desktop app opens on the grid; in remote mode it opens the configured address, so a
  server older than this release does not start the window on a missing page.
- The web app keeps the language an account chose, and that language wins over
  the shared appearance record. The Korean copy is rewritten in plain words.
- An iOS terminal client (`apps/ios`).
- A deleted host now leaves other open dashboards at once, and desktop
  maintenance runs soon after start instead of an hour later.
- Agent 0.1.43.

## 0.17.33

- The gateway no longer drops the web server for 10 seconds after one failed
  request. PodoKit 1.9.5 renders its passive health check as 1s: a request with a
  body whose first attempt failed was retried with an already closed body, which
  marked the only web container down, and the always-open fleet event stream kept
  that mark, so every request failed with "no upstreams available" for several
  seconds (seen on 2026-10-26, 10-30 and during the 0.17.28 deploy). The web build's
  dependency bundling now comes from the managed config (PodoKit 1.9.4).
- MCP: `host_sessions` and `host_usage` say whether the host is online, and a host
  that is not reports no sessions or budgets (with when it was last seen) instead of
  its last heartbeat, which a model read as current. A budget window whose reset has
  passed is left out, as on the dashboard; the rule now lives in one place in core.
- MCP: `host_metrics` answers with latest, min, max and average in percent and how
  many steps had a sample. The aligned arrays came back only from the chart's API:
  a day was about 150 KB. `includeSeries` adds at most 120 averaged points.
- MCP: `host_enrollment_status` reports the newest code in any state (`consumed`
  means the installer did redeem it) and `none` when there is none. It used to skip
  redeemed and revoked codes and answer "done".

## 0.17.32

- The desktop app's web server bundles its runtime dependencies too. 0.17.31's
  desktop packages could not start it offline and fetched the packages from npm
  otherwise; their release checks failed, so they were never published. The
  server release is unchanged.

## 0.17.31

- The web server image bundles its runtime dependencies again. With the stable
  SvelteKit adapter, 0.17.30's image could not start without network access, so
  0.17.30 was tagged but never published or deployed; its changes ship here.

## 0.17.30

- An administrator can add someone who signs in only with Google (or another
  configured provider) from Admin → Users, without a password, while sign-up is
  closed. The manage dialog shows whether an email is verified and can mark it.
- An unknown API path now answers with the usual not-found error for signed-in users
  too, instead of an empty response.
- Dependency updates: PodoKit 1.9.3 with Better Auth 1.7.28 (the web, desktop and
  Electron plugin pins move together), Elysia 1.4.31, and the stable SvelteKit 3.1
  release in place of the 3.0 prerelease.

## 0.17.29

- A link printed in a pdmux terminal session (such as the sign-in link Claude Code
  prints) showed the start of the URL over and over and cut the rest off. It now shows
  once, wraps like other text, and stays clickable.
- An agent update now takes effect for new pdmux terminal sessions straight away. Until
  now the host kept using its old session engine while any session on it was running, so
  new sessions also got the old behaviour, including the cut lines 0.17.28 fixed. The old
  engine keeps the sessions it already has until they end, and then stops by itself.
- Ending a pdmux terminal session that had already exited no longer shows an error.

## 0.17.28

- pdmux terminal sessions now rewrap their lines when a pane is resized, as tmux and
  other terminals do. Narrowing a pane used to cut every line at the new width and
  lose the rest for good, and widening it never joined the pieces again; now the
  lines wrap to the new width and come back together when it widens. A shorter pane
  keeps the newest lines instead of the oldest, and a cleared screen keeps its
  prompt at the top.
- Copying a long line from a pdmux terminal session gives the whole line, not pieces
  with line breaks where it wrapped, and no trailing spaces. Triple-click selects the
  whole line, and the history view shows whole lines too.
- A wide character (Korean, Chinese, Japanese, emoji) that reaches the last column
  now moves to the next row instead of disappearing.
- These apply to sessions started after the host's agent is updated to 0.1.39 (agents
  update themselves after the release); sessions that are already running keep their
  current behaviour until they are closed.

## 0.17.27

- Uploading a large file no longer brings the dashboard down. The web server kept every
  uploaded chunk in memory, so a file around the size of its memory limit got it killed
  partway through: every open page lost its connection
  until it restarted, the upload resumed, and it happened again. Memory now stays flat
  however much is uploaded.
- A pdmux terminal pane open in two windows takes the session's size back as soon as you
  click into it or return to its window, instead of keeping the other window's size until
  you type. The same applies after a reconnect to the pane that has the focus. Background
  tabs never take it.

## 0.17.26

- Agents update themselves after a release. When an agent older than the newest build
  connects, the server sends it the update — right after a deploy for every connected host,
  and as soon as it comes back for a machine that was offline. One host goes first; once it
  runs the new version, up to three at a time; two failures stop that version. A host that
  failed a version is not sent it again (updating it by hand still works). Turn it off in
  Settings → Collection → Agent updates; it is on by default.
- While a host's agent updates, every terminal pane on that host is covered by a notice
  naming the version it is moving to. A session pane reconnects by itself; a plain shell is
  told it will close.

## 0.17.25

- Resizing a pdmux terminal pane now also makes it the one that sets the session's size, so
  repeatedly resizing a browser window that shares a session with a wider one no longer cuts
  lines off again after the pane reconnects.
- Sessions opened before 0.17.24 (still run by the engine of an older agent) now follow the
  pane in use as well, without restarting them: the agent reports the other panes no larger
  than that one. Needs agent 0.1.38 on the host.

## 0.17.24

- A pdmux terminal shared with a wider window (another device, a detached window) no longer
  cuts lines off at the right edge of a narrower pane. The session now takes the size of the
  pane you type in, so output wraps to it; a pane that only watches still shows a viewport of
  that screen and never shrinks the one in use. Needs agent 0.1.37 on the host.

## 0.17.23

- Renaming a tmux session in pdmux now renames it in every window that has the session open,
  not only the one you renamed it from. A window that held a different session under a reused
  id still keeps it.
- Chunked uploads to a host reached through a desktop app no longer stop on every chunk: the
  desktop relay now forwards the chunk offset and checksum.
- A transfer that stops on an error without its own message shows the error code under the
  general reason.
- A host card lists its terminal numbers on their own row under the name, so long host names
  are no longer cut short.
- Dependency updates: PodoKit 1.7.5 with Better Auth 1.7.14, and Zod 4 throughout, which
  closes an advisory where validating oversized collections could exhaust memory. Patched
  body-parser, fast-uri and undici.

## 0.17.22

- The desktop app no longer goes offline from its server seven days after signing in. It
  ignored its own stored copy of the session cookie once the sign-in expiry passed, although
  the server had kept the session alive; it now lets the server decide, and a launch that
  cannot reach the server retries instead of staying offline until the next restart.

## 0.17.21

- Language, theme and the account menu moved from the top of the host column to the
  terminal toolbar, after the file explorer toggle (a phone keeps them in the column).
- Host cards can be reordered by dragging their grip or with the arrow keys. The order is
  saved per user; the organisation's order in settings is unchanged.
- A card lists the terminals open on its host (`#2 #4`, as the pane headers number them);
  pressing a number goes to that terminal.
- Cards start folded and remember the ones you open. Cards opened before this release fold
  once.

## 0.17.20

- A host card no longer draws the stored Claude and Codex usage gauges when the host is not
  live (offline, relayed by a desktop app that is closed, or while the screen has lost the
  server). Those were the last report, not the current budget; the card shows nothing reported.

## 0.17.19

- A host card no longer draws the last heartbeat's CPU, memory, swap and disk when the host
  is not live (offline, relayed by a desktop app that is closed, or while the screen has lost
  the server). Those readings could be days old; the card shows them as unknown instead.

## 0.17.18

- A host relayed by a desktop app that is not running no longer shows as online with the
  metrics it last reported: the server fell back to the cached view and passed its old
  `online: true` through. It now shows the host offline until the desktop answers again.

## 0.17.17

- The line a pane writes when its session is gone no longer contradicts the reopen button
  beside it: it now points to "Open a new session with the same name" or closing the panel,
  instead of only telling the user to close the panel.

## 0.17.16

- Fix "Open a new session with the same name" failing with "terminal already open": the relay
  kept a pane the agent had refused (an agent error is always a refused open), so reopening the
  same slot was rejected. An agent error now releases the pane like an exit.

## 0.17.15

- A native pane whose session is gone and cannot be restored (for example the host restarted
  while it ran an agent older than 0.1.36, so no restore record exists) now offers "Open a new
  session with the same name" instead of only asking to close the panel. Nothing reopens until
  the button is pressed; the pane keeps its place and tags and saves the new session. The
  reconnecting note no longer lingers on such a pane.

## 0.17.14

- A pane whose session vanished because its host restarted now comes back on its own: the
  agent (0.1.36) records each native session's name, size and working directory with the
  host's boot identity, and after a reboot reopens it as a fresh shell under the same id,
  name and directory, with a notice that earlier programs were not restored. Saved tmux panes
  whose tmux server is gone reopen as native sessions of the same name instead of tmux, and a
  tmux id reused by a new server no longer captures a saved pane. Within the same boot a
  missing session still fails rather than being replaced.
- Show when the browser has lost the server: host cards turn grey and unknown under a
  "server connection lost" notice instead of looking online with a frozen clock, panes are
  covered with a reconnecting overlay that refuses keys visibly, the event stream reconnects
  with backoff instead of only on tab focus, and a ping detects half-open terminal sockets.
- Fix English text in the Korean interface: commit details and the view tabs had keys in
  neither catalogue, terminal notices kept the language the page loaded in, server errors
  reached panes untranslated, and there was no localized error page. A shared appearance
  record no longer switches other devices' language unless it actually changed.
- macOS hosts report real CPU use and APFS disk use instead of load per core and the root
  snapshot's Used column.

## 0.17.13

- Organizations can have teams (PodoKit 1.7.3). An administrator turns them on in Settings
  once Organizations is on; they start off, seeded by a migration. Better Auth moves to
  1.7.12 across the API, web and desktop.
- Update server dependencies with published security fixes: nodemailer 10.2.1, the MCP SDK
  1.32.0 and its HTTP stack (proxy-addr, qs, hono, ip-address, fast-uri), brace-expansion and
  SvelteKit's devalue 5.9.3. Package test suites move to Vitest 4 and Vite 8.
- Ship only the API's runtime dependencies in the API image. Bun installed optional peer
  dependencies that other workspaces resolve (Vitest, Svelte, SvelteKit, Electron), which
  put the web, UI and desktop toolchains in the image: its `node_modules` drops from 304 MB
  to 155 MB and the image from 625 MB to 426 MB.
- The desktop app runs on Electron 44.9.3 (Chromium 152.0.7977.167, Node 24.22.0), picking up
  the Chromium security fixes released on the 44 line since 44.2.0.
- Bring the readiness and end-to-end specs in line with the settings dialog that replaced the
  hosts and settings pages, and stop VM specs failing on a poll that lands during teardown.

## 0.17.12

- Preview Markdown as rendered content or source, and open PDF, audio and more text formats.
  Select multiple files and folders for deletion or download, and follow transfers in one
  compact summary instead of accumulating notifications.
- Hide repository-specific controls when Git discovery finds no repository, distinguish
  loading and errors, and prevent stale file reads from replacing the selected file.
- Agent 0.1.35 decodes Git's quoted Unicode paths and rename headers correctly. Existing
  stored patches display readable paths while preserving file selection and change counts.

## 0.17.11

- Run the server, CI and development images on Bun 1.4.4. It fixes a Brotli decoder
  out-of-bounds write (oven-sh/bun#46352) reachable from `fetch()` responses with
  `Content-Encoding: br`, `node:zlib` and `DecompressionStream`. The desktop app's local
  services run on the same Bun.
- Staple notarized macOS apps with retries, and send Intel release runners' ticket lookups
  over TCP, so a dropped Apple CloudKit connection no longer fails the release.
- Show what a pane's temporary-terminal warning means on hover, keyboard focus or tap.
- Delete a host synchronized from another desktop while that desktop is offline.
- Relay image responses from server hosts to the desktop decoded, so previews render.

## 0.17.9

- Choose each terminal tag's text color separately from its background, or restore automatic
  black/white contrast. Saved layouts, detached windows and mobile retain the selected colors.
- Quit the desktop without waiting for the web server's request-drain timeout. Local API and web
  services stop concurrently, repeated quit requests wait for cleanup, and native sessions survive.
- Agent 0.1.34 renames sessions owned by older compatible helpers without restarting their programs.
  Updated agent and CLI clients share the names; an idle older helper upgrades automatically on
  the next connection, while running sessions and newer helpers stay in place.

## 0.17.8

- Agent 0.1.33 lets you rename the actual session from a terminal pane while preserving its running programs,
  connection and history. Other windows learn the updated name through the session identity;
  personal display names and colored tags remain separate.
- Manage sessions across all accessible hosts from the account or pane menu. Search and select
  native or existing tmux sessions to rename them, or confirm termination to clean up sessions
  without an open pane. The same dialog works on the web and desktop, including narrow screens.
- Address existing tmux sessions by their stable IDs when renaming, ending or reconnecting them,
  so a session that reuses an old name is not selected in its place. Older agents and native
  session helpers return an update notice without stopping running programs.

## 0.17.7

- Agent 0.1.32 keeps Unicode application window titles out of native terminal screens. Coding clients'
  title updates no longer print unexpected text in the input row or move its cursor.
- Add personal pane display names and up to six tags with custom names and colors. The
  device and original session name stay visible, and editing the display preserves the
  terminal connection and running program. Saved layouts and detached windows retain it.
- Start desktop SQLite services without loading PostgreSQL's `pg` package or downloading
  runtime dependencies. This fixes first-launch migration failures in installed apps.

## 0.17.6

- Keep terminal programs running without tmux. Agent 0.1.30 adds native persistent sessions on
  macOS, Linux and Windows: a detached helper owns the terminals, so closing a pane, quitting the
  desktop, restarting the agent or deploying the server leaves the programs running, and viewers
  reattach by session ID. Existing tmux sessions and layouts keep using tmux, and the session
  picker lists both even under the same name. Several viewers share one size, with a smaller
  viewer panning its own viewport. Over SSH, `pdmux-agent session new|list|attach|history|terminate`
  reaches the same sessions. Native sessions do not survive a reboot. See `docs/NATIVE-SESSIONS.md`.
- Open Settings as one dialog on the web and the desktop, with tabs on the left and Save, OK and
  Cancel at the bottom, over the dashboard instead of on separate pages. Old settings links open
  the same dialog. The desktop shows an avatar menu: Sign in opens the server's web login in the
  default browser, and local terminals work without signing in. Settings gain a Terminal tab for
  font, size, line height, palette and cursor, read from the fonts installed on the viewing device.
- Reopen a terminal pane when its host comes back. A pane that ended while its machine powered off
  or rebooted opens again once the host is reachable, without a reload, and each host's panes show
  that host's connection state.
- Build desktop installers only for releases and requested manual runs. Pull requests and pushes
  test native terminals on Linux, macOS and Windows without packaging installers.
- Power, create and delete the virtual machines behind hosts, starting with Proxmox VE (server
  only). An administrator connects a provider in Settings → VM providers with its address and an
  API token; the rest starts at the platform's defaults. Every pane on a machine — in every
  browser, and in a terminal opened in its own window — shows its state and the change in flight,
  and offers sleep (the default stop), wake, restart and shut down. **Add host → Create a VM**
  clones a template that enrolls itself on first boot. Deleting a machine asks for its name and
  leaves the provider's backups and backup, replication and HA settings alone. MCP tokens get
  `vm_status`, `vm_power`, `vm_create` and `vm_delete`. See `docs/VM-PROVIDERS.md`.
- Update the PodoKit foundation to 1.6.6. A stopping API closes agent, terminal and desktop bridge
  connections and the fleet event stream at once, so agents, dashboards and desktops reconnect to
  the next instance instead of holding the old one until its shutdown timeout (`SHUTDOWN_TIMEOUT`,
  30 seconds). The web app's cross-site form check moved into its request hooks, so `/api` requests
  from clients that send no `Origin` header reach the API's own authentication.
- Keep the agent's own settings out of what it starts for users. Agent 0.1.31's terminal shells,
  the tmux server it starts and git hooks no longer inherit `PDMUX_TOKEN`, `PDMUX_CONFIG`,
  `PDMUX_STATE_DIR`, `PDMUX_RESTART`, `PDMUX_DESKTOP_AGENT` or the agent's other `PDMUX_*`
  variables. A tmux server started by an older agent keeps them until it restarts.
- Give a tmux window its own `window-size` back when the last pdmux viewer of its session leaves.
  The agent keeps `largest` only while pdmux viewers are attached, so a smaller ssh client resizes
  the window again afterwards instead of seeing part of it.
- Name the desktop's default local host after the platform and a short profile ID, such as
  `Mac 1A2B`, instead of the computer name, which often contains a person's name and is shared
  with the web workspace. A host still named by an earlier default, including the 0.17.5 computer
  name, is renamed once; custom names are kept. Rename the host in the dashboard to choose a name.
- Keep the desktop's local agent starting when renaming its host fails. The old name stays and the
  rename is tried again at the next launch.
- Reuse the desktop agent's token when its connection is retried while the token is still valid.
  A token that has to be replaced is revoked, and stale desktop runtime tokens are cleaned up.
- Explain desktop update installation failures. A failed pre-update backup says so and leaves
  PDMux running; a failure after the local runtime stopped offers to restart PDMux instead of
  suggesting a connection check.
- Validate the bodies the desktop forwards to server settings with the server's own schemas, and
  refuse invalid ones before any request.
- Tell a terminal pane when its host has no connected agent. The pane says so once per outage and
  again when it reconnects, and the offline host no longer makes other panes show a reconnecting
  state.
- Run the clean-runner verification of desktop installers on releases again; it was skipped since
  0.17.1. Retry Apple notarization ticket checks through CloudKit connection losses on a longer
  schedule, during signing and verification.
- Keep a commit's subject readable next to long branch names. Ref chips in the commit graph take
  at most a quarter of the row and end in an ellipsis, the checked-out branch last, with the full
  name in a tooltip; on a 390px phone a 30-character branch had left the subject 39px wide.
- Keep commit subjects readable in a narrow dock. In the default 420px dock with the branch panel
  open, the author, date and sha left every subject 0px wide. On a wide screen they now make way in
  that order as the commit list narrows, each row's tooltip still lists them, and the subject keeps
  at least 120px.
- Give the host column the same 16px margin on both sides wherever the scrollbar is not 11px wide.
  The column measures the scrollbar it reserves instead of assuming macOS Chrome's width; on Linux
  Chromium the right margin had been 15px. Overlay scrollbars get the full margin too.

## 0.17.5

- Update the PodoKit foundation to 1.6.5. The audit log names a deleted user by id and email on
  `user.delete`, when an administrator removes the account, and on `account.delete`, when a user
  deletes their own; a deletion that needs email confirmation is recorded by the confirming request.
- Show update checking and no-update results, ask before downloading, display download percentage
  and bytes, and offer restart after completion. Postponed updates stay pending until confirmed.
- Name the desktop's default local host after the system computer name, including when shared
  with the web. Migrate legacy default names while preserving custom names and existing terminals.
- Fix macOS update installation being cancelled by close-to-tray. Complete the backup, allow
  window closure and stop the local runtime before handing off installation; show preparation
  failures instead of leaving the install action silent.
- Keep a shared tmux session at the size of its largest viewer. Agent 0.1.29 sets
  `window-size largest` on the attached session's current window, so a compact dashboard pane no
  longer shrinks a full-size terminal and fills it with dots. Global tmux options and other windows
  are left alone; tmux 2.9 or later applies the policy, and older tmux attaches as before.

## 0.17.4

- Update the PodoKit foundation to 1.6.4. `ADMIN_EMAILS` makes an account an administrator only when the
  address is proven: `admin:bootstrap`, an administrator creating the account, or a sign-in that verifies
  the email. An email and password sign-up with such an address is refused, and a production API refuses
  to start with a placeholder or invalid entry. The audit log records `auth.signup` for every new account
  and names the user on `auth.logout`. A deployment now starts the new API and web beside the old ones and
  stops the old ones once the new ones are healthy, so a rollout no longer takes the site offline.
- A desktop database created by 0.17.2 or 0.17.3 lacked the user ban columns that server code shared
  with the desktop reads, such as for MCP user tokens; it worked only because SQLite read the missing
  names as text. The desktop now declares them, and its next start adds them to such a database.

## 0.17.3

- Recover browser and desktop terminals after server upgrades without a page reload. Retain pane
  targets through offline-host retries, confirm terminal readiness before reporting reconnection,
  and keep desktop sign-in state through temporary server failures while bounding stalled handshakes.
- Update the PodoKit foundation to 1.6.3. A desktop app sign-in is recorded as `auth.login`, with
  `/electron/token` in `metadata.method`: the audit log now recognises a sign-in by the new session
  it creates, on any endpoint, so sign-ins through an application's own Better Auth plugin are no
  longer missed. Sign-ups, impersonation, switching between sessions and password or two-factor
  changes are still not recorded as sign-ins.
- Collapsing the sidebar on the dashboard no longer hides it on the hosts, settings, CLI access and
  account pages, where its Dashboard button is the way back to the dashboard.

## 0.17.2

- Desktop builds omit the web administration and enrolment screens. The account menu keeps local
  preferences, backups and optional server connection controls, while web administration is unchanged.
- Start the bundled local agent on first launch and open a default terminal in pane #1 without
  signing in. Agent 0.1.28 adds native Windows PowerShell terminals through ConPTY alongside macOS
  and Linux support, and initializes Windows terminals as UTF-8.
- Keep API, web, migration, agent and backup subprocesses hidden on Windows, including automatic
  recovery after a child process exits, so background services do not open command windows.
- Put a Dashboard button in the sidebar toolbar on every product page and remove duplicate
  breadcrumbs. Desktop common host settings have separate Local and Server tabs; server settings
  become available after connection and update only the selected server workspace.

- Saving a layout or editing hosts no longer waits behind other users' writes. Desktop sync and the
  writes it compares against were one queue for the whole server; they now wait only for the same
  workspace's host writes and the same user's preference writes. A theme or language change on the
  desktop also waits for a running sync, which could otherwise overwrite it.
- Listing hosts while a desktop sync was running could put an older copy of a desktop-owned host's
  settings back over the synced one. Refreshing the cached host view now writes only that view.

## 0.17.1

- Sign and notarize the macOS application and agent 0.1.27 with Developer ID. Staple the app and
  DMG tickets and generate update checksums and blockmaps from the final notarized files.
- Reuse one canonical signed agent artifact across all installers, server images and release
  downloads while preserving reproducible source verification. Existing self-signed desktop
  installations require one manual DMG replacement; user data and backup-before-update are preserved.
- The desktop app runs local-first as PDMux. It opens a local profile without signing in, on its own
  SQLite store, and can sign in to a server (Electron PKCE, the session kept in the operating
  system's secure storage) to sync hosts and preferences; signing out keeps the server's host list
  as a read-only cache. The web app can operate local hosts through the running desktop app over
  `/desktop/bridge/ws`. Installers bundle the agent for their own platform and verify the other
  platforms' agents against this release's checksums before caching them.
- Update the PodoKit foundation to 1.6.2. The audit log records every sign-in as `auth.login`, not
  only email and password ones: a social provider, a passkey or any other enabled method too, with
  the method in `metadata.method` and the social provider in `metadata.provider`. A two-factor
  sign-in is recorded once, when the second factor completes it. Failed requests are no longer
  recorded as completed actions, so a wrong password no longer appears as `auth.login` and a refused
  ban no longer appears as `user.ban`.
- Listing an organization's members with a filter or an offset that matches no member returns an
  empty page instead of a server error.
- Deleting a host while the dashboard was refreshing its host list could leave the terminal pane
  pointed at that host on screen and in the saved layout. The pane now always becomes an empty cell
  and the saved layout drops it.

## 0.17.0

- Update the PodoKit foundation to 1.6.0, then 1.6.1. The MCP switch moves to the admin Settings
  page's new Application tab, and the `/account/mcp-enabled` route is gone. Authenticator apps and
  passkey prompts show the site name instead of "Better Auth" for new enrolments. The audit log records
  unless `AUDIT_LOG_ENABLED=false` or the admin toggle turns it off. The light theme marks the page
  with a `light` class from the first paint, so `@pdmux/ui` follows the chosen theme on a dark
  operating system.
- The API image lists its migrations in `dist/migrations/migrations.json`, and the API refuses to
  start without that list; `bun run --cwd apps/api migrate:list` prints them. The desktop shell
  selects its providers with `DATABASE_PROVIDER`, `CACHE_PROVIDER`, `OBJECT_STORAGE_PROVIDER`,
  `EVENTS_PROVIDER`, and `JOBS_PROVIDER` instead of the `PDMUX_*` variables.
- The self-host Caddyfile sends each upstream one `X-Forwarded-For` entry, the client address Caddy
  resolved. Sessions, audit entries and rejected agents keep the client's address when Caddy trusts a
  proxy in front of it, instead of recording that proxy. `docs/OPERATIONS.md` §1-3 describes the chain.
- A deployment profile no longer sets `CONNECTION_IDLE_TIMEOUT`: `podo deploy` (PodoKit 1.6.0 or
  later) derives it and `API_IDLE_TIMEOUT` as `0` from the transfer route's `APP_PROXY_TIMEOUTS`
  entry. The `/api` proxy turns Bun's fetch idle timeout off for that route itself, so the web image
  and the desktop shell no longer set `BUN_CONFIG_HTTP_IDLE_TIMEOUT`.
- pdmux's TypeORM pool takes its size from `PDMUX_DB_POOL_MAX` (default 10, the previous implicit
  cap), so a deployment profile can list it in `dependencies.postgres.appPools` and
  `podo deploy doctor` and `plan` count it in the PostgreSQL connection budget.
- On a phone, the Git tab shows the commit panel even for an account that never opened the dock on a
  desktop, and the refs column stacks above the commit list instead of leaving it no width. The
  commit dock header wraps to a second row, so rescan, check remote, refs and detach stay reachable
  in a narrow dock.

## 0.16.0

- Update the PodoKit foundation to 1.5.0. Request limits count a signed-in user's sessions against one
  budget. The API resolves a caller's address once, from `TRUSTED_PROXY_HOPS` and
  `TRUSTED_PROXY_HEADER`, for sessions, audit entries, request limits and pdmux's agent and MCP
  records; these replace `RATE_LIMIT_TRUSTED_PROXY_HOPS` and `RATE_LIMIT_PROXY_HEADER`, and the API
  refuses to start while the old names are set. The account page lists every session, "Sign out
  other sessions" signs out all of them, and the admin tables' search box keeps its width on a phone.
- File transfers have a request budget of their own, 6,000 requests a minute per caller, so a large
  upload no longer draws on the general request limit.
- The web server runs without an idle timeout (`CONNECTION_IDLE_TIMEOUT=0`), because file transfers
  have no proxy deadline; a deployment profile sets it in `runtimeConfig`. A transfer commit that
  waits more than ten seconds no longer fails.
- Removing a finished transfer while another transfer on the same host commits no longer fails after
  35 seconds.
- The API starts while Redis is down: its maintenance job schedules go through a supervised producer
  connection, enqueues fail at once with 503 until Redis answers, and every reconnect applies the
  schedules again.
- After an event bus interruption, such as a Redis restart, the dashboard reloads its hosts and their
  trends without a page reload.
- An upload that gets 429 or 503 waits for `Retry-After` (at least one second, doubling up to a minute)
  and resumes from the agent's offset instead of pausing; six refusals in a row pause it. While it
  waits, the transfer row shows "Waiting to retry" with the seconds left.
- The admin users page filters by role and status together on the server and offers Active.

## 0.15.0

- Update the PodoKit foundation to 1.4.2. Queries on PodoKit's Bun SQL and Better Auth pools and
  Redis commands are bounded (`DB_QUERY_TIMEOUT_MS`, `REDIS_COMMAND_TIMEOUT_MS`), so a stalled
  server answers 503 instead of hanging those requests; the Redis events transport resubscribes
  after a Redis restart; `HEAD` requests to public `GET` routes answer like `GET`; proxied
  responses and stored objects up to 2 MiB keep their `Content-Length`; and the admin session
  list is indexed. PostgreSQL migrations run one transaction per migration so indexes can be
  built concurrently. A refused, reset or shut-down database connection on PodoKit's pools
  answers 503 `DATABASE_UNAVAILABLE` instead of 500, and while the API is down a protected page
  answers with a plain 503 page instead of the framework's default. The web server's calls to the
  API give up after `BACKEND_TIMEOUT_MS` (2 seconds), and its `/api` proxy answers 503
  `BACKEND_UNAVAILABLE` or 504 `BACKEND_TIMEOUT` with the standard error envelope when the API is
  unreachable or sends no response headers within `BACKEND_PROXY_TIMEOUT_MS` (30 seconds); file
  transfer requests keep waiting for the agent's own deadlines. The web image's healthcheck
  probes the web server's own `GET /healthz`, so an API outage no longer marks the web container
  unhealthy. With the OIDC provider turned off, its discovery documents answer 404.
- `migrate:all` runs the source in development and the compiled bundle in a production image, so
  setting up a development database no longer needs a build. On a new database `migration:run`
  stops with a message naming `migrate:all` instead of failing on Better Auth's missing `session`
  table.
- Keep pdmux's proxy header names and the public installer path in the application-owned
  `proxy-headers.ts` and `public-paths.ts`, so PodoKit updates leave the managed lists unchanged.
- Keep the API running when an agent's heartbeat or repository report cannot be stored. During a
  database outage the first such frame ended the process; it is now dropped and the agent stays
  connected.
- Start the API while PostgreSQL is unreachable and connect pdmux's database in the background
  through PodoKit's connection supervision. Until it connects, database routes answer 503
  `DATABASE_UNAVAILABLE`, agent and terminal upgrades are refused with 503, and readiness reports
  `pdmux-schema`. A stopped or stalled database now answers 503 within `DB_QUERY_TIMEOUT_MS`
  instead of 500 or a request that never ends.

## 0.14.0

- Update the PodoKit foundation to 1.2.0. Admin users, sessions, and audit pages page on the
  server; event streams require a signed-in user and scope events by topic and audience; stored
  objects stream with validators; database pools and readiness checks are bounded and
  configurable; and the development containers have memory limits.
- Select PodoKit's provider modules at startup, so one build serves the server (PostgreSQL,
  Redis, S3-compatible storage, BullMQ) and the desktop edition (SQLite, in-process cache and
  events, local files) with PodoKit's own implementations.
- Fan host change notices out through the events provider on their own bus topic. The fleet event
  stream still re-checks the session and scope before telling a browser that its hosts changed.
- Relax the Better Auth account identity schema for Better Auth 1.7.3 and later: the issuer
  compatibility trigger and index are removed and `(providerId, accountId)` is unique again.

## 0.13.1

- Replace the default browser icon with a terminal and split-pane mark for pdmux, and keep
  the asset owned across PodoKit updates.

## 0.13.0

Includes agent 0.1.26. Existing systemd installations need the tmux-preservation drop-in described in
[the operations guide](docs/OPERATIONS.md); agent updates do not rewrite existing units.

- Preserve LF line endings in native build checkouts, including the agent's embedded schema and
  published checksum metadata. Windows packages now use the same agent bytes as Linux and macOS.
- Keep tmux sessions alive when a systemd-managed agent restarts. A tmux server started by a `session`
  terminal lives in the agent's cgroup, so the default `KillMode=control-group` ended it — and every
  program inside — on each remote update or package-manager service restart, after which an empty
  session reappeared under the same name. The installer now writes `KillMode=process`. Updates do not
  rewrite an existing unit; see the operations guide for the in-place drop-in.
- Add resumable folder uploads and ZIP64 downloads with empty-directory preservation, conflict
  review, bounded chunks, progress, and shared browser/desktop transfer controls.
- Refresh Git dock snapshots after returning to a visible panel while keeping navigation stable.
- Refresh host cards through scoped server-sent events, retaining polling during outages.
- Route embedded desktop HTTP and WebSocket traffic through one loopback origin so agent
  installation, MCP onboarding, terminals, and session URLs work in local mode.
- Preserve ZIP byte ranges through response middleware and verify authenticated folder uploads,
  empty directories, pause/resume, and downloads against the real host agent.
- Fix SQLite audit and authentication-setting writes, and package a usable native tray icon.
- Accept Electron's SHA-256 certificate fingerprint encoding when matching remote HTTPS pins.
- Preserve partial native downloads before Chromium shutdown and resume the missing bytes after restart.
- Add platform-specific installation guides, including app-specific macOS quarantine removal,
  and native Windows/Linux installer, backup, folder IPC, and data-preservation checks.
- Keep local packaging unpublished even when callers repeat the no-publish option.
- Clear Cloudflare tunnel connections before deleting the dedicated tunnel.

## 0.12.3

- Fix certificate extraction arguments in the macOS release verifier and exercise the same native
  extraction path before merging pull requests. Keep certificate pinning mandatory for releases.
- Include the desktop startup and stable signing improvements prepared for 0.12.2 below.

## 0.12.2 (not published)

Publication was blocked by the certificate-verification gate; the tag is retained unchanged.

- Fix the desktop startup import of the CommonJS updater under Electron's Node ESM loader.
- Emit a CommonJS preload so the desktop bridge works without disabling renderer sandboxing.
- Sign macOS Intel and Apple Silicon packages with a stable app-specific self-signed certificate,
  including the embedded Bun executable, while preserving immutable downloadable host-agent bytes.
- Restrict the production identity to release-tag jobs and verify final DMG/ZIP artifacts on separate
  machines without imported signing credentials. Reject missing or changed release identities.
- Add native packaged-app login, SQLite backup, and restart/data-preservation checks to the release gate.
- Document free macOS signing, per-app first-launch security exceptions, and one-time installation
  over unsigned legacy releases. Self-signing does not provide Apple Developer ID or notarization.

## 0.12.1

- Restore pane-header click-to-zoom and click-again-to-restore while keeping terminal body clicks
  focused on input. Preserve the original split, pane positions, and mounted terminals.
- Embed every PostgreSQL migration directly in the API bundles. This fixes the `0.12.0` image's
  silent migration-discovery failure when upgrading existing server installations.
- Refuse API and worker startup with pending migrations and include the application schema in
  readiness checks. Preserve historical migration identities and keep SQLite migration behavior unchanged.
- Gate builds on complete migration registration and releases on final-image discovery plus
  PostgreSQL fresh-install, legacy-upgrade, rollback, data-preservation, and idempotency tests.
- Test final API images on native AMD64 and ARM64 runners before merging, without publishing a release.

## 0.12.0

- **pdmux now ships as a native desktop application for macOS, Windows, and Linux.** The local
  profile embeds the API, web application, Bun runtime, and current host agents, while SQLite,
  in-process cache, local jobs and events, and filesystem object storage remove the PostgreSQL,
  Redis, and S3 service requirements.
- **Desktop state is managed as one recoverable application unit.** The shell owns service startup
  and bounded restart, single-instance and close-to-tray behavior, pre-update and manual SQLite
  backups, localized controls, secure external navigation, and optional remote-server mode with
  certificate pinning.
- **Tagged releases carry native installers and working update metadata.** Intel and Apple Silicon
  macOS builds, Windows x64, and Linux x64 are built on native GitHub runners; their installers,
  update channel files, and checksums are attached only after the existing image and agent release
  gates pass.

## 0.11.5

- **Idle terminal WebSockets now survive the server heartbeat sweep.** Elysia passes Bun's raw
  socket directly to `pong` callbacks at runtime, so the transport normalizes raw sockets and
  wrappers before marking a connection alive instead of looking up `undefined` and closing the
  terminal with `1006 ping timeout` after about one minute.
- **The real Bun WebSocket adapter is covered by control ping/pong regressions.** Agent and terminal
  callbacks must now report the same stable socket identity used by open, message, and close.

## 0.11.4

- **Authenticated dashboard routes no longer load Zod through the complete protocol package.**
  The browser terminal relay now uses a small dependency-free parser that is parity-tested against
  the canonical server schema, avoiding the Bun 1.4 bundler defect that returned 500 after login.
- **The production smoke test now imports the final terminal relay chunk before a release can be
  published.** This reproduces lazy authenticated-route failures without requiring production
  credentials and prevents a successful Vite build from hiding a broken adapter bundle.

## 0.11.3

- **The production installer route no longer pulls the complete protocol schema graph into its
  server bundle.** It imports pure SemVer helpers through a dedicated package subpath, avoiding a
  Bun 1.4 bundler defect that could emit a missing Zod namespace and return 500 from `/install.sh`.
  The installer is also explicitly public, so a temporary API outage cannot turn it into a 503.
- **CI now starts the final SvelteKit adapter output and requests `/install.sh`.** A successful Vite
  build is no longer enough: releases fail before publication if a lazy production route cannot be
  evaluated by Bun.

## 0.11.2

- **Production startup now uses the validated runtime environment when selecting the logger.**
  Bun can replace direct `process.env.NODE_ENV` reads while bundling; the previous production
  image therefore selected the development-only `pino-pretty` transport and exited at startup.
  The logger now reads the runtime `AppEnv`, with a regression test that keeps the pretty transport
  disabled in production bundles.

## 0.11.1

- **Existing installations can upgrade safely to Better Auth 1.7.** Before the generated schema
  migration runs, the API image now backfills the required account issuer from an explicit provider
  map, validates credential ownership and identity collisions, and creates the required compound
  identity index in one PostgreSQL transaction. A compatibility trigger protects supported account
  writes from the old API release while the new containers roll out.
- **Ambiguous identities fail closed.** Microsoft accounts need a verified `oid` and exact issuer,
  while unknown providers need deployment-specific trusted data; the migration rolls back with an
  actionable error instead of guessing from email or another mutable field. The operations guide now
  documents the image-pull upgrade sequence and this manual boundary.

## 0.11.0

- **The API now runs directly on Bun 1.4 and Elysia.** The NestJS and Node runtime layers
  have been removed while the product's 60 HTTP routes, two WebSocket gateways, audit
  events, authentication policies, OpenAPI contract, MCP surface, and host-agent protocol
  remain covered by their existing contracts and replacement tests.
- **The web application remains SvelteKit and now builds and runs on Bun.** The official
  Bun adapter produces the self-hosted server, while Caddy owns production HTTP and the
  exact `/agent/ws` and `/terminal/ws` upgrade routes. The browser-facing product shell and
  account flows are unchanged.
- **The generated foundation is updated to PodoKit 1.0.2.** Product-specific Dockerfiles,
  the relocated account loader, and release automation are explicitly application-owned so
  future toolkit updates cannot silently replace them.
- **Releases are multi-architecture again.** Native amd64 and arm64 image builds are joined
  into one GHCR manifest, and each GitHub Release carries all four agent binaries plus
  `SHA256SUMS` and `manifest.json`. The workflow verifies that both image architectures and
  the standalone assets contain identical agent bytes. Agent 0.1.23 accompanies this release.

## 0.10.0

- **The file explorer is a table now.** Every row wears the icon of its file type — folders,
  and per-language marks for the forty-odd kinds the fleet actually holds — and the listing has a
  column header that sorts by name, size, modified time or mode, with a draggable edge on each
  number column. Sorting is `@pdmux/core`'s, so this panel and the admin tables cannot disagree
  about what a second click does; directories stay first in every direction, because a descending
  click that scattered folders reads as the sort being broken. The header lives inside the scroll
  box so it cannot fall a scrollbar's width out of step with its own values, and no column can
  squeeze the name below the width at which a listing stops being one — the failure a dock at its
  260 px minimum used to invite.
- **A listing says what the host did not tell it.** A modified time or a mode of `0` means a stat
  failed, or the agent predates the field, and the column now shows that rather than a date in 1970.
  Column widths and the chosen sort last for the visit and are deliberately not stored: that
  document is shared across a person's devices, and a width chosen on a phone has no business
  arriving on a desktop.
- **A host reports each entry's permission bits.** `fsEntry.mode` carries the low nine bits the
  kernel already decided; nothing enforces them. An agent older than the field simply omits it and
  the column reads `—`, so no host has to be updated for the rest of this to work.
- The icons are [vscode-icons](https://github.com/vscode-icons/vscode-icons) under CC BY-SA 4.0,
  vendored unmodified. See `THIRD-PARTY-NOTICES.md`.

## 0.9.1

- **A pane survives its agent restarting.** An agent going away used to end every pane on that
  host — right about the PTY ids it held, wrong about the work, because the default target is a
  multiplexer session that outlives the agent and the browser's own socket never dropped. The
  pane simply froze until the page was reloaded. Panes now wait instead, refusing input while
  they do, and are re-opened with the frame they were opened with the moment an agent attaches;
  a session reattaches with its scrollback. A `shell` target cannot be resumed and gets a fresh
  one rather than a dead pane. Two minutes without an agent and they end the way they always
  did — a pane waiting forever is the worse failure.

## 0.9.0

- **A flick keeps travelling.** Matching the finger is the right answer for placing the view and
  the wrong one for travelling — an hour of a coding agent's transcript is an hour of dragging —
  so a release with speed on it now flings: velocity is measured over the last moves and decays
  after the release, feeding the same notch machinery the drag uses. Flicks compound within 300ms,
  a finger down stops it, and it is bounded three ways rather than trusted, because nothing ever
  reports how far a notch actually moved the program.
- **Notches leave at a hand's rate, and wait for the pane to answer.** A fling emitting one per
  frame put about ninety reports a second on the wire; no mouse spins that fast, and a program is
  free to fold such a burst into a single scroll — one coding agent's TUI does, which is why the
  same gesture worked on the pane beside it and not on that one. Worse, sending ahead of a program
  that reads input on its own render loop builds a backlog, which arrives later as scrolling
  nobody asked for. So one notch is outstanding at a time: the next goes when the pane repaints —
  the only acknowledgement a terminal offers — or after a ceiling, and the queue is bounded in
  time rather than in count. The wait applies only where something can answer; moving the
  terminal's own viewport produces no output, and waiting there would throttle a pane that is
  working fine.
- **A drag asks the multiplexer instead of typing at the program.** On a pane whose program is not
  holding the mouse, the wheel's cursor-key fallback does not scroll anything — the multiplexer
  forwards keys to whatever runs inside it, so an arrow meant as a scroll walks a coding agent's
  prompt history. Such a drag now asks for the multiplexer's own scroll mode, and the program is
  handed nothing. A full-screen program in a plain pane is unaffected: it is the program, and the
  keys still reach it.
- **A pane says what a gesture did, and whether it could.** `?gesture=1` draws one line over each
  pane — which buffer, whether the program holds the mouse, where the gesture went, what is queued
  behind it and how long the pane took to repaint. A phone has no console, and those three routes
  are invisible from anywhere else. The transport gets a line of its own whether or not the flag
  is on: a suspended tab drops what is sent while it reconnects, and until now the only notice of
  that was written into a buffer the multiplexer immediately painted over.

## 0.8.1

- **A drag is scaled to whoever answers the wheel.** Reported from an iPhone once the gesture
  worked at all: it scrolled far too slowly. One notch per three rows of travel tracks the finger
  exactly while the terminal answers — its cursor keys and its own viewport both move three lines
  per notch — but a program holding the mouse decides for itself and moves less, so three rows
  bought a fraction of a screen. The notch is one row while mouse reporting is on and three rows
  otherwise, asked per move because a program turns reporting on and off as it runs. The fling cap
  is now twelve rows of travel rather than a notch count, so the ceiling means the same thing on
  both scales.

## 0.8.0

- **A finger reaches what the wheel reaches.** Reported from an iPhone: a pane running a
  coding agent would not scroll, so the progress had to be read on a desktop. Everything
  that scrolls a pane is now one path — a drag, the ⇞/⇟ buttons and `scrollPages()` all
  dispatch a wheel event and let the terminal route it, because which of three answers is
  right (a mouse report for a program that asked for one, cursor keys for a buffer with no
  scrollback, or its own viewport) is only knowable at that instant and only the terminal
  knows it. The drag used to hand-roll the middle answer and stand down whenever the program
  held the pointer, which is precisely the state a full-screen agent TUI is in — so a phone
  had no gesture at all on the panes this product exists to watch. The surface declares
  `touch-action: pan-x pinch-zoom` so the engine cannot claim the vertical axis and make the
  gesture uncancellable; pinch-zoom and the browser's own back swipe stay.
- **The output sheet says what it cannot hold.** A sheet with one screen in it, a sheet still
  fetching and a sheet whose fetch was refused were the same picture, and in the worst case it
  said "nothing has been printed yet" about a pane that had printed for hours. Each state now
  has its own line, including the one that matters most: when a full-screen program owns the
  pane, the multiplexer kept nothing above its screen either, so the note points at the
  program rather than at a history nobody has. An empty answer is reported as an answer and a
  refusal as a refusal.
- **The whole capture, not the first two windows.** The walk stopped as soon as a window came
  back with fewer lines than the rows it asked for — which `-J` makes routine, since joining
  wrapped rows is the point of that flag. It now walks to `#{history_size}`, the number the
  multiplexer itself keeps: measured against a live pane, 814 lines where it used to stop near
  400. A window asked for past the top returns the visible screen rather than nothing, so a
  window that repeats the newest one ends the walk.
- **A pane comes back when the tab does.** A phone freezes a backgrounded tab, timers
  included, so a socket that died overnight stayed down well past the screen coming back and
  the pane showed its last frame — indistinguishable from a session that stopped. Returning to
  the tab now cancels the pending backoff and reconnects immediately, and the keyboard sensor
  re-measures at the same moment, so a shell suspended with the keyboard open no longer stays
  short.

## 0.7.0

- **A host's files, in the dock beside its commits.** The panel lists the home
  directory of the account the agent runs as, reads a file into the same viewer the
  git blobs use, and shares the dock column with the commit graph so an operator can
  watch a build and read the tree it is building at once. It is not a new power:
  whoever can reach it can already open a terminal on that host as that account and
  `cat` anything it reaches, which is exactly why an MCP credential cannot — the
  gateway enumerates tools rather than proxying REST, so a token with no terminal
  gains nothing from a new route.
- **The fence is a handle, not a check.** The agent opens `os.OpenRoot($HOME)` once per
  request and resolves every name through it, so `..`, an absolute path and a symlink
  leaving the tree are impossible rather than rejected — and there is no path-validation
  code, because validation is code that can be wrong. A path that escapes is refused
  rather than reinterpreted: the obvious normalisation folds `../escaped.txt` into
  `escaped.txt`, which on the write path created a real file and reported success.
  The price is recorded too — an absolute symlink target is refused even when it points
  back inside the home, so such links are listed and marked rather than silently broken.
- **Downloads belong to the browser, and resume for free.** Transfers are addressed by
  byte offset, so a resumed download is the same request as a first one and an abandoned
  one leaves nothing on the host — no session, no open handle, nothing to reap. The page
  is given a `Range`-capable URL rather than bytes, because routing a file through the
  app means holding it in memory to make a blob URL, which fails on exactly the large
  files the feature is for. Progress, cancel and the downloads shelf are then the
  browser's, which does them well.
- **Uploading, and deleting that asks first.** Files arrive by toolbar picker or by drag
  from Finder or Explorer, sliced on the way through so a two-gigabyte upload is never
  two gigabytes of server memory. A new file is created `0600`. A non-empty directory is
  refused unless the caller says `recursive`, because "delete this folder" and "delete
  this folder and the four thousand things in it" are different sentences and the screen
  can only ask the second honestly if the first cannot quietly do it. A symlink is
  unlinked as a link rather than followed. The confirmation names what goes: a count is
  not a question. Neither the audit entry nor the answer frames carry any content — an
  upload is the surface most likely to hold a secret.
- **Writing is a different axis from git's read-only stance, not an exception to it.**
  git is read-only here because those checkouts are somebody's work in progress; this is
  a person handling files in their own home. `ARCHITECTURE.md` §4-1 says so, because read
  together without it the two rules look like a contradiction.
- **A file is read by colour.** Directory, code, data, prose, image, archive — the roles
  map onto the six code-highlighting tokens the blob view already defines for light and
  dark, rather than a second palette to keep contrast-correct. The path bar shows the
  full path with every segment clickable, and pasting what `pwd` printed navigates there.
- **A truncated file no longer renders off its own panel.** The blob view's truncation
  note was a third grid item, so it was auto-placed into the line-number column and its
  sentence sized that track — measured at 268px of line numbers beside 140px of code.
  It was always wrong in the commit dock; the file explorer is where somebody finally
  looked.
- Agent 0.1.21 carries all of it. An older agent ignores the new frames, so the server
  reads the `files` capability first and the panel says the host cannot answer rather
  than waiting out a timeout.

## 0.6.0

- **A host card folds to its header, and stays folded.** A fleet that grows past a
  screenful spends the left column on machines nobody is watching, so each card now has
  a chevron and the fold is remembered per host on the server — the same row the widget
  switches already use, so it follows the operator to another device rather than living
  in one browser. Collapsing is deliberately not a widget: `CARD_WIDGETS` is the render
  order, the settings popover's switch list and the key set of `CardPrefs` all at once,
  and a fourth entry there would have grown a bogus switch and widened a type every
  consumer destructures. The agent-update row survives a fold, because folding is
  decluttering and not muting — a rarely-watched host is exactly the one whose agent
  goes stale unnoticed, and that row is the only place it says so.
- **A pane's scrollback is reachable whatever is running in it.** Reported as one pane
  scrolling with the wheel and another not, both running a coding agent under the same
  multiplexer. Neither was misbehaving: a program that turns on mouse tracking makes the
  terminal encode the wheel as a report for it and skip its own scrollback and cursor-key
  fallbacks outright, so from there the gesture means whatever that program decides. The
  pane that worked, worked *because* the wheel reached it — claiming the plain wheel
  would have fixed one by breaking the other, and taken the mouse from every full-screen
  program that uses it for menus or selection. So the plain wheel is untouched and Shift
  is the escape hatch, the way terminal emulators have settled this for years. On a
  multiplexer pane there is no local history to move, so a header control asks tmux for
  its own copy-mode and from there the ordinary wheel scrolls anything. The output sheet
  is backed by the same history instead of only the visible screen. The program in the
  pane is never sent a key: every alternative ended in typing into a live session, either
  a prefix the operator may have rebound or a PageUp the measured programs ignore.
- **A card says how much the machine is paging.** Swap sits under memory rather than at
  the end of the row, because it answers the question the line above it just raised, and
  it carries its own threshold — a shared 80% rule leaves a host that is already paging
  looking black, while lowering the general one turns healthy long-lived servers red and
  teaches people to ignore the colour. A host with swap turned off reports `0%`, not a
  dash: it answered, and a dash has to keep meaning nobody looked.
- **The agent finds binaries the way panes always have.** `exec` consulted `PATH` alone
  while a pane's multiplexer is resolved through the prefixes a service manager omits, so
  the same agent could run tmux for a terminal and report it missing for a command —
  measured on a Mac whose panes were attached to tmux sessions at that moment. launchd
  passes neither homebrew prefix; systemd drops what a user installed under their home.
  Agent 0.1.17 carries this, and macOS hosts need it before the new scroll control can
  reach tmux at all.

## 0.5.1

- **A terminal no longer dies just because nobody typed in it.** The browser's terminal
  socket carries every pane for one host and had no keepalive at all, while the agent's
  socket has been pinged every thirty seconds for as long as it has existed. A pane that
  is merely QUIET — one waiting on a coding agent's reply — sends nothing, and a CDN
  drops an idle WebSocket at around a hundred seconds. Measured on a live deployment: a
  socket closed on its own with code 1006, no close frame, after 125 seconds. The next
  keystroke then paid a reconnect that had to reattach every pane on that host, which
  from the chair is indistinguishable from a terminal that has simply gone slow. Both
  gateways now ping on the same interval and drop what stops answering.
- **A host stops paying for a usage reading it already has.** The coding-CLI budget
  gauge prefers what a CLI already wrote to disk and keeps spawning the CLI as a last
  resort. That last resort had quietly become the only resort — one vendor moved its
  state into a database and stopped writing the file, and a separate fix had made the
  spawn reliable enough to succeed every time. The result was a ~134 MB process started
  every sixty seconds, forever, to re-buy a number that moves on five-hour and weekly
  scales; on two hosts it stretched a heartbeat to between 2 and 10 seconds, all night.
  An answer is now served for fifteen minutes and an empty one backs off, so the cost
  falls from sixty spawns an hour to four, with nothing lost that a gauge could show.
- **When a terminal does feel slow, there is now something to read.** The agent times
  every socket write and every pane's wait for the shared send lock, and summarises them
  with its goroutine count, heap, open and cumulative pane counts and the host's load
  average. It says so out loud when a write, a lock wait, a collector or a whole pass
  crosses its threshold, and the server records each terminal socket's lifetime and
  close code. That is enough to tell "the agent is stalled" from "the server stopped
  reading" from "the host itself is paging" — three things that had been guessed at.
  The summary keeps quiet while it agrees with the baseline, so an ordinary day costs
  a line an hour rather than a hundred and twenty.

## 0.5.0

- **A commit's detail is three faces again — Commit, Changes and File tree — and each
  answers a different question.** The Commit face states who wrote it and what it
  touched, and a file row toggles its patch open underneath. The Changes face puts the
  changed files as a tree beside the chosen file's patch. The File tree face lists the
  **whole repository at that commit** and shows a file's **contents** rather than a
  patch — including files the commit never touched. An earlier build had folded these
  into two, on research that turned out to describe an older release of the tool being
  matched.
- **Reading a repository still writes nothing to it.** `ls-tree` joins the read-only
  whitelist on the same argument that let `ls-remote` in and keeps `fetch` out: it
  reads the object database and changes no ref, no index and no working tree —
  verified against a real checkout by hashing every file under `.git` before and
  after. Requires agent **0.1.11**; an older agent leaves the File tree face saying so
  rather than spinning.
- **Nothing is fetched until it is asked for.** Opening a commit costs its patch,
  opening the File tree face costs the listing, and opening a file costs that file.
  The browser caches all of it behind a ten-minute TTL and an eight-megabyte budget
  and drops the lot when the view closes. On the server the listing is stored per
  commit and pruned with it, while file CONTENTS never reach the object store at all —
  they are unbounded, one per path, and read once, so they live in a sixty-second
  buffer that spans the agent's answer and the browser's request.
- **A file's contents are syntax-highlighted**, chosen by extension rather than
  guessed from content, and that highlighting is the only markup that reaches the
  page: the source is escaped on the way through, and a file with no grammar takes the
  same escaping path.
- **The commit detail keeps one height and one shape.** Identity is pinned above a
  scrolling body instead of scrolling away with it, a long message folds to five
  lines, and switching faces no longer arrives with somebody else's file already open.
- Fixes: the phone's bottom navigation no longer appears on desktop (a stylesheet name
  collision), the commit list keeps its width when the branch panel opens, and a
  file's horizontal scrollbar sits on the pane rather than at the bottom of the file.

## 0.4.0

- **An AI CLI can now drive the whole fleet, not one machine.** Alongside the existing
  host key there is an **account token**, issued on the new **Coding CLI access** screen, at
  one of three permission levels — read-only, operate (register a host, mint its install
  command, update an agent, run commands) or admin (delete a host, roll an update across
  several). It expires, it is revocable, and every change it makes is in the audit log.
  Neither credential can create another credential; that line is the one worth reading
  twice, because a credential that could mint credentials turns one leak into a foothold
  that revoking the original does not close.
- **What a token may be granted is capped by what its owner may do, and that is
  recomputed on every authentication.** A token freezes the scope it was minted in; the
  person's standing in that scope is not frozen with it, so somebody removed from an
  organization stops carrying fleet-wide power within seconds rather than at expiry. A
  demotion weakens a token rather than revoking it — losing authority is often transient.
- **Two switches, because they answer different questions.** `mcpEnabled` is
  installation-wide and defaults ON so existing host keys keep working; the per-fleet
  `mcpUserTokens` decides whether that fleet accepts fleet-wide credentials at all and
  defaults OFF, because a capability with this blast radius must not arrive with an
  upgrade.
- **Destructive MCP tools describe before they act.** Without `confirm` they return what
  they would destroy and change nothing; `host_install_command` is gated only when a live
  enrollment code would be retired, and `run_command` is not gated at all, because a
  confirmation on every call is a rubber stamp a model learns to pass.
- **The sidebar says when an agent is behind, and updating starts there.** The mark
  appears only on hosts that have somewhere to go, says so in words rather than colour
  alone, and draws a different silhouette for each state. Pressing it opens a
  confirmation — no request is sent until you agree — and a job already in flight is not
  a button, so a second one cannot be started.
- **Fixed: a read-only host key could mint an enrollment code.** Minting retires the
  host's live code and yields an agent token that outlives the key that produced it, so
  it now needs a read-write key and the same confirmation the fleet surface always had.
  Host-mode MCP calls are audited too; they were not before.
- **Fixed: an echoed keystroke waited for the output coalescing window.** A remote
  terminal has no local echo, so a typed character only appears after a round trip —
  measured at ~55 ms on a real deployment — and the agent added the full flush interval
  on top of that while buffering a byte with nothing to coalesce it with. The first chunk
  after a quiet moment now goes out immediately; bursts still collapse into one frame per
  interval.
- **Fixed: Korean and every other multi-byte character typed as `____` inside tmux.** An
  agent started by launchd or systemd inherits no locale at all, so panes ran in the C
  locale and tmux, which reads exactly those variables to decide whether its client can
  render UTF-8, replaced each byte with an underscore. Panes now get an `LC_CTYPE` when
  the operator supplied none.
- **Fixed: the fleet-token list never showed a row.** It paged from zero against a
  one-based table, so the screen reported "no tokens yet" however many existed.
- **Fixed: a failed bookkeeping write could take the API down.** Recording that a
  credential was used was fire-and-forget with no rejection handler, and node's default
  for an unhandled rejection is to terminate.
- **`/mcp` has its own rate-limit bucket.** It shared the installation's, so a busy agent
  could push the dashboard into 429s.
- **A self-host compose file ships with the repository**, so the published images can be
  run without reading the source.

## 0.3.1

- **Published images are multi-architecture.** `ghcr.io/podosoft-dev/pdmux-{api,web}` now carry both
  `linux/amd64` and `linux/arm64`, so an Apple Silicon machine or a Graviton instance pulls a native
  image instead of failing with `no matching manifest`. The two are built on native runners and joined
  into one manifest list; the release job also verifies that both architectures' web images carry
  **byte-identical agent binaries**, since an agent checks its update against a sha256 the server
  hands out and a version number that meant different bytes on different servers would be worthless.

## 0.3.0

The first public release, and the first release whose number this file records — the tag line had
moved ahead of `version` in `package.json` (which is what the API reports to an agent), and 0.3.1
closes that gap. Everything below describes the product as of this release.

A self-hosted dashboard for operating several development machines from one
screen, with authentication, organisations, the audit log and the admin screens built on
[PodoKit](https://github.com/podosoft-dev/podokit).

### Product

- **Host registry** — hosts and services are added, edited, deleted, reordered and disabled from the
  screen. They are data belonging to an organisation rather than constants in a deployment script,
  and every change is recorded in the audit log.
- **The agent (a push model)** — `pdmux-agent`, installed on a host, opens an **outbound connection**
  to the server. Laptops, on-premises boxes and other clouds take part unchanged, with no inbound
  ports, no SSH key distribution, no tunnel and no VPN.
- **One-line install** — `curl -fsSL <origin>/install.sh | sh -s -- --code pdmxe_…`. The agent is a
  **static Go binary**, so the target machine needs no runtime and no compiler, and pdmux serves the
  binary and its checksums itself. The installer is rendered per request and **bakes its own origin
  and the sha256 of every artifact into the body** — it can be read before being piped, and there is
  no switch that turns checksums off. What rides on that line is a **single-use, 15-minute enrollment
  code**, not a long-lived token, and the code-for-token exchange happens **inside the binary**, so
  the token never passes through argv or a temporary file. The response that creates the host carries
  the code, so registration is a single operation.
- **Replacing the agent from the dashboard** — swap in a new build without logging into the host.
  There is one failure to defend against ("installing a build that cannot reach the server"), so the
  ordering is the design: the candidate is **actually executed before the swap** to confirm a
  handshake, the swap is `link`+`rename` (no window where the path points at nothing), and afterwards
  a **probation marker** makes it restore its own `.bak` if it cannot connect within the grace
  period. Restarting is `exit(0)`, so no extra privileges are needed, and a host with no supervisor is
  refused outright (`NO_RESTART_SOURCE`). A batch rollout **will not start** without a canary already
  running that build, and stops at three concurrent or two failures.
- **Terminal panel** — tabs or 2/4/9 splits, paging, zoom, swapping places by dragging the header, and
  retargeting (an existing session, a new session, a plain shell). Sessions survive a dropped
  connection, and the surface is **same-origin xterm.js**, so copying and key handling need no
  workarounds.
- **Resource trends** — current CPU/memory/disk and their recent trend on the card. A failed
  measurement shows as unknown rather than 0, and only the intervals past a threshold take colour.
- **Agent token budgets** — how much a coding agent running on the host has left, shown
  provider-neutrally. An unsupported window is not drawn at all, and a window that has already reset
  is discarded.
- **Read-only commit graph** — read the commit graph, branches and uncommitted work; clicking a commit
  fetches its patch then. The collector **does not fetch, gc or checkout** (not touching a working
  checkout is the premise).
- **Per-user personalisation** — split arrangements, card widgets and the default screen are stored on
  the account and open the same way on another device.
- **Degraded states are shown** — facts like no git, no multiplexer or a restricted PTY mode travel on
  the heartbeat and appear on the card.
- **Usable on phones and tablets** — a narrow screen (≤900 px) shows **one region at a time**, chosen
  from a bottom tab bar (servers / terminals / git). Switching is a visibility change, so sessions and
  scrollback stay alive, and each switch enters history so **Android's Back returns to the previous
  tab**. One terminal pane uses the whole screen **without disturbing the stored desktop split**, a
  tap raises the keyboard, and **Esc, Tab, Ctrl and the arrows — absent from a soft keyboard — are
  sent by a helper bar**. When the keyboard appears, the shell shrinks against `visualViewport` and
  the tab bar moves aside so the terminal is not covered. Controls are 44 px, inputs 16 px (blocking
  iOS auto-zoom), and widths down to **320 px** are guaranteed. **Korean, Japanese and Chinese input**
  is composed in the bottom input line and only the finished line is sent — a mobile IME cannot be
  trusted inside the terminal's hidden textarea (observed on a real device: `ㅎ ㅏ ㄴ`), so composition
  is received in a normal input field. On browsers that announce composition, the adapter also blocks
  the intermediate events.

### Packages (usable from other projects)

- `@pdmux/protocol` — the agent↔server contract (zod). **Additions only**, with the top-level key set
  frozen by a test.
- `@pdmux/core` — framework-free logic (terminal grid state, gauges, sparkline geometry, commit lane
  placement).
- `@pdmux/ui` — 15 Svelte 5 components. Data as props, behaviour as callbacks, strings injected — not
  bound to the app.

### Releases and versions

- **The agent ships as a static Go binary.** The target machine needs no language runtime and no
  compiler. `npm run build:agent` produces all four (linux·darwin × amd64·arm64) at once into
  `apps/web/static/agent/<version>/`, and the web image serves it verbatim — no object store, no
  second hostname, no credentials. The root `npm run build` **does not call** this script (CI machines
  have no Go toolchain, and there is no reason to turn a change that never touched the agent red).
- **There are two versions, and they deliberately move apart.** pdmux itself uses the repository
  SemVer (the root `package.json`) and the agent has its own
  (`agent/internal/cli/version.go`), which is raised only when `agent/**` or `packages/protocol/**`
  changes. This stops a web-only release from painting every host "needs update" and handing them a
  **byte-identical binary**.
- A release ships `manifest.json` (version, per-platform sha256, byte counts) together with
  `SHA256SUMS` (in `sha256sum -c` format, so a person can verify it by hand). Builds are reproducible
  — `-trimpath` removes the build machine's paths and `-buildvcs=false` removes the commit id and the
  repository's dirty flag, so identical sources give an identical sha256 (if editing one line of the
  README changed the agent's hash, every host would re-download the same bytes).
- CI enforces two things. It fails if the agent or the contract changed while `AgentVersion` did not,
  and it fails if the built linux/amd64 binary's `--version` differs from the version in
  `manifest.json`. The second is not a hypothetical — while `AgentVersion` was a `const`, the linker's
  `-X` **silently did nothing**.
- A running pdmux shows its version **under the account menu** and tells agents about it as
  `welcome.serverVersion` (advisory — not a gate).

The full rules (what moves which number, what `PROTOCOL_VERSION`, `MIN_SUPPORTED_AGENT` and its `-0`
do, and the two CI checks): [`docs/VERSIONING.md`](docs/VERSIONING.md).

#### Agent release history

Recorded separately because it moves independently of the repository version.

| Agent | What it was |
|---|---|
| **0.1.7** | A correction, not a feature. Eight commits had changed the agent's non-test source since 0.1.6 was published without the version moving, so the committed `SHA256SUMS` described a binary nobody was serving and two hosts running byte-different builds both read `current` on the dashboard — the verdict compares version strings. ⚠ **0.1.6's committed checksums do not match what a build of that source produces**, and that entry is left as the record of what was built at the time rather than rewritten to claim bytes that were never published under it. The CI gate that should have caught this ran on pull requests only, and this repository commits directly to main; it now runs on both. |
| **0.1.1** | The build that first exercised the remote-update path on two real hosts. 0.1.0 → 0.1.1 took **under 10 seconds** from `restarting` to `done`, the host was never shown offline during it, and a host holding 20 tmux sessions kept all of them. A **downgrade attempted on the same host was refused with `NOT_NEWER`**, leaving both the installed binary and the `.bak` untouched. |
| **0.1.0** | The first agent rewritten in Go. The `script(1)` fallback and the "cannot resize on macOS" limitation disappeared here (`creack/pty`). |

### Verification

- **393 unit tests** (protocol 26 · core 69 · ui 49 · api 81 · agent 140 · web 28), all passing.
- Mobile e2e — **17 tests** in a separate Playwright project (Blink by default; WebKit is opt-in with
  `PDMUX_WEBKIT=1`). Two layout regressions (a 0 px terminal, and the desktop grid surviving on a
  phone) are locked down with measured values.
- Playwright e2e — every pdmux spec passes (including a real PTY round trip and rendering a commit
  patch); 149 in the whole suite.
- Requirement traceability: **all 203 TCs ✅**, with zero errors from the checker.
- The generalisation audit passes — none of the original tool's proper nouns are in the source.

### Known limitations

- Terminal relaying assumes a single process (multiple replicas would need a Redis hop in front of
  `sendToHost`).
- Remote update's **probation marker only protects hosts whose installed binary already knows how to
  read the marker.** The **first update** away from a build predating that feature is protected by
  "verify before swapping" alone — which is why there are two gates.
- `sha256` only stops **a corrupted or swapped static object**; it does not stop a compromised pdmux
  (the side declaring the hash and the side serving the bytes are the same server). A signature was
  left out rather than half-done, and adding one later is an addition.
- Putting a **browser-oriented authentication gateway** (an identity-aware proxy) in front means **the
  agent cannot dial that public name** — give the agent paths a bypass or service-token policy, or use
  a private address ([`docs/OPERATIONS.md`](docs/OPERATIONS.md) §2-2).
- Repositories are identified by their path string, so moving a checkout rebuilds the detail cache
  (not a correctness problem).
- The dashboard refreshes by polling (the server already publishes SSE, so switching is follow-up
  work).
- Automated testing on the iOS engine (WebKit) is opt-in — running it needs about twenty system
  libraries, and above all **no headless engine can produce a soft keyboard**. That part is covered by
  a procedure a person follows on a real device. Firefox Android is checked manually because
  Playwright offers no mobile emulation for it.
- Foldable cover screens (~280 px) are best-effort. The guaranteed floor is 320 px.
- **On a phone, composed characters (Korean, Japanese, Chinese) are line-at-a-time** — typing them one
  character at a time into the terminal, and entering them one character at a time into a full-screen
  TUI, are not supported. iOS reports no composition signal whatsoever (confirmed in a real-device
  log), so receiving composition in an input line is the only reliable approach. The evidence and the
  alternatives considered: [`docs/IME_INPUT.md`](docs/IME_INPUT.md).
