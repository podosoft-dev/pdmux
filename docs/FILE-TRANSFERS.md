# File explorer and transfers

The file explorer transfers folder trees, including empty directories, with a shared web/desktop
controller. The destination is captured at upload start; navigating to another directory or host
does not redirect it. The remote boundary remains the agent account's home directory.

Browser runtime imports use `@pdmux/protocol/transfer-limits`, a schema-free entry point sharing
the server's constants. Agent validation remains in the canonical protocol schemas. The production
smoke test imports the emitted transfer controller as well as the terminal relay before serving a route.

## Using the explorer

- **Upload folder** includes the selected directory itself. You can also drop files and folders
  together onto the explorer. Ordinary file selection still works.
- A folder or multiple-item download becomes one **ZIP64 archive**. A single file keeps its
  original format and uses the existing streaming download endpoint.
- Tick the checkbox in front of each folder or file to download, then press **Download** (its
  tooltip counts the items). A checkbox only selects; clicking a name still opens the folder or
  selects and previews the file. Cmd/Ctrl-click a name toggles its selection; Shift-click selects a
  range, including folders, without opening them. Shift-click a checkbox ticks (or unticks) everything back to the
  last one clicked, in the order on screen. The header checkbox selects every entry shown, or
  clears them all; it shows a dash while only some are selected.
- The toolbar shows how many items are selected (only the number when the explorer is
  narrow), with a clear button, while something is selected. Escape clears the selection too, while focus is in the explorer (except in the path
  field). The selection belongs to the directory shown: opening another directory or host clears
  it, and the count disappears with it.
- Cmd/Ctrl+A selects every listed entry while focus is in the listing. Delete acts on the captured
  selection after one confirmation, including an explicit recursive option for nonempty folders.
  Successful deletions leave the selection; failed entries stay selected with their individual
  errors. A lost connection or permission to the host stops the remaining batch.
- On a host whose agent predates folder transfers, folders remain selectable for deletion. Download
  is disabled with an upgrade explanation when folders are selected; files download one by one in
  their original format.
- Existing directories merge. Files prompt for **Overwrite**, **Skip**, or **Cancel transfer**,
  optionally for all subsequent conflicts. Files cannot replace directories or vice versa.
  Skipping a conflicting directory skips its children too.
- **Transfers** is a fixed-height status row with active, attention and history counts. Open it to
  see one details dialog with **In progress / needs attention** and **History** tabs. New jobs and
  completed jobs do not open the dialog. Scanning, fingerprint calculation, acknowledged bytes,
  ZIP preparation, item counts and the current path are shown there. Closing it does not stop work;
  pause/resume/cancel are separate controls. The history scrolls inside the dialog. Use **Clear**
  on an eligible finished transfer or **Clear finished** to remove completed, cancelled and expired
  transfers. Active and resumable jobs, and ready archives awaiting a save, remain available.

Web folder picking requires a secure context and `showDirectoryPicker` support. Otherwise use
folder drag-and-drop where the browser exposes directory entries. The app does not use a file-only
directory picker that silently loses empty folders. Electron handles native folder selection.
Native and agent scanners exclude symbolic links and special files and require review before
continuing. Browser selection is limited to entries its APIs expose; it cannot independently inspect
native link metadata.

## Previews

Text, source, configuration, logs and unknown extensions use the agent's bounded text read
(256,000 bytes / 4,000 lines), including its binary check. Known archives, executables and office
documents offer download instead. Markdown (`.md`, `.markdown`) has **Preview** and **Source** tabs;
`.mdx` is source only. The renderer loads on demand, supports GFM tables/tasks/code, rejects raw HTML
and sanitizes the result. Relative links open another remote file within the same host's home;
relative raster images use authenticated downloads. External HTTP(S) links open a separate tab and
images omit the referrer. Scripts, application navigation and local paths are not Markdown links.

Raster images, PDF, audio (`mp3`, `wav`, `ogg`, `oga`, `m4a`, `aac`, `flac`) and video (`mp4`, `m4v`,
`webm`, `ogv`, `mov`) use browser-native viewers and controls. Support depends on that runtime's
viewer and codecs; unavailable formats offer download. Media does not autoplay and stops when its
preview is closed or replaced. No document conversion engine or codec bundle is included.

These previews use the authenticated single-file download endpoint with `inline=1`.
The desktop cloud client and bridge preserve the image MIME type, inline disposition, and
`X-Content-Type-Options: nosniff`. Fetch transparently decodes compressed responses, so relays
remove the upstream encoding and compressed content length before forwarding the decoded stream.
Uncompressed download lengths and byte-range metadata remain intact. SVG and HTML files remain
attachments; requesting an inline preview does not make active content safe to render.
Single-file streams honor closed, open-ended and suffix byte ranges with exact `206` boundaries;
unsatisfiable ranges return `416`. Cancelling a preview stops subsequent agent reads. File bodies
are streamed in bounded chunks, rather than buffered in the renderer or API.

## Pause, restart, and integrity

Uploads use at most **1 MiB** binary requests. Progress advances after the agent acknowledges
durable bytes, not when the browser merely sends them. Each chunk has a SHA-256 digest. A source
fingerprint is SHA-256 of the concatenated lowercase hexadecimal chunk hashes; an empty file uses
SHA-256 of the empty string. The agent rechecks the staged file before publication.

After a reload or application restart, open Transfers, choose **Resume**, and reselect the original
folder/files. Drop the same mixed selection onto the reselect dialog. Paths, sizes and fingerprints
must match before resuming. For changed content, start a new transfer. The browser does not persist
permission to read arbitrary local paths.

The agent keeps ownership journals in `.pdmux-file-transfers` and sibling staging files named
`.pdmux-transfer-<job>-<entry>.part`. The original destination remains intact until the verified
replacement is published. Publication is atomic **per file**, not across the whole tree. Cancel and
expiry remove staging data, not files or directories already published. Permissions/timestamps are
not copied: new files are private (`0600`), new directories `0700`.

The API pauses interrupted jobs after restart. An upload with no active request for 90 seconds is
paused so another job can use the host. Jobs are queued per host. A partially prepared ZIP is rebuilt
on resume; a ready ZIP is immutable with a stable SHA-256 ETag.

**Save ZIP** hands the archive to the browser download manager. The preparation percentage does
not mean it has been saved to your disk. Browser progress/resume depend on the browser; the endpoint
supports `Range` and `If-Range` without rebuilding. Desktop saves persist partial-download offsets,
revalidate the authenticated job/ETag, and reconstruct interrupted Electron downloads after restart.
Before normal application shutdown, desktop preserves the unfinished file beside the selected output
as `.part.resume`, using a hard link or a native copy when hard links are unavailable. This happens
before closing the window, because Chromium removes its own incomplete download on exit. Startup
restores the preserved bytes; completion, cancellation, and expiry clean up the sidecar. On filesystems
without hard links, shutdown may require additional free space for the copy.
Desktop reports completion only after archive verification and publication to the selected output.
Cancelling the native save dialog keeps the archive awaiting a save. The browser's handoff moves
the job to history, without claiming that the browser finished saving it. Neither handoff nor closing
the details dialog automatically removes server history or a ready archive; retention still applies.

Partial ZIP responses use an explicitly bounded file stream. This preserves the requested byte
interval when API middleware merges response headers; the regression test compares actual HTTP
bytes, including through the production web proxy. See [runtime verification](READINESS.md).

Temporary transfer data expires after **24 hours without activity**. API cleanup runs every minute;
the agent cleans owned staging files at startup and hourly, including when disconnected. Ready ZIPs
and partial downloads are temporary, not backups. Clearing a transfer removes its history and
temporary data, while uploaded files and saved downloads remain in place. Cancel/expiry never deletes
a saved output file.

## Pictures put into a session

A coding CLI attaches a picture when the path of one is pasted into it. So a picture from the browser is stored as a
file on the session's host and the answer is its absolute path.

```
POST /terminal/:hostId/sessions/picture?backend=native&sessionId=<uuid>
POST /terminal/:hostId/sessions/picture?backend=tmux&tmuxId=$3
body: the bytes of the picture
200  { path, width, height, bytes }
```

**Who.** Whoever may type into the session: the host's own people, a key of the write tier in its own scope, and a team the
host or that one session is shared with to operate. It is asked of the session, not of the host's files, so somebody
with one shared session puts pictures there and still cannot use the file explorer. A view share, a read key and everybody
else is refused before the body is read, and nothing goes to the host. MCP has no tool for it.

**What.** PNG, JPEG or WebP, at most 10 MiB and 100 million pixels. The server reads the type, the width and the height
from the bytes. `Content-Type`, a file name and any other field decide nothing and are written nowhere. The bytes are
stored as they came: what a picture says about itself (a place, a camera) is still in it.

**Where, and for how long.** `~/.cache/pdmux-images/<UTC time>-<8 random characters>.<png|jpg|webp>` in the home of the
account the agent runs as, the file `0600` and the folder `0700`. The server keeps no copy. It removes a picture after
**7 days**: at each upload, when the host's agent connects, and once a day while it stays connected. A host that is away keeps its
pictures until it is back. Only regular files whose name has exactly this form are removed; any other file, a folder and a
link stay. The folder holds 200 pictures or 500 MiB. When it is full, those over a day old go first, the oldest
before the others, and if that is not enough the picture is refused.

**From the browser.** The terminal's pane takes a picture from the clipboard, a drop or a file picker and pastes the
answered path ([COMPONENTS.md](COMPONENTS.md#terminalpicture-a-picture-into-a-terminal)). Before it is sent
(`apps/web/src/lib/dashboard/picture-prepare.ts`) a PNG or a WebP keeps its bytes. A photo (JPEG, and HEIC where the browser
reads it, which Safari does) is drawn again as a JPEG at most 2,576 px long: upright, and without the place and the camera in
it. A PNG or a WebP over 10 MiB is drawn again at that size, and refused before it is sent if it is still over.

**Who can read it.** Everybody who can read files as that account: whoever the host is shared with to operate, in a terminal
or in the file explorer, and whoever has one session of it to operate, through that session's shell.

**How.** Through the agent's transfer frames (`mkdir`, `write`, `commit`, `discard`), without a transfer job: the bytes go
beside the final name, and the file gets its name when all of them are there. A failed or cancelled upload is taken back. If the
agent left in the middle, that is done when it is back, and the agent removes what it staged after 24 hours in any case.
A folder that is a symbolic link, or stands behind one, is refused and not replaced by another folder.

**Limits.** 30 pictures a minute for each person (the `session-picture` request budget), 4 at a time for each API process and
one at a time for each host. The body has 60 seconds to arrive and the host 50 seconds to store it.

**Records.** The audit entry `terminal.picture` holds the host, the session, the type, the byte count and the team when it came
through a share. No record, log line or error holds the picture, its original name or its path.

| Refusal | Status | |
|---|---:|---|
| `PICTURE_TYPE_UNSUPPORTED` | 415 | Not a PNG, JPEG or WebP, or its header is cut off |
| `PICTURE_TOO_LARGE` | 413 | Over 10 MiB; the web proxy says `PAYLOAD_TOO_LARGE` |
| `PICTURE_TOO_MANY_PIXELS` | 422 | Over 100 million pixels |
| `PICTURE_BUSY` | 429 | Four pictures are on their way in this API process |
| `RATE_LIMIT_EXCEEDED` | 429 | Over 30 in a minute, with `Retry-After` |
| `PICTURE_AGENT_TOO_OLD` | 409 | The agent has no folder transfers (before 0.1.25) or no home folder |
| `PICTURE_FOLDER_LINK` | 409 | The folder, or one above it, is a symbolic link |
| `PICTURE_FOLDER_FULL` | 409 | Full of pictures from the last day |
| `PICTURE_PATH_INVALID` | 502 | The host's home folder is not an absolute path that can be pasted |
| `PICTURE_WRITE_FAILED` | 502 | The host could not store it |
| `PICTURE_TIMEOUT` | 504 | The body or the host took too long |

The refusals of any host route are the same here: 404 `HOST_NOT_FOUND`, 403 `SHARE_LEVEL_TOO_LOW`, 403 `API_KEY_FORBIDDEN`,
409 `HOST_DISABLED`, 409 `HOST_OFFLINE`, 429 `HOST_FILES_BUSY`.

## Limits and deployment

| Setting | Default | Scope |
|---|---:|---|
| `FILE_TRANSFER_DIR` | `data/file-transfers` | Private spool, relative to the API working directory |
| `FILE_TRANSFER_MAX_BYTES` | `10737418240` (10 GiB) | Source bytes per job; may be lowered |
| `FILE_TRANSFER_MAX_ENTRIES` | `10000` | Visited entries/exclusions per job; may be lowered |
| `FILE_TRANSFER_SPOOL_BYTES` | `21474836480` (20 GiB) | Combined ready/in-progress ZIP reservations |

Transfer requests have a request budget of their own: every route under
`/hosts/:hostId/file-transfers` counts against the `file-transfers` budget, 6,000 requests a minute per
caller (API key, signed-in user, or client address), not against the general `RATE_LIMIT_MAX`. An
upload sends one request at a time, two per 1 MiB chunk and three more per file, so the budget allows
about 50 MiB/s of large files or 20 small files a second. The API registers it in
`apps/api/src/app.extensions.ts` (`FILE_TRANSFER_BUDGET`; the path resolve route's `file-resolve`
budget, `docs/CONTRACTS.md`, is registered beside it). When a request is refused with 429 (a request
budget is spent) or 503 (the API or one of its dependencies is briefly unavailable), the upload waits
and continues instead of pausing: it
waits for `Retry-After`, and at least 1 s doubling with each refusal in a row up to a minute, then
reconciles with the agent and resumes from the durable offset. Meanwhile **Transfers** shows
**Waiting to retry** with the seconds left in place of the transfer's state; **Pause** and **Cancel**
end the wait at once. After six refusals in a row (about a minute without a hint) it pauses with the
error, inside the API's 90-second limit for an upload without requests.

Up to 250 top-level download selections and 32 active jobs per user/host are accepted. Agent pages
contain at most 250 entries and never silently truncate a large transfer tree. ZIP **store mode**
bounds CPU use but does not reduce payload size. Reservation includes headers, plus a 64 MiB free
disk margin. Paths must be relative, without traversal, backslashes, NULs, colons, or staging names.

The spool must be writable by the API user and never exposed by a static-file server. Run one API
replica with its agent registry. Persist the spool across API replacement:

- The API image sets `FILE_TRANSFER_DIR=/data/file-transfers`, owned by `bun`. Self-host Compose
  mounts a named volume there.
- The k3s example includes `file-transfers-pvc.yaml`, an API mount and filesystem group. Apply the
  claim before the API Deployment; adjust capacity/storage class for the host.
- `podo deploy` renders its own resources and does not read these illustrative manifests. Add an
  equivalent private, persistent API volume to the actual deployment profile.
- Embedded desktop uses `runtime/file-transfers` in application data. Native records live in
  `file-transfers/downloads.json`; partial files live beside the chosen output.

The web adapter/reverse proxy must allow a 1 MiB binary body (supplied web configurations use
`BODY_SIZE_LIMIT=11M`, for a picture put into a session). Web proxy and API independently enforce the chunk cap: the proxy's is the
`APP_BODY_LIMITS` entry in `apps/web/src/lib/server/body-limits.ts` (413 `PAYLOAD_TOO_LARGE`). Never
buffer a whole folder/archive in the renderer or proxy.

Agent acknowledgements have their own deadlines (30 seconds normally, 5 minutes for final
verification), and every transfer request also waits behind the host's transfer lock, so a transfer
request can wait more than five minutes without a byte on the wire. Each hop is set for that:

- **Web proxy.** `APP_PROXY_TIMEOUTS` (`apps/web/src/lib/server/proxy-timeouts.ts`) gives
  `/api/hosts/:hostId/file-transfers` no `BACKEND_PROXY_TIMEOUT_MS` header deadline: a
  `504 BACKEND_TIMEOUT` would pause a transfer that the API then completes. The proxy still checks the
  API's `GET /health` every `BACKEND_TIMEOUT_MS` while it waits and answers `503 BACKEND_UNAVAILABLE`
  when that stops answering.
- **Web server.** A route without a deadline needs `CONNECTION_IDLE_TIMEOUT=0`, and the proxy refuses
  to load with any other value. The wait cannot be bounded below Bun's 255-second maximum, so the web
  image, the desktop shell, the k3s ConfigMap and `.env.example` turn the idle timeout off. `podo deploy`
  (PodoKit 1.6.0 or later) derives `CONNECTION_IDLE_TIMEOUT` `"0"` from that `APP_PROXY_TIMEOUTS` entry,
  so a deployment profile does not set it. The proxy's own request to the API has no
  idle timeout either: PodoKit's proxy turns Bun's five-minute fetch idle timeout off for a route
  without a deadline. Run a gateway in front of the web server; it closes idle client connections.
- **API.** The transfer routes that wait for the agent or the host's lock lift Bun's idle timeout per
  request, so the image and `.env.example` keep the API's 35-second default. A deployment takes the
  `API_IDLE_TIMEOUT` `"0"` that `podo deploy` derives from the same entry: the API is reached only
  through the web proxy and the gateway's WebSocket paths, which keep their own limits. Chunk body
  intake still has a 60-second idle bound.

Configure any external proxy's response timeout to accommodate that verification period.

## Upgrade compatibility

Deploy the new API/web and run `migrate:all` **before updating agents**. PostgreSQL uses the
`AddFileTransfers1731700000000` migration, adding two independent tables without changing
existing data. Desktop SQLite adds the entities through its existing schema synchronization path.
Back up the database before upgrading.

Folder transfers require **`files-transfer-v1`**, introduced in agent **0.1.25**. Older agents retain legacy single-file behavior and
receive an upgrade notice for folders. The new API accepts old agents; an older API's closed
capability enum cannot accept a new agent hello. Product/agent versions remain governed by
[`VERSIONING.md`](VERSIONING.md).

## HTTP and agent boundaries

Every endpoint requires a dashboard session and validates user, organization, enabled host and
capability. Other users' jobs are inaccessible, even within the same organization. MCP credentials
do not gain access. Audit records contain operation metadata, never file bytes or local source paths.

File transfers are not MCP tools. An MCP call and its answer are text that passes through the model's
conversation: a large or binary file would have to travel there encoded, piece by piece, where it costs
context, is kept in the conversation's record and can be changed on the way. MCP instead reads and writes
bounded UTF-8 text with `host_file_read` and `host_file_write` (`docs/MCP.md` §18). To move a file, use
the explorer, or a command on the host.

Endpoints below are relative to `/hosts/:hostId/file-transfers` (the browser adds `/api`):

| Method / suffix | Purpose |
|---|---|
| `GET /`, `POST /` | List/create with UUID, direction, base path and selection |
| `GET /:id`, `GET /:id/entries` | Read progress and manifest |
| `DELETE /:id` | Clear a completed, cancelled, or expired transfer and its temporary data |
| `POST /:id/manifest` | Idempotent batch of up to 250 upload entries |
| `POST /:id/control` | `start`, `pause`, or `cancel` |
| `POST /:id/entries/:entryId/reconcile` | Agent's durable offset/commit state |
| `POST /:id/entries/:entryId/decision` | `replace` or `skip` after a conflict |
| `PUT /:id/entries/:entryId/chunk` | Binary body, `X-Transfer-Offset` and `X-Transfer-Sha256` |
| `POST /:id/entries/:entryId/commit` | Verify/publish a file or create a directory |
| `GET /:id/download` | ZIP: `200`, single-range `206`, invalid-range `416` |

`fsTransfer` / `fsTransferResult` carry request, job and entry IDs. Actions are `list`, `stat`,
`mkdir`, `read`, `write`, `commit`, `discard`, and `touch`. Failures use stable `FILES_TRANSFER_*`
codes, including `SOURCE_CHANGED`, `CONFLICT`, `TYPE_CONFLICT`, `EXCLUDED`, `DISK_FULL`, `LIMIT`,
`TIMEOUT`, and `RESTARTED` with that prefix. The UI localizes codes instead of exposing OS errors.

## Isolated verification

These tests do not use deployment credentials or mutate a live installation:

```bash
bun run --cwd packages/protocol test
bun run --cwd apps/api test
bun run --cwd apps/web test
bun run --cwd apps/desktop test
(cd agent && go test ./... && go vet ./...)
bun tools/test-web-ui.mjs file-transfers-ui
bun run test:migrations
```

Playwright renders the real explorer/controller in an isolated Vite harness with mock HTTP. It
checks delayed chunks, conflict controls, empty folders, reload/resume and measured responsive
geometry. For actual Go filesystem + API service + SQLite tests, build the bounded protocol bridge:

```bash
transfer_tools=$(mktemp -d)
(cd agent && go build -o "$transfer_tools/bridge" ./internal/fs/testdata/bridge)
(cd apps/api && PDMUX_TRANSFER_TEST_AGENT="$transfer_tools/bridge" \
  bun test integration/file-transfer-agent.spec.ts --timeout 600000)
# Optional: requires more than 9 GiB free temporary disk space.
(cd apps/api && PDMUX_TRANSFER_TEST_AGENT="$transfer_tools/bridge" PDMUX_TRANSFER_LARGE_TEST=1 \
  bun test integration/file-transfer-agent.spec.ts --timeout 600000)
```

Tests create/remove their own temporary directories. The large case validates a ZIP beyond 4 GiB
with `unzip`, checks suffix ranges, and samples API memory. The bridge exercises real Go operations
and generated wire validation over stdin/stdout, not a deployed WebSocket. macOS/Windows dialogs and
download restart still require native acceptance checks before release. Linux packaged-app restart,
authenticated range resumption, and final hash verification run separately through
[`smoke-desktop-downloads.mjs`](../tools/smoke-desktop-downloads.mjs), as described in
[desktop verification](DESKTOP.md#desktop-development).

For actual HTTP routes, WebSocket gateway/registry/ingest and the full Go daemon together,
run the runtime spec on Linux with a local Docker engine and `unzip`:

```bash
transfer_runtime=$(mktemp -d)
(cd agent && CGO_ENABLED=0 go build -trimpath -buildvcs=false \
  -o "$transfer_runtime/agent" ./cmd/pdmux-agent)
(cd apps/api && PDMUX_TRANSFER_RUNTIME_AGENT="$transfer_runtime/agent" \
  bun test integration/file-transfer-runtime.spec.ts)
```

This creates a disposable unprivileged container/user and SQLite database. It checks a real
agent hello/heartbeat, overwrite conflict, durable byte progress, daemon/service restart,
offset reconciliation, empty directories, archive payload hashes, Range and cancellation cleanup.
The test removes its container, image tag and temporary data. Session authentication, host metadata,
audit and metric storage are fixture dependencies; this is not a full login/deployment test or a
packaged desktop test. The UI harness above independently exercises the browser/controller path.
