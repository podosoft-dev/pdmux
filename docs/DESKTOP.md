# Desktop application

The desktop edition packages the existing PDMux API and web build inside a thin Electron lifecycle
shell. It does not maintain a second frontend or a desktop-only copy of product services.

## Runtime profile

The server and desktop editions share capability boundaries while selecting different providers:

| Capability | Server default | Desktop default |
|---|---|---|
| Database | PostgreSQL | SQLite in the Electron user-data directory |
| Cache and rate-limit counters | Redis | bounded in-process memory |
| Object storage | S3-compatible storage | path-confined local files |
| Events | Redis pub/sub | in-process event transport |
| Jobs | BullMQ and a worker process | in-process job runner |

The desktop process starts a bundled Bun runtime three times in order: database migration, API, and
SvelteKit server. API and web ports are dynamically allocated on `127.0.0.1`; they are never bound to
the LAN. A third loopback port is the window's single origin: the shell forwards HTTP to SvelteKit
and only `/agent/ws` and `/terminal/ws` upgrades to the API. It validates the incoming Host and
replaces forwarded authority headers. This keeps installer URLs, MCP, cookies and terminal
connections on the same HTTP origin even with SvelteKit adapters that no longer accept `ORIGIN`.
The API receives explicit provider settings, so it does not probe or connect to Redis, S3,
or PostgreSQL. A persistent random authentication secret is stored with user-only file permissions.
On Windows, runtime processes and backup helpers run with hidden consoles, including automatic
recovery after a child exits. The app's terminal sessions remain inside the dashboard.

Quit checkpoints native downloads before stopping the local agent. The gateway then closes
incoming connections and stops the web and API processes concurrently. The desktop web server
aborts open responses immediately and exits after adapter shutdown; server deployments retain
their normal request-drain policy. Repeated quit requests wait for the same cleanup. Detached
native session helpers and their shell programs remain running for reconnection on the next launch.

These three processes use Bun's `--no-install`: an installation never downloads npm
packages during startup. The desktop API build replaces the server-only PostgreSQL
authentication pool before module loading, so the SQLite migration and API can start
offline without an ancestor `node_modules` directory or an installation cache.

SQLite stores PodoKit authentication tables, module settings and audit entries alongside pdmux's
TypeORM entities. PostgreSQL JSON, timestamp, and array entity metadata is translated by one SQLite
driver adapter, keeping repository and service code shared. SQLite has one connection, and the adapter
lets a transaction have it from its beginning to its end while other queries wait for their turn, as if
each had a connection of its own; code inside a transaction uses only the manager it is given. A
transaction still open when the code that began it is done with it is rolled back. Settings, jobs and the
sign-in library write to the same file through connections of their own. SQLite lets one of them write at a
time; a write that meets another is asked again on a timer for up to five seconds, never by SQLite's own
busy timeout, which would stop the whole server for as long. Raw SQL writes bind JSON strings and
ISO timestamps explicitly, including audit metadata and runtime authentication settings.
Desktop startup is idempotent: Better
Auth migrations and application schema synchronization can run again after an interrupted update.

Provider selection changes configuration and future reads/writes only. It never moves or deletes
data from another provider. Export or migration between a server installation and a desktop profile
must therefore be an explicit operation.

## Local workspace and optional server connection

A normal first launch opens the dashboard without sign-up or a password. The native shell
passes a one-launch capability to the local API over a private pipe and installs an HttpOnly
session in its own browser session. The capability is never exposed to web content, URLs or
command-line arguments. An existing local profile is reused; multiple profiles require a one-time
native profile selection. Ordinary web servers do not accept this bootstrap path.

Choose **Sign in** from the avatar menu, or **Settings → Server connection** for a self-hosted
origin, to connect one HTTPS server/account/workspace at a time. Authentication uses the system browser and PKCE; a manual authorization code supports
platforms where a deep link cannot reopen the app. Cloud credentials are kept out of the renderer
and protected with the OS credential store. Without a secure store, the session is memory-only.

Open **Settings** with the gear at the bottom of the rail (on a phone, from the account menu in the
head of the home tab) to manage the app in one window. Since the 2026-12 redesign the window holds
settings only: the left vertical tabs select General, Terminal, Fleet settings (host defaults), Coding CLI
access, AI programs, Connections, and, in the desktop app, Server connection and Advanced; the selected
content appears on the right. Hosts are not a tab any more: they are the **Hosts** page of the shell
(`/hosts`, with an edit panel beside it on wide screens), and the old `?preferences=hosts` link leads to
that page. Close the window to return to the existing screen. The browser edition uses the same settings
entry and window. See the [feature profile](#desktop-feature-profile-and-the-first-local-terminal) for
save/cancel behavior.

**Fleet settings** separates **Local settings** from **Server settings**. Local settings
configure hosts owned by the desktop and exclude server integrations. The server settings become
available after login and read and write the selected server workspace directly, with the
server's existing permissions. Changing one target does not overwrite the other's configuration.
Disconnecting disables server settings while local settings remain available. The browser edition
continues to configure its own server fleet.

Connecting shares all current and future local hosts with that server. While the desktop is
signed in, its [server link](#server-link) keeps this computer reachable from the web after the
app quits, for as long as the computer is on and its user is logged in. Other hosts the desktop
shares are operated through the running app; closing to the tray keeps it running.
A single outbound WSS connection carries bounded, cancellable host operations. No LAN listener
or inbound desktop port is opened. Hosts keep their original agent connection and credentials.
The original backend remains responsible for agent configuration and update verification.

Host settings, service definitions, Git scan roots, dashboard layouts, widget preferences,
language and theme synchronize. Unrelated changes merge automatically, and so do two edits of one layout
([below](#whose-layouts-and-which-side)). Other concurrent changes appear
in **Synchronization conflicts** for a local/server choice; first-connection backups preserve the
original workspace. Agent credentials, global server authentication/provider secrets, files,
terminal output and running sessions are not automatically replicated. Explicit file transfers
stream on demand. Cloud session and workspace access are checked again while relaying.

Deleting a synchronized host is a metadata operation: it does not require the original desktop
to be online. The desktop submits the deletion through authenticated synchronization and removes
its local mirror only after the server confirms it. Permission failures, outages, and conflicts
preserve the local entry. An offline owner receives the deletion when it next synchronizes, so
reconnecting does not restore the old host. The web server can also remove its mirror directly.

In an organization whose hosts a person may not manage, their desktop shows the same hosts as the web, with the same
rights, and this computer is not put there. It stays usable in the app, and **Settings → Server connection** says why it
is not shared. The server decides: a synchronization refuses each host change of that person by itself (`refused`
names the keys) and answers the rest. A computer that became a host there earlier stays one, and what is changed on it
waits until the person may manage hosts; taken out there by an administrator, it stays in the app, its panes still open its terminals, and once the person may
manage hosts the app asks whether to share it again, as a new host. When a person who may manage hosts was signed out while it
was taken out, their app removes it at the next sign-in, and asks only if it was changed there meanwhile; card settings that
were not sent yet are dropped, and never hold up the rest of a synchronization. Nothing of that is kept between synchronizations, so new rights count at the
next one. A server of 0.34.0 refuses the whole call instead, and the app asks it again without the host changes.

A sync waits for host writes in its workspace and for the same user's preference writes, and those
writes wait for it, so none lands between its comparison and its update unseen. Other users and
workspaces never wait for it. This lock lives in the API process, so a server must run one API
process per database, which the agent registry already requires.

Signing out stops synchronization and the relay, while local hosts remain usable, and the app then
shows [this computer only](#before-and-after-sign-in). Connection state and cached data are separated by
server, account and workspace. This is metadata synchronization, not a PostgreSQL-to-SQLite database copy.
The legacy pinned `remote` mode below remains supported for existing configurations.

Temporary server failures, including gateway 502/503 and rate limits, keep the cloud session and
the synchronization retry loop. The desktop reconnects the bridge and reopens terminal targets
after the server and its agents return, without reloading the window. A bridge or terminal
handshake that stalls is bounded to 15 seconds. Session rejection (401/403), workspace changes,
and signing out end the sign-in. Persistent multiplexer sessions can reattach;
an ephemeral plain shell cannot preserve its process across a disconnect.

When a process of the local runtime ends by itself, the app starts the runtime again (three attempts in a row,
after 1, 2 and 4 seconds; they count anew once the runtime has run for five minutes) and loads the window at its new address. That never waits for the server: a
saved sign-in reconnects in the background, as at launch. Nor does it wait for the local agent, which is started after
the window is open. A step that fails on the way is logged and does not stop the next one. One start runs at a time: a
second request joins it, and a start waits for the stop before it. A process that ends while the runtime is starting
again counts as one more attempt. After the third the app stops what is left of the runtime, opens no address any
more, and a dialog says how the runtime ended last and offers **Try again** or **Quit**. It brings the window out of
the tray, and until it is answered nothing starts the runtime, the local agent included. Quitting also ends a start or a database migration under way, and nothing starts
after it.

### A terminal or a repository in a window of its own

**Open in a new window** of a pane, a session, a workflow session or the Git panel opens a second window of the
app (`apps/desktop/src/app-windows.ts`). Only the two pages made for it get one, `/terminal` and `/git/<host>/<repository>`.
Every other address of the app gets none, because the same address also serves the API and files of a host. HTTPS
addresses outside the app open in the browser, and no link leads a window to another address.

Such a window has the first one's guards and may write the clipboard, list the installed fonts and read the terminal
settings. Signing in, settings, notices and file transfers belong to the first window: a page here that leads to another
page of the app opens it there, and its own window closes. It uses the terminal settings of the moment it was opened.

It moves with a runtime that was started again. Signing out, a sign-in the server ended, and choosing another account or
workspace close the windows about hosts of the server; those about this computer stay. Only the local API hears of a
sign-in the server ended, so the app asks it every 5 seconds while such a window is open. In remote mode every
host is the server's, and the windows close when the first one shows the sign-in page. Closing a window ends its
connection and not its session, and closing the first window to the tray leaves the others open. Without `closeToTray`
they close with it.

### Before and after sign-in

What the app shows follows one question: is it signed in to its server? `GET /desktop/status` answers it
as `signedIn`, which is not `connected`.

| | Signed in | Signed out |
|---|---|---|
| Hosts | This computer's and the server's | This computer's |
| While the server cannot be reached | The server's hosts stay, offline, as last seen | Nothing changes |
| Layouts | The account's, synchronized | A set of their own, kept on this computer |

- **A server that is away is not a sign-out.** No network, a deploy, a gateway's 502/503 and a rate
  limit leave the app signed in, also when it is started without a network.
- **The sign-in ends** when the person signs out, when the server refuses the session (401 or 403), the session
  is another account's or another server answers at the address, and when the app starts without a saved sign-in it can use
  (none saved, or the system's secret store cannot open it). The state is stored, so it is the same after a
  restart. `signInEnded` is true when it was not the person who ended it.
- **Choosing another workspace in the app is not a sign-out.** The connection is paused while the server
  switches, and the hosts stay offline meanwhile. A switch the server could not answer goes back to the
  workspace it was in and is retried, also after the app was closed in between.
- **Nor is a workspace the server changed by itself**: a change it carried out after the app gave up waiting, or a
  person who was taken out of the workspace. The next synchronization finds it and sends nothing, `GET /desktop/status`
  says `workspaceLeft`, and the app connects to the workspace the server names within about ten seconds. The
  terminals and windows of the one it left close, as after a switch, and its hosts are not listed until then, also after a restart:
  `x-pdmux-connection` is empty, and every pane on them stays and says that its host is in another workspace.
- **Signed out, a server host is nowhere**: not in the list, its detail and its other routes (404
  `HOST_NOT_FOUND`), terminals or MCP. Its open terminals close and its notices leave the feed. Nothing is
  deleted: signing in again shows the same hosts under the same ids.
- **The signed-out layouts** start, the first time they are needed, as the account's layouts without the
  panes of server hosts. From then on the two sets are separate, and a change to one never reaches the
  other or the server; a person who deletes every signed-out layout does not get the account's again. An app that never
  had a server account has one set, which becomes the signed-out one at its first sign-in. Host card settings are one set.
- **Only a deleted host takes its panes out of a saved layout.** `GET /hosts` names the layout set and the
  connection its list belongs to (`x-pdmux-layout-set`, `x-pdmux-connection`), and neither when the sign-in changed
  while it was read. `GET /prefs` names, for that connection, the hosts of the layouts that are in another workspace
  of the account (`elsewhere`), and the ones it could not find out about (`elsewhere.unsure`). A page drops a pane only
  for a host that was asked about and is on none of these, never because the app signed in or out or moved to another
  workspace or account, also when it was loaded there. A pane that is not saved yet was not asked about, and stays.
- **A layout holds the panes of every workspace of the account.** Hosts are listed for one workspace at a time, so the
  panes of the others stay in place, name their host, and say that it is in another workspace
  (`pdmux.pane.elsewhere`). Synchronization sends such a host as the id its own server knows it by. A layout nobody edited is
  not sent back, and an edit in one workspace keeps the panes and the card settings of the others on both sides. Hosts
  of another server or of another account never leave the computer, not even as an id.
- **The server says which hosts are in another workspace.** A synchronization answers with the same `elsewhere` as the
  server's own `GET /prefs` ([ARCHITECTURE.md](ARCHITECTURE.md) §6), for the workspaces the person is in now. The app keeps the
  last answer while the server is away and asks again after each connect. A host deleted there, or a workspace the person
  left, takes its panes out of the layouts without that workspace being opened. A server from before this answer sends
  nothing: the app then goes by the hosts it has seen itself, and keeps a pane it knows nothing about without saying that
  its host is in another workspace.
- **A layout save names the set it was made on** (`x-pdmux-layout-set`, the `layoutSet` of `GET /prefs`). One
  that arrives after the sign-in changed is refused with 409 `LAYOUT_SET_CHANGED` and stored nowhere.

### Whose layouts, and which side

- **Each person on each server has their own account layouts** on this computer. Somebody else who signs in starts with
  the layouts their server has, and a layout of one person is neither shown nor sent for another. `layoutSet` is
  `account` for the first person and `account:<id>` for any other, so a save that was still waiting when somebody
  else signed in is refused like one of the signed-out set. The sets stay on the computer, at most 12 layouts each.
- **The first sign-in of a computer leaves the account's layouts as they are on the server.** What this computer had
  until then, the layout the app started with or one the person arranged, becomes its signed-out layouts: it is not merged
  into the account and not sent. Only when the account has no layout with a pane does it get this computer's.
- **An update from 0.34.0 or before finds one set for everybody.** It goes to the selected account's person
  only where it fits them: they are the only one who ever synchronized, or the set holds something that only their last
  synchronization left and nothing that only another person's left. Being selected says nothing, because 0.34.0 selected an
  account before its first synchronization. Otherwise the set is nobody's: it is sent to no server, everybody starts with
  their server's layouts, the log says so, and the signed-out layouts start from it without the panes of server hosts.
  The rows themselves stay in the database. An app that went back to 0.34.0 for a while is asked the same question again when somebody
  new signed in there.
- **When the server moved before that update**, 0.34.0 selected its new address and could not synchronize there. An
  address that never synchronized is taken for the new one of the only other address the same user id did
  synchronize at. The set, what both sides last had and the edits since the move go on at the new address. The panes of
  server hosts do not come back: the window of 0.34.0 no longer saw those hosts, took their panes out of the layout and
  saved it before the update. They have to be opened again. When another server answers at the old address later, it is a new one.
- **A server is known by what it says it is** (`server` in `GET /desktop/context`, made from its authentication
  secret and the person's user id, and told only to that person's own sessions, not to an API key). It is a claim and not a proof:
  a server that learned the value can say it too, so the address a person signs in at still has to be one they trust. A server
  without a secret of its own (none set, or the example's placeholder) does not say it. At a new address it keeps its workspaces, hosts and layouts
  here. Another server at a known address is a new one, also when it is a copy with the same accounts but a secret of its
  own. A copy that has the same secret cannot be told apart. After the secret was changed, the server is a new one too.
  A server from before this word is known by its address: at a new one it is a server of its own, which
  synchronizes and starts with the layouts it has. What was not sent to the old address yet stays with that address.
- **What both sides last had decides, not a time.** The two clocks are never compared. A layout changed on one side only is taken from
  that side, also after a workspace switch. Changed on both, it gets both edits, as when two web screens save at once: every added pane stays.
  An edit wins over a deletion.
- **The desktop sends a layout only as the answer to the value the server has**, in a second request of the same
  synchronization. A server whose layout moved in between answers with a conflict, and the next synchronization
  merges again. The edit is stored before it is sent: when the answer is lost and the server already has it, it is
  taken as done and not merged a second time. A server of 0.34.0 or before settles that one moment by the time of the two writes.
- **A layout deleted on the web goes from the desktop** at its next synchronization, in any workspace. The server says that it was
  deleted; a layout the server only does not know (a restored database) stays. One made here and not sent yet is
  sent. A server of 0.34.0 or before says it only in the workspaces the desktop had opened.

An app updated from a version that did not store the state counts as signed in when it holds a saved sign-in it
can use, before its first connect and without a network. Otherwise the server ended the sign-in.

## Terminal preferences

**General** also provides the existing language and app theme controls. Their dashboard toolbar
shortcuts remain available; app theme and terminal palette are separate choices.

Use **Settings → Terminal** to select a font, font size (8–32 px), line height (1–2), terminal
palette, and cursor shape/blinking. The preview updates while editing; Save applies the changes.
On macOS, Windows, and Linux, desktop reads the OS font families through Chromium's Local Font Access API and measures
character widths to list installed fixed-width fonts, including separately installed fonts.
Access is limited to the local application's trusted main frame. **Refresh installed fonts**
reads the inventory again after a font installation. On the web, choose **Load installed fonts**
and grant the browser's font permission. Unsupported browsers and denied access keep the system
font and **Custom font** input available. Custom font accepts an installed family name.
Both web and desktop use fonts on the viewing device; no terminal fonts are bundled or
downloaded from the server, and font inventory is not sent to the server. An unavailable font
falls back to the device's default monospace font. These rendering preferences apply to
local and server terminal views inside this desktop app and persist across application restarts.

Preferences live in `terminal-preferences.json` in the Electron user-data directory, independently
of the runtime's changing loopback ports and server synchronization. Writes validate every value
and replace the file atomically with user-only permissions. An invalid file is reported rather
than silently overwritten. Existing terminal surfaces refit their current connection when their
rendering changes; the session engine and shell are not restarted. Cursor appearance follows the program by default;
choosing a specific shape also enables the device blinking preference.

The profile and tray menus do not expose manual backups or the data directory. **Settings →
Advanced → Open data folder** retains the troubleshooting action. Automatic backups before
migrations, updates, and first server connections remain internal safety measures.

## Notifications

The desktop app shows personal notifications as operating system notifications: a program
waiting for an answer, work that finished, an approval, or a notification a program raised in
a terminal, for local hosts and for the hosts of a connected server. **Settings →
Notifications** chooses them on this device; the app icon carries the count the rail's
attention badge shows. The model, the defaults and the server relay are in
[NOTIFICATIONS.md](NOTIFICATIONS.md).

## Data and backups

The visible application name is **PDMux**. The legacy bundle/executable and user-data directory
retain their stable identifiers; the user-data directory is `pdmux-desktop`: by default,
`~/Library/Application Support/pdmux-desktop` on macOS, `%APPDATA%\pdmux-desktop` on Windows,
and `~/.config/pdmux-desktop` on Linux (or `$XDG_CONFIG_HOME/pdmux-desktop`).
**Settings → Advanced → Open data folder** opens the actual directory. It contains:

```text
desktop.json
terminal-preferences.json
runtime/
  auth.secret
  pdmux.sqlite
  files/
  file-transfers/
  agent-cache/
local-profile.json
cloud-session-<profile hash>.encrypted
backups/
  <UTC timestamp>/
    manifest.json
    pdmux.sqlite
    files/
```

The automatic backup helper checkpoints SQLite, creates a consistent database copy with
`VACUUM INTO`, copies the atomically-written object tree, writes a manifest, and only then
publishes the timestamped generation. Incomplete temporary generations are not treated as
backups. Five generations are retained by default; set `backupRetention` in `desktop.json` to a value
from 1 to 100. A downloaded update uses the same backup gate before installation. Existing databases are also
backed up before startup migrations; starting a new server connection creates a workspace backup.

## Folder transfers

The file explorer shares its transfer controller with the web app. Electron only grants bounded
reads inside a natively selected folder and manages resumable downloads. IPC checks the main-frame
origin; selection tokens do not grant arbitrary path access. Download records live in
`file-transfers/downloads.json` under application data; the embedded API spool is
`runtime/file-transfers`. Temporary transfers are not included in object-storage backups.
The download manager rechecks the authenticated job and immutable ETag before resuming, including
when an embedded loopback port changes, and verifies the archive before publishing the selected
output. See [`FILE-TRANSFERS.md`](FILE-TRANSFERS.md) for limits and expiry.

## Server link

A signed-in desktop installs a second copy of its agent, the server link, as a per-user
background service. It holds its own agent token for this computer's host row, dials the
server's agent endpoint directly and serves the same native sessions as the embedded agent,
so the web and the app show the same terminals. Quitting the app does not stop it. It never
updates itself on the server's request: the app replaces its binary when the app is updated.
No root or administrator rights are needed on any platform.

### The setting

**Settings → Server connection → Keep reachable when the app is closed** is on by default. It
applies at once, like the rest of that tab. Under the switch one line says what it installs (a
background service for this user account; on macOS it appears under Login Items) and one
status line says where it stands:

| Status | Meaning |
|---|---|
| Running and connected | The service runs and the server accepted it |
| Installed, not connected | The service runs but has no accepted connection right now (the server is down, the network is away) |
| Setting up | Signed in, waiting for the first sync to map this computer to its server row |
| Not set up: not shared | The person may not add hosts to this workspace, so there is no row to link |
| Not installed | Signed out with nothing installed, or the service removed itself |
| Still reachable while signed out | The app has no sign-in but the link is installed: the server still reaches this computer. Turning the setting off stops it |
| Off | The setting is off; the server reaches this computer only while the app runs |
| Removed here, the server is told at the next sign-in | The link was removed while the server could not be told (signed out, or the server was down). The next sign-in to that server tells it once |
| Blocked by the server | A fleet manager blocked this computer on the web. Nothing is installed until someone chooses **Allow again** on the host's page and the setting is turned on again (or the app restarts, or signs in again) |
| Not set up, with the reason | The server does not support the link (older server), could not be reached, ended the sign-in, or the service could not be installed |

### Lifecycle

The app reconciles the link at app start, after sign-in once the first sync has mapped the
embedded host to a server row, after a workspace switch, when the setting changes and after an
app update (a different bundled agent binary).

- Signed in and the setting on: when no link is installed for this server, account and
  workspace, the app asks `POST /desktop/link` for a token, writes the link's config and runs
  `pdmux-agent link install`. The config names the server, the token, `role: "link"` and the
  `sessionRoot` the embedded agent uses (asked of the agent with `session root`, so the two
  never disagree). The service is installed with the environment the embedded agent runs in, so
  its PATH, shell and locale are the same.
- An installed link for the same target is kept: no new token at every start (each mint revokes
  the previous one). Only its binary is replaced, in place, when the app's agent changed.
- A link the server revoked removes its own service; the next reconcile asks for one new token.
  If the server answers that this computer is blocked, the app removes anything left, says so
  and does not ask again until the next app start, sign-in or change of the setting.
- ⚠ **Losing the sign-in does not remove the link.** A session the server ended (`401`), one
  that expired while the computer sat unused, or one this system cannot keep (Linux without a
  secret store keeps no sign-in across app starts) must not take the computer off the server:
  that is the failure the link exists to remove, and the server keeps a link past the sign-in
  that made it. At an app start without a sign-in the app leaves an installed link alone, makes
  no request and says the computer is still reachable.
- Signing in again as the same account to the same server keeps the installed link without a
  new token. Signing in as another account or to another server removes the old link before a
  new one is made.
- **A computer keeps one link, of the workspace its app is in.** When the server moves the sign-in to another
  workspace by itself, the app removes the link of the one it left, also when the next one does not take this
  computer, and tells the server in the new workspace. The server ends a link of the same person and computer
  whichever workspace it was made in, and does so too when a new one is made. A server up to 0.35.0 looks only in
  the workspace the sign-in is in, and keeps listing the other one.
- Only these remove the link: signing out in the app, switching the workspace, turning the
  setting off, another account or server signing in, a blocked answer from the server, and the
  link's own removal after the server revoked it. Sign-out and a workspace switch remove the
  service with `link remove` first, then tell the server with `DELETE /desktop/link` while the
  session still works.
- Turning the setting off while signed out removes the service and its config at once and
  remembers that the server still lists the link. The next sign-in to that server and account
  sends `DELETE /desktop/link` once and does not make a new link. The same happens when the
  server could not be reached at sign-out.
- The setting is saved when it changes, also while the local terminal is still starting; the
  app applies it once the embedded agent is ready.

Only the embedded agent's own host is linked, never a host another machine shared into the
local workspace. The token travels only from the server's HTTPS answer, through the app's main
process, into the link's 0600 config: never a command-line argument, a log line, the page or
its IPC, or the local database. The embedded API tells the main process which server row is
this computer, which is not secret.

### Files and services

Each local profile has its own link, named from the profile's directory, so two profiles never
share a service. Its files live beside the embedded agent's config in the app profile
(`runtime/local-agent/<id>/`): `link.json` (the 0600 config with the token),
`pdmux-link-desk-<id>` (the binary copy), `link.state/` (its own state, never the embedded
agent's), `link-desktop.json` (which server row it was made for) and `link-setting.json` (the
setting). The service definition depends on the OS:

| OS | Service | Definition |
|---|---|---|
| Linux | `systemd --user` unit `pdmux-link-desk-<id>.service` (`KillMode=process`, `OOMPolicy=continue`, `Restart=always`) | `~/.config/systemd/user/pdmux-link-desk-<id>.service` |
| macOS | LaunchAgent `dev.pdmux.link.desk-<id>` in the user's `gui/<uid>` domain (`KeepAlive`, `AbandonProcessGroup`) | `~/Library/LaunchAgents/dev.pdmux.link.desk-<id>.plist`, log in `~/Library/Logs/pdmux-link-desk-<id>.log` |
| Windows | start at logon, value `pdmux-link-desk-<id>` of `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, started at once by the installer | the registry value |

`pdmux-agent link status --config <link.json> --name desk-<id> --json` prints `installed`,
`running` and `connected`. Stopping, restarting or removing the service never ends the session
engine or its programs.

What each OS means for availability:

- Linux: a user service runs while the user has a login session. Without lingering
  (`loginctl show-user $USER -p Linger` says `Linger=no`, the default) the user manager and the
  link stop when the user's last session ends and start again at the next login. Programs in
  native sessions keep running unless the system is configured to kill a user's processes at
  logout (`KillUserProcesses`). `loginctl enable-linger` keeps the link running without a login.
- macOS: a LaunchAgent runs while the user is logged in and receives `SIGTERM` at logout.
- Windows: the link starts at logon. Nothing restarts it if it exits; the next logon or the next
  app start does.

To remove it by hand (the app does this itself when it can):

```bash
# Linux
systemctl --user disable --now pdmux-link-desk-<id>.service
rm ~/.config/systemd/user/pdmux-link-desk-<id>.service && systemctl --user daemon-reload
# macOS
launchctl bootout gui/$(id -u)/dev.pdmux.link.desk-<id>
rm ~/Library/LaunchAgents/dev.pdmux.link.desk-<id>.plist
```

```powershell
# Windows
reg delete HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v pdmux-link-desk-<id> /f
Stop-Process -Name pdmux-link-desk-<id>
```

Then delete `link.json`, `pdmux-link-*` and `link.state` from the profile directory. Running
sessions are not affected; they end when their programs exit or with **Terminate**.

## Remote mode

Desktop mode can be used as a secure shell for an existing server instead of starting local
services. Quit pdmux, edit `desktop.json` in the user-data directory, and restart:

```json
{
  "mode": "remote",
  "url": "https://example.com",
  "certificatePins": [
    "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF"
  ],
  "closeToTray": true
}
```

Only HTTPS URLs are accepted. Each pin is the server certificate's SHA-256 fingerprint, with or
without colons. Electron's `sha256/base64` runtime representation is converted to the same SHA-256
bytes before comparison. The configured hostname and one of the pins must both match. Navigation remains on
the application origin; other HTTPS links open in the operating-system browser, while plaintext and
custom-scheme navigation is denied. Changing a certificate requires updating the pin deliberately.

The window opens the configured address and the server chooses its first screen. A local profile
opens on `/terminals` instead, because its bundled server is the same release; a remote server may
be older and have no such route.

## Building installers

Installers are built on their native GitHub-hosted operating systems by
`.github/workflows/desktop.yml`:

- macOS: Intel and Apple Silicon DMG and ZIP;
- Windows: x64 NSIS installer;
- Linux: x64 AppImage and Debian package.

One shared job cross-compiles the five host-agent binaries (native macOS for signed releases, Linux
for PR validation) and hands them to every installer runner as
an `agent-binaries` archive, so every installer uses the same canonical catalog and no installer runner needs Go.
Each installer runner then builds shared packages, the API and the SvelteKit app, copies the current
platform's pinned Bun executable into the application resources, runs desktop tests, and uploads
installers as architecture-specific workflow artifacts. Intel and Apple Silicon packages
run on separate native macOS runners so their embedded Bun executable always matches the target.
Desktop staging builds API/migration entry points together with shared chunks. Only the native
host-agent binary is bundled. The full canonical
manifest and checksums remain unchanged. Other targets download from an exact official release tag
on first use, with size/SHA-256 verification and an atomic cache outside the signed app. Use the
connection page to pre-download targets before going offline. Missing downloads never prevent local
startup. Installer packaging excludes production source maps and unused Electron locales. The native
auth client is bundled without shipping the server SDK and unused database adapters.

Electron and the pinned Bun runtime account for most installed bytes. Measure installed bundle size
separately from compressed installer size and optional downloaded agent caches. Keeping Electron
provides a substantial runtime floor even after duplicate code and unused agent targets are removed.
The workflow uses standard GitHub-hosted runners, whose usage is free and unlimited for public
repositories according to the [GitHub-hosted runners reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners).
Pull requests produce disposable self-signed macOS validation artifacts and unsigned Windows/Linux
artifacts. Never distribute the disposable macOS builds as maintained releases.
Release tags require Developer ID signing and Apple notarization. The `desktop-signing` GitHub
environment permits only `v*` tags. It contains the certificate archive/password, certificate SHA-1,
Developer ID G2 intermediate certificate, team ID, and App Store Connect API key/issuer/key ID.
PR builds use disposable identities without production credentials. Signed manual runs must run on
the release tag and package that exact source. A missing key, unexpected certificate or failed
notarization stops the build.

## Installing on macOS

Step-by-step guides: [macOS](install/macos.md), [Windows](install/windows.md),
[Linux](install/linux.md), and [native builds](install/README.md#build-without-publishing).

Starting with **0.17.1**, official macOS apps and Darwin host agents use Developer ID signatures
and Apple notarization. The app and DMG carry stapled tickets; ZIP updates contain the stapled app.
Gatekeeper can show its normal first-download confirmation, but installation does not require an
unidentified-developer exception, quarantine removal, or a custom trusted certificate.

1. Download the native DMG and `DESKTOP-SHA256SUMS` from the same official GitHub release.
   Compare `shasum -a 256 <downloaded-dmg>` with that file.
2. Quit PDMux from its tray menu, preserve its user-data folder if needed, and copy `pdmux.app` into Applications.
3. Open pdmux normally. Keep `~/Library/Application Support/pdmux-desktop`: it contains your data.

**Unsigned and self-signed versions through 0.17.0 require this manual replacement once.** Their
signing identity cannot authenticate the new Developer ID identity. Later automatic updates retain
signature verification and backup-before-install. Do not re-sign the app or disable Gatekeeper.
Previously published downloads retain their original signatures and checksums.

**Check for updates** opens a checking window, followed by either an up-to-date notice or a
confirmation showing the available version. Downloads start only after confirmation. A separate
progress window displays the percentage and transferred/total bytes, and the Dock or taskbar
also shows progress. Until the total size is known, the indicator is indeterminate. A completed
download offers **Install and restart** or **Later**. Choosing Later keeps the workspace running;
the next manual check reopens the restart confirmation using the staged download. Merely quitting
the app does not install an update. Startup checks remain silent when no update is available.
Concurrent checks share one operation, and failures close the progress window and show a notice.

The updater must finish its backup, allow windows to close and stop file transfers, the embedded
agent and local services before calling `quitAndInstall()`. Squirrel.Mac closes windows before
Electron emits `before-quit`; a close-to-tray handler must not cancel those closes. A failed
backup leaves the running workspace intact, prevents installation and says so; PDMux keeps
running. If stopping the runtime or the installer handoff fails, the local services are already
stopped, so an error dialog offers **Restart PDMux** (the default) or **Quit** instead of the
connection notice used for check and download failures. If an older app hides when installing
an update, quit from its tray menu and reopen it after the staged update is applied, or replace
it with the official DMG.

With the desktop shell, API and web builds available, `bun tools/smoke-macos-update-lifecycle.mjs`
checks the real macOS progress windows and runtime against a disposable profile. It verifies
checking, no-update feedback, download consent, percentage changes, postponement and restart.
It requires a completed backup, stopped API/web/agent processes and a closed window before
installer handoff. Network transfers, native dialog choices and the installer are stubbed in
this probe; signed replacement and relaunch remain the separate native update probe.

For a local artifact on the current operating system:

```bash
bun install
bun run desktop:package
```

This command does not publish anything. Publishing installers, creating a tag, or attaching files to
a GitHub Release remains a separate release action.

## Desktop development

To check quit latency on a local Mac package with an isolated temporary profile:

```bash
PDMUX_LOCAL_DESKTOP_SMOKE=1 PDMUX_SMOKE_QUIT_BUDGET_MS=1000 \
  node tools/smoke-desktop.mjs /Applications/PDMux.app /tmp/pdmux-quit.png
```

The probe records elapsed quit time, repeats the quit request during cleanup, verifies that
embedded service processes have exited, and compares native session UUIDs and shell PIDs before
and after quit. The default budget remains 15 seconds for general package checks; specify a
stricter budget when measuring latency on a particular machine.


### Local product update lab on macOS

The local lab packages the current product source twice, as fixture versions `0.0.1` and `0.0.2`.
These are disposable package versions; the repository's product versions and release metadata
are unchanged. Both apps use the maintainer's Developer ID and Apple notarization. Supply the
eight `APPLE_*` credentials through the existing secret-store adapter, then run:

```bash
bun run desktop:update-lab:build
bun run desktop:update-lab:serve
```

Keep the feed server running in that terminal. In another terminal:

```bash
bun run desktop:update-lab:open
bun tools/desktop-update-lab.mjs publish 0.0.2
```

The app is **PDMux Update Lab**, with a separate bundle identifier, executable and profile under
`apps/desktop/release/local-update-lab/`. It does not replace the installed PDMux, register its
login protocol or read the normal application profile. Its title identifies the fixture version.
The update feed binds only to `127.0.0.1` on a dynamic port printed by the server. It serves only
update metadata and archives; profiles and signing credentials cannot be downloaded. ZIP transfer
is limited to 4 MiB/s so progress can be inspected. No GitHub release, upload or deployment occurs.

Choose **Check for updates** in the app's user menu to exercise the real checking, download and
restart prompts. Publish `0.0.1` to test the up-to-date message. To repeat an upgrade, quit the lab
app and run `bun tools/desktop-update-lab.mjs reset`; this reinstalls the baseline while retaining
the lab profile. Reset refuses to replace a running lab app. Previous bundles are moved into
`retired/`, since Squirrel's installed replacement can be root-owned; no administrator command
or signature modification is needed to repeat the test. Stop the feed with Ctrl+C when done.

With the feed running and the baseline installed, `bun run desktop:update-lab:test` runs
`[TC-PDDESKTOP-008]` against the packaged product. It downloads the actual signed ZIP, calls the
real Squirrel.Mac installer, waits for the new app to relaunch and verifies its profile, local
authentication secret, host settings and backup. Only confirmation choices are automated, through
the disposable bootstrap; the production shell has no lab flag. To inspect and click the native
dialogs yourself instead, run `bun tools/verify-desktop-update-lab.mjs --native-dialogs`.
Screenshots, geometry and `result.json` are saved in the lab's `evidence/` directory. Unit coverage
for feed switching, archive/range requests and package isolation is
`bun test tools/desktop-update-lab.test.mjs`.

This lab verifies a full ZIP update of the embedded product on the current Mac architecture.
Differential downloads, other operating systems, browser-download Gatekeeper prompts and updates
of the user's existing installation remain separate acceptance checks.

### macOS signing and update feasibility gate

`bun tools/probe-macos-adhoc-update.mjs` requires native macOS and runs only against disposable
Electron fixtures. The dedicated `macos-update-probe.yml` workflow uses a Tahoe ARM runner with
read-only repository permissions; it does not publish releases or alter existing releases.
The workflow uses separate `--prepare-self-signed` and `--verify-self-signed` jobs to test temporary
non-Apple signing identities. Preparation is restricted to disposable GitHub CI: it creates two
short-lived certificates in a temporary keychain and trusts them for signing. Private files and the
keychain are removed; the build VM and its temporary trust settings are discarded by GitHub.
Only signed ZIPs and update metadata are handed to a fresh verification VM through a one-day CI
artifact. The verification VM never imports certificates or receives private keys. This avoids
interactive trust-removal commands and prevents build-machine trust from influencing the result.
No production signing credentials are used.

The probe packages two different versions with ad-hoc signatures, extracts and strictly verifies
their ZIP archives, and checks the new app against the old app's exact designated requirement
before exercising `electron-updater` and Squirrel.Mac over a loopback feed. A successful update
must relaunch the new version and preserve a sentinel in an isolated user-data directory.
Signature incompatibility is a hard failure, not a reason to weaken requirements or disable
verification. Fixture success alone does not validate the full embedded stack, backups, or a
browser-downloaded app's Gatekeeper behavior. Those remain separate release acceptance checks.
The self-signed variant builds two versions with one identity and a third with a different identity.
The same-key update must satisfy the unchanged old-app requirement; the different-key app and a
modified copy must be rejected. Only then may the real update and relaunch run. Without mode flags,
the original ad-hoc experiment remains available and fails on cross-version code-hash identity.

The published `0.12.1` macOS packages skipped signing. This probe is preparation for a corrected
distribution, not evidence that those existing packages have been repaired. Free ad-hoc signing
does not provide Developer ID authentication or Apple notarization.

### Developer ID product packaging

Maintainers can run `bun run desktop:package:mac:signed` on a native Mac with the eight `APPLE_*`
credentials described below supplied by their secret-store adapter. It builds the embedded stack,
prepares canonical signed agents, signs/notarizes the app and DMG, staples their tickets, and then
refreshes the final DMG blockmap and update hashes. It never publishes. CI uses the separate
`release-macos-signing.mjs` entrypoint, which retains the exact release-tag/repository checks;
local execution cannot opt a CI job out of those checks.

The credential interface is `APPLE_CERTIFICATE_P12_BASE64`, `APPLE_CERTIFICATE_PASSWORD`,
`APPLE_CODESIGN_IDENTITY` (SHA-1), `APPLE_DEVELOPER_ID_G2_CERT_BASE64`, `APPLE_DEVELOPER_TEAM_ID`,
`APPLE_NOTARY_ISSUER_ID`, `APPLE_NOTARY_KEY_ID`, and `APPLE_NOTARY_KEY_P8_BASE64`. Secret values
remain in process memory or private temporary files. The importer handles legacy PKCS#12 encryption,
rewraps with a one-use password, imports into a temporary keychain without installing a trusted root,
and removes the keychain and files on success or failure. Node runs electron-builder; the embedded
API and web still run on Bun.

`agent-binaries.yml` builds all four agents once. It verifies the unsigned source build against the
committed checksums, signs and notarizes the two Darwin agents, and updates their distribution
checksums and sizes. The artifact is shared by both image architectures, every desktop installer,
and GitHub downloads. Packaging excludes these already signed agents from re-signing so their bytes
stay identical. The signature seals them as app resources too.

Release verification sets `PDMUX_VERIFY_RELEASE_IDENTITY=1` and runs
`bun tools/verify-macos-desktop.mjs <artifact-directory>`. It independently extracts the ZIP and DMG,
verifies signatures, certificate pins, stapled tickets and Gatekeeper acceptance, runs the embedded
Bun/SQLite, and compares the agents against the canonical artifact supplied in
`PDMUX_AGENT_ARTIFACT_ROOT`. `--runtime` checks the real login page, transfers, backups and preservation
across ZIP-to-DMG replacement. Every smoke launch uses an explicit temporary `--user-data-dir` before
acquiring the app's instance lock. Local verification additionally requires
`PDMUX_LOCAL_DESKTOP_SMOKE=1`; it does not spoof GitHub runner variables or access a real profile.
No production private key or custom certificate trust is installed on clean verification runners.
A real browser-download first launch remains a separate acceptance check.

An explicitly requested unsigned manual run of `desktop.yml` builds the real product with
disposable certificates (`--ci-probe`) on Intel and Tahoe ARM64. Separate fresh runners verify the
artifacts without importing the signing identity. Pull requests and ordinary pushes do not run
installer packaging; native terminal source tests remain in normal CI. A separate `macos-package-probe.yml` used to repeat exactly these
steps on the same commits; it was removed because it only doubled macOS runner time
(see [`CI.md`](CI.md)). Run `desktop.yml` by hand with `signed` off for the same check on a branch.
These artifacts must not be published as product releases: their signing keys are deliberately
destroyed and cannot sign future updates.

### Production signing-key lifecycle

The checked-in `apps/desktop/signing-certificate.pem` pins the public Developer ID Application
certificate. Signing also checks its team, private-key match, validity and Developer ID G2 chain.
Keep the certificate/private key and notarization API key in the approved secret store with recovery
procedures. PRs never receive them. Certificate renewal or key rotation is an explicit transition;
never weaken update verification or silently fall back to unsigned output.

Timestamped signatures are not reproducible byte for byte. The canonical agent cache is keyed by
agent version, and released bytes take precedence over local cache entries. Later product releases
reuse the published signed agents after checking source hashes, signatures and certificate pins.
An existing unsigned version or changed source under the same version is rejected. Failed signing
or notarization does not create a reusable cache entry. Only public release files enter the cache.

Build the API and web app first, then compile the shell:

```bash
bun run --filter @pdmux/protocol build
bun run --filter @pdmux/core build
bun run --filter @pdmux/ui build
bun run --filter @pdmux/mcp build
bun run --filter pdmux-api build
bun run --filter pdmux-web build
bun run --filter pdmux-desktop build
```

Set `PDMUX_BUN_EXECUTABLE` only when `bun` is not on the desktop development process's `PATH`.
Desktop unit tests do not start application services:

```bash
bun run --filter pdmux-desktop lint
bun run --filter pdmux-desktop test
```

Native installer validation runs on fresh GitHub-hosted machines. Windows installs the actual NSIS
package. Linux checks the DEB installation and extracted AppImage with one data directory. Both
launch the packaged login screen, exercise real folder-selection IPC with the OS chooser automated,
verify SQLite backup integrity, and preserve the authentication key and uploaded files across restart.
macOS runs the same runtime checks after its separate signing and package checks.

Linux also runs `tools/smoke-desktop-downloads.mjs` against the packaged AppImage. A temporary,
certificate-pinned HTTPS fixture serves an authenticated, throttled 8 MiB body. The real Electron
downloader pauses, the application quits, and a new process resumes only the remaining range with
the same ETag. The check verifies authorization denial before resumption, SHA-256 integrity,
destination preservation, and partial-file cleanup. Only the save dialog's selected path is automated.
Chromium sandboxing stays enabled in these native smoke tests. The fixture isolates native download
semantics from the separate real API/agent suite; it does not prove the full product updater cycle.

For isolated end-to-end validation on Linux with Docker, see
[`READINESS.md`](READINESS.md). It uses disposable accounts, real agent installation, and production
API/web builds; it does not connect to an existing user's dashboard.


## Desktop feature profile and the first local terminal

The desktop API and web UI have their own build profiles. The standard web build
continues to include administration, account security, registration, organizations,
and browser sign-in. The desktop build excludes these routes and authentication
plugins, including the shared client's admin, organization, passkey and two-factor
plugins. It also omits PostgreSQL and Redis drivers, S3, BullMQ, server log browsing,
and machine API-key endpoints. SQLite, memory providers, local files, product settings,
MCP, Git, transfers, and optional server synchronization remain available.

`desktop:prepare` builds `apps/api/dist-desktop` and `apps/web/build-desktop` without
changing the ordinary API/web output. Build substitutions are application owned;
generated toolkit modules and the source web routes retain their server behavior.
The desktop uses an anonymous avatar until a server account is connected. Sign in
opens the existing web login in the default browser; no separate password form is
embedded in Electron. The first-party server is the default, and a local desktop
configuration can override `serverUrl` with another HTTPS origin. Local terminals
remain available without signing in. A connected menu shows the server's name and
email, Settings, Account, Admin console (administrators only), Sign out, and version.
Account and administration open on that server in the browser; these server pages
are still excluded from the desktop bundle. Signing out clears the cloud identity
and connection while retaining local work (see [Before and after sign-in](#before-and-after-sign-in)).

Web and desktop both open Settings as a modal, with tabs on the left and content
on the right (a full-screen tab list on a phone). The dashboard and its terminal relays remain mounted
behind it. Old fleet settings, CLI access, and desktop preferences links open the same
modal; a host link opens the Hosts page instead. Tabs whose fields are a draft (Terminal and
Fleet settings) show Cancel and Save: Save applies the drafts and closes, and Cancel, Escape, and the
close button discard them. Tabs whose changes apply as they are made (General, which holds the language and the theme, tokens, AI programs, connections,
Server connection, Advanced) say so and have Close only. The footer remains
visible while the content scrolls. Host/token creation and other explicit operations
keep their own confirmation dialogs. Switching server accounts or workspaces
discards drafts for the previous server. Read failures and fleet permissions block
saving, including when shipped defaults were used as a fallback.

Terminal appearance uses the desktop's private preferences file or per-account
browser storage. Application language and theme apply as they are picked, with no save step (General tab). Server connection and Advanced are desktop-only tabs; update
checks and the diagnostic data-folder action live in Advanced. There is no manual
backup entry. Native actions accept requests only from the main application frame
and origin.

On first launch, Electron verifies and copies the bundled native agent, creates a
host in the selected local profile, and runs the agent as a supervised child. It
waits for a real agent connection before assigning a plain shell terminal to cell
#1. A populated layout is preserved; a layout deliberately cleared after setup stays
empty on subsequent launches. The server connection page shows agent readiness and
provides a retry action. A retry keeps the agent's token while it is still valid; only a
revoked, expired or missing token is replaced, and the replaced token is then revoked. A
profile saved before token IDs were recorded revokes its other desktop runtime tokens on its
first replacement. A failed revocation is logged and does not stop the agent.

The default host label is the platform name with a short ID derived from the local profile,
such as `Mac 1A2B`, `Windows 1A2B` or `Linux 1A2B`. Server synchronization shares the label with
the web workspace, so it never uses the computer name or hostname, which often contain a
person's name. Rename the host in the dashboard to give it a personal name. Labels are limited
to 64 characters and receive a numeric suffix when another host already uses that name.

On startup, a host that still has a default label from an earlier release is renamed once: the
localized `This computer`, or the computer name that 0.17.5 used, with or without its numeric
suffix. The computer name is read only for that local comparison and is never sent. Custom
labels, host identity, credentials and layouts are preserved. If the rename fails, the agent
starts with the old label, the failure is logged, and the next launch tries again.

The embedded agent is separate from the standalone host installer. Electron owns
its startup, bounded restart attempts, and shutdown. A stdin lifetime pipe cancels
the agent if Electron disappears. Existing launchd/systemd agents are untouched.
Credentials live only in the profile's private `runtime/local-agent/<profile>/agent.json`;
they are never command arguments or environment variables. Each profile has its own
host and process state. The native binary is checked against the canonical manifest
before every start.

The native target set adds Windows x64 in agent **0.1.28**. Windows uses PowerShell
through [ConPTY](https://learn.microsoft.com/en-us/windows/console/creating-a-pseudoconsole-session),
with real terminal input, UTF-8 output and resize. This needs Windows 10 1809 or newer
(or Windows Server 2019 or newer). The default terminal does not require tmux or WSL.
Unix terminals keep their existing PTY implementation and login shell. Windows support
here covers the embedded desktop agent. A Windows computer can also be a host of its own,
installed and updated without the desktop: see [Host agent](install/windows.md#host-agent). Native Windows terminal tests run in the desktop workflow,
and each platform's packaged smoke test checks the first local terminal and menu.

Agent catalogs retain every platform's checksums but installers bundle only their
native agent. Additional remote-host binaries can be downloaded and verified later.
PDMux native sessions keep their shell programs in a detached helper across app quits and
connection loss. Existing tmux sessions on supported Unix hosts remain managed by tmux.
