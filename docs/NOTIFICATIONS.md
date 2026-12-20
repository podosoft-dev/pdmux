# Personal notifications

pdmux tells the person in front of a client when something needs them: a program asks a
question, a long piece of work finishes, a workflow waits for an approval, or a program in a
terminal raises a notification of its own. The desktop app shows these as operating system
notifications; a browser can show them with the Web Notifications API; phones will receive
them from the same source (see [Phones](#phones)).

This is separate from the **operator notifier** (Admin → Settings → Notifications), which
sends events to chat apps, email and webhooks by rules an administrator writes. The two share
one sender in the API (`PdmuxNotices`) and some event names, and nothing else: the operator
notifier routes events to targets; personal notifications go to the person's own devices and
are chosen per device.

## The model

```
agent heartbeat ─┐
workflow engine ─┼─► PdmuxNotices.emit ─┬─► operator notifier (server only; never the personal-only kinds)
                 │                      └─► PersonalFeed (per organization scope, in memory)
                 │                               │ PersonalChannel (one per delivery channel)
                 │                               └─► stream: `notifications.changed` (detail-free)
client ◄── GET /notifications?after=<cursor> ◄──┘
   └─► presenter: settings, focus, dedupe ─► desktop OS notification / browser Notification
```

### Kinds

| Kind | When | Operator notifier |
|---|---|---|
| `session.waiting` | A program in a session asks the person and waits, once per waiting period. A wait that began more than 5 minutes before the API first saw it is not reported. | Yes (existing event) |
| `session.finished` | A session that was busy for at least 10 seconds becomes idle, once per busy period. Waiting → idle is not "finished"; an idle CLI whose subagents still work is not either, and is reported once when the last has ended ([WORKFLOWS.md](WORKFLOWS.md) §3.6.2); the first sight of a session after an API restart reports nothing. | **No**, personal only |
| `note.waiting` | A note from another session or a workflow run is unread in a session that has been idle for a minute, once per note. Not for pdmux's own overlap note, nor for a note a person left. It names the two sessions and never carries the note's text. Taken back once the notes are read ([SESSION-NOTES.md](SESSION-NOTES.md) §9). | Yes (`info`) |
| `workflow.approval.requested` | A workflow run waits for an approval. Only the people who may answer it read it: the run's owner and fleet administrators, the rule `GET /workflows/approvals` uses (`mayAnswerApproval`). | Yes (existing event) |
| `session.notification` | A program in a terminal raised a notification: OSC 9, OSC 777 (`notify`), OSC 99, or the bell. | **No**, personal only |

The kinds and their types are in `@pdmux/core` (`personal-notices.ts`). Like the operator
events, the names are a contract with saved device settings: add, do not rename.

`session.finished` and `session.notification` never reach the operator notifier or the
workflow event triggers. A rule an administrator saved as `session.*` would otherwise start
messaging a chat for every finished turn and every bell.

### Program-raised notifications (`session.notification`)

The agent watches each session's output for the terminal notification sequences and reports
them in its heartbeat (`heartbeat.notices`, at most 16 per beat): the session's key, the time,
the source and the program's title and body (`SessionNotice` in `@pdmux/protocol`, capped by
`SESSION_NOTICE_CAPS`).

| `source` | Sequence | Text |
|---|---|---|
| `osc9` | `ESC ] 9 ; <body> BEL` (iTerm2, Windows Terminal, kitty) | body |
| `osc777` | `ESC ] 777 ; notify ; <title> ; <body> BEL` (rxvt, Ghostty, foot) | title and body |
| `osc99` | `ESC ] 99 ; … BEL` (kitty's desktop notification protocol) | title and body |
| `bell` | `BEL` outside a sequence | none |

- `source` is an open string: an agent may add sources and an older API accepts them.
- **The text is the program's, not pdmux's.** It is shown as the program wrote it, in every
  language. An empty title becomes the session's name; a notice with no text at all (a bell)
  gets a sentence from pdmux's catalog. The API treats it as untrusted plain text: control
  characters and bidirectional overrides are removed again on the way in, the title is capped
  at 120 code points and the body at 400 (code points, as the protocol counts them), and nothing renders it as HTML or Markdown.
- Delivery from the agent is at least once, so the API drops a repeat with the same host,
  session, time, source and text.
- One noisy program cannot flood the feed, and it is limited twice. The session engine lets
  through one notice every 2 seconds and at most 20 a minute per session, and drops the rest
  before they leave the host (the agent logs the count at debug level). The API then accepts
  at most 30 items a minute per session and counts what it drops; that limit is what bounds a
  tmux session and an agent that does not limit by itself. Measured on a joined stack: 20
  notices printed within one second arrive as one item, the first.
- **tmux sessions report only the bell** (`source: "bell"`), and at most one per tmux window
  until someone looks at that window: tmux consumes the OSC sequences itself and keeps one bell
  flag per window. The OSC sources need pdmux's own session engine.
- A notice may name a session that has already ended ("make; notify; exit" is the case people
  want most). It is kept: the session's name is the one the API last saw for that host and key,
  and when the API never saw it, the host's name is the title and the sentence says the session
  has ended (the notice then opens the terminals, not a pane).
- The bell is a separate switch on each device, off by default: shells ring it often.

### The feed

`PersonalFeed` (`apps/api/src/notifications/personal-feed.ts`) keeps, per organization scope,
the newest 200 items of the last 24 hours. Each item is:

```ts
{ id, kind, at, hostId, hostName, session: { key, name, program? } | null, url,
  source?,                                   // session.notification only
  text: { en: { title, body }, ko: { title, body } } }
```

- **Names and states only**, as for operator notices: it ends up on a lock screen. The one
  exception is `session.notification`'s text, which is the program's own (see above).
- `GET /notifications?after=<cursor>` returns `{ items, cursor }`, oldest first. Without
  `after` it returns no items and the cursor of now, so a client starts from now and never
  replays. A cursor from before an API restart behaves the same.
- **An item can be taken back** when what it was about is over before anybody looked: today only
  `note.waiting`, once its notes were read. The item then leaves the feed, and the answer carries
  `withdrawn`, the ids taken back since the cursor (absent when there are none), so a client that
  already showed one can close it. The stream says `notifications.changed` for it as well.
- Access follows the host routes: the caller's scope (`resolveScopeId`); another organization's
  items are never returned. An approval's item is returned only to a caller who may answer it;
  the feed keeps the run's owner beside the item for that check and never sends it.
- **Nothing is persisted.** A restart loses the items of the moment it was down. The API runs
  as one process per database (the agent sockets and `SessionNotices` are in its memory), so
  the process that hears a heartbeat is the one clients read.
- **One seam for delivery channels**: the feed hands every new item to each `PersonalChannel`.
  The stream is the only implementation today.

### The stream

`GET /fleet/events` gains one detail-free kind, `notifications.changed`, scoped like
`workflows.changed`: only the organization whose feed grew hears it, and it carries nothing
of the item. A client then reads the feed after its cursor. `ready` and `resync` also make it
read, so an item published while the stream was down is picked up on reconnect.

A page normally closes the stream while it is hidden. While this device wants notifications,
the stream stays open when the page is hidden, because that is when a notification is useful.

### Both runtimes

The server and the desktop's embedded API both produce personal notices. On the desktop there
is no operator notifier: `PdmuxNotices` has no sender there, and the notices reach only the
feed (usage and host-offline alerts, which are operator events, are not produced).

A desktop signed in to a server shows the server's hosts. Their notices are produced by the
server, so after each sync (every 5 seconds) the desktop reads the server's feed after its own
cursor, one request per sync period, and adds the items to its local feed:

- the server host id is mapped to the id of the desktop's mirror (server id → sync key → local
  host id), so a click opens the pane the desktop shows;
- an item keeps its id, and the local feed drops an id it already has;
- an item about one of **this desktop's own hosts** is dropped: the embedded API already
  produced it from the agent it runs, and relaying the server's copy would notify twice;
- an approval (which the server gives only to an account that may answer it) is relayed with
  `opens: "server"`: the desktop's workspace has no workflows, so a click opens the run's page
  on the connected server in the default browser. The Electron main process joins the path to
  the signed-in server's origin and opens nothing else (no server, another origin, or a scheme
  other than http and https).

A server older than the desktop answers 404 for `/notifications`; the desktop stops asking
until it connects again and shows its local hosts' notices only. What the server took back
(`withdrawn`) is taken back from the local feed too, under the same id, so the desktop closes it. A desktop
from before 0.27 reads only the items, and one older still never asks.
The sync protocol (`@pdmux/desktop-protocol`) is unchanged in both directions.

## The presenter

The shell mounts one presenter (`apps/web/src/lib/notifications/`). On `notifications.changed`
it reads the feed after its cursor and decides for each item (`decideNotice`, a pure function):

1. an id this window already handled is skipped;
2. the device's switches: notifications on this device, the item's kind, the bell;
3. when this window is focused and visible and the item's session has a pane on screen, it is
   not shown: the person is already looking at it. Otherwise it is shown. A pane shows no notes, so
   for `note.waiting` it is the session's open note panel that counts, and not its pane.

It also closes what it showed for each id in `withdrawn`. Only the page that put up a browser
notification can close it, so one from before a reload stays until the person dismisses it; the same
holds for the desktop app after a restart, and for a desktop app from before 0.27.

Where it shows:

- **Desktop app**: `window.pdmuxDesktop.notifications.show({ id, title, body, path })`. The
  Electron main process validates the sender and the same-origin relative path, caps the
  text, and shows one notification per id however many windows ask (it remembers the last
  200). A click shows and focuses the main window and tells the page which notice it was.
  `close(id)` closes one it showed.
- **Browser**: `new Notification(title, { body, tag: id })` when permission is granted. Tabs
  that show the same id replace each other through the tag.

A click opens the notice's session the way the home screen's waiting list does
(`revealSession`), or the run's page for an approval. `note.waiting` opens the session's note panel
([SESSION-NOTES.md](SESSION-NOTES.md) §2). In the desktop app a server's host has its notes on the server,
so there the click opens the session instead.

The desktop app's icon carries the number the rail's attention badge shows: sessions waiting
and approvals waiting, nothing else. The shell layout computes it once (`needsYouCount`) and
hands the same value to the rail, the phone's Home tab and the presenter (`app.setBadgeCount`; macOS and Linux desktops that draw
it, not Windows).

## Settings, per device

Settings → Notifications applies immediately, like General. It is kept in the device's local
storage under the signed-in account, so a laptop can call its person while an office browser
tab stays quiet.

| | Desktop app | Browser |
|---|---|---|
| Notifications on this device | On | Off until the person turns it on; that click asks the browser for permission |
| A program waits for your answer | On | On |
| Work of 10 seconds or longer finished | On | On |
| A session idle for a minute has unread notes | On | On |
| A workflow waits for approval | On | On |
| Notifications from programs in a terminal | On | On |
| … also for the terminal bell | Off | Off |

While the device switch is off, the kind rows keep their saved values but cannot be changed,
and the test button waits. In a browser the tab shows the permission state: nothing while it has
not been asked yet (turning the switch on asks), "allowed", or "blocked" with what to do. A
blocked browser is a warning only when the switch is on or the person just tried to turn it on;
otherwise it is a quiet line.

## Phones

Not built yet; this is the plan the feed was shaped for.

- **While the app is open**, the iOS and Android clients read the same feed: they listen for
  `notifications.changed` and read `GET /notifications` after their cursor, and present items
  with the platform's local notifications, using the same decision rules.
- **When no client is open**, a push channel delivers. A phone registers a device with the API:
  platform, push token, the kinds it wants and its language. A `PersonalChannel` implementation
  for push sends each new item to the scope's registered devices that want its kind (APNs for
  iOS, FCM for Android), with the item's text in the device's language and its `id` as the
  collapse key, so a phone that also read the feed shows it once.
- A push channel needs the feed persisted: a phone that was offline must be able to catch up,
  and a restart must not drop what a channel has not delivered yet. That replaces the in-memory
  list with a table; the route, the cursor and the item shape stay.
