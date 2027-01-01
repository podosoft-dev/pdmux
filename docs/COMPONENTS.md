# `@pdmux/ui` component contract

The screen pieces of the pdmux dashboard ship as **a package another project can install**
(`@pdmux/ui`). The judgement logic lives in a framework-agnostic package (`@pdmux/core`) and the
components here draw its results.

## 0. Installing and the basic wiring

```bash
bun add @pdmux/ui @pdmux/core svelte
```

```svelte
<script lang="ts">
  import '@pdmux/ui/styles.css';                 // ⚠ structural CSS — import it exactly once
  import { HostSidebar, TerminalGrid, EchoTerminalAdapter } from '@pdmux/ui'; // HostSidebar is optional — see its section
  import { buildDefaultSlots, defaultLayout, toggleZoom } from '@pdmux/core';

  const hosts = [{ id: 'h1', name: 'alpha', online: true, sessions: [{ name: 'main' }] }];
  let layout = $state({ ...defaultLayout(), slots: buildDefaultSlots(hosts, { pad: 2 }) });
  const adapter = new EchoTerminalAdapter();      // demo/test only; inject a WS adapter in reality
</script>

<div class="pdmux pdmux-shell" data-sidebar="open" style="--pdmux-left:300px">
  <HostSidebar cards={[{ host: { id: 'h1', name: 'alpha', state: 'online' } }]} />
  <div class="pdmux pdmux-panel">
    <TerminalGrid {layout} {hosts} {adapter} onZoom={(id) => (layout = toggleZoom(layout, id))} />
  </div>
</div>
```

### Four rules (enforced by tests — TC-PDUI-030/031)

1. **Data as props, behaviour as callbacks** (`onSelect`/`onAssign`/`onClose`/…). Components use no
   `fetch`, no WebSocket, no global store and no `localStorage`.
2. **The strings belong to the consumer.** Every component accepts
   `t?: (key, fallback) => string` and uses the English fallback when it is absent. Keys live in the
   `pdmux.*` namespace.
3. **`svelte` is a peer dependency.** Only the app's single Svelte 5 runtime is used.
4. **Styling**: structure and colour come from `@pdmux/ui/styles.css`, and colours read Tailwind v4
   semantic tokens (`--color-background`, `--color-foreground`, `--color-border`, `--color-card`,
   `--color-muted-foreground`, `--color-primary`) **with fallbacks** → they follow the app's theme
   when there is one and still resolve when there is not. To also generate Tailwind utilities, add
   `@source "../node_modules/@pdmux/ui/dist";` to the app's CSS.

> **⚠ Why structural CSS ships with the package**: a mount host once had no rules at all, and the
> flex chain broke there. Every box below then grew to its content height, the list never became a
> scroll container, and the detail panel was drawn off-screen (about 7,300 px down) — reported as
> "clicking does nothing", and DOM queries missed it all three times. So the viewport-binding rules
> are not left to the page; the package carries them (TC-PDUI-040–044 verify this in a real browser).

---

## 1. Shell classes (the part that is just markup)

| Class | Role |
|---|---|
| `.pdmux .pdmux-shell` | a 100dvh grid. At 900 px and wider it has six tracks: rail (`--pdmux-rail`, 0 unless the app draws one) │ list column (`--pdmux-left`) │ leading gap │ terminals or page │ handle │ dock. Below 900 px it is one column with the phone head, the page and the bottom tabs, placed by `data-pdmux-region`. Controlled by `data-sidebar="open\|hidden"`, `data-dock="open"`, `--pdmux-rail`/`--pdmux-left`/`--pdmux-right`. The product app draws a 56 px rail and a fixed 232 px list column of its own into the first two tracks (since the 2026-12 redesign; it no longer renders `HostSidebar`). ⚠ The dock track **yields to the viewport** via `clamp()` — even if a stored `--pdmux-right` was chosen on a wide monitor, a narrow window protects the terminal area's 300 px floor first and shrinks the dock (the stored value is untouched, only the display; TC-PDUI-170) |
| `.pdmux-panel` | the terminal column wrapper (all remaining height) |
| `.pdmux-dock-column` | the LAST track: a flex column holding the commit graph and the file explorer, either or both. It wears `data-pdmux-region="dock"` (the shell places the track by that name, and a phone's `Git` tab shows it), plus `data-pdmux-split="both\|single"` |
| `.pdmux-dock-slot` | one panel inside that column. Its `flex-basis` is the stored share; both it and its child need `min-height: 0` so an inner scroll box can shrink |
| `.pdmux-graph` | the commit panel (graph + detail) |
| `.pdmux-files` | the file explorer panel (listing + preview) |
| `.pdmux-graph-body` | the row placing **refs panel │ graph** side by side, each scrolling itself |

### The style boundary — what is shadcn/Tailwind and what is this stylesheet

The two layers are not mixed. This boundary was settled during the shell geometry work.

| Layer | Approach | Why |
|---|---|---|
| pages, dialogs, buttons and forms in `apps/web` | **shadcn-svelte + Tailwind** | the widget vocabulary copied into the app. A control's shape, states and spacing all live here |
| the shell grid, terminal and git graph **geometry** in `@pdmux/ui` | **the package's own `styles.css`** | ① shadcn has no component for app shell geometry (it is a widget vocabulary) ② Tailwind utilities only work if the consumer's build scans the package's markup — this package has to work standalone without the consumer's Tailwind pipeline (the geometry specs run against the package alone), and adding it couples every consumer ③ the combination of state attributes × CSS variables × `clamp()` moved into Tailwind is the same CSS as a one-line arbitrary-value string |

Theming connects through tokens (`--pdmux-*`) only. Code in the app that breaks the shadcn vocabulary
is fixed with shadcn.

**Light or dark is decided by a class first, the OS second.** The package's dark palette applies
when the `.pdmux` element or any ancestor has the class `dark` (the shadcn / mode-watcher
convention), whatever the OS prefers; a `light` class on an ancestor keeps it off on a dark OS; with
neither class, `prefers-color-scheme` decides, so an installer without a class system still follows
the OS. An app that themes by class should therefore put `light` on `<html>` as well as `dark` —
this app mounts mode-watcher with `lightClassNames={["light"]}`. Before this, the palette followed
the OS alone: a dark app on a light OS painted `#0550ae` folder names on its dark card (2.33:1), and
a light app on a dark OS painted pastel names on white (1.95:1) (TC-PDUI-233).

---

## 2. Components

Notation below: `prop: type (default)`; **callbacks** are `on*` props. Slots are Svelte 5 snippets.

### `HostSidebar`

The scrolling column of host cards. Still exported and still supported for installers who want a card column; since the 2026-12 redesign the pdmux app itself no longer renders it (its list column is app code), so the example above is a standalone mount, not the app's layout.

| prop | type | description |
|---|---|---|
| `cards` | `Array<{ host, agents?, resources?, history?, services?, prefs? }>` | per-card data bundles |
| `now`, `windowSec` | `number` | the sparkline's reference time (epoch **seconds**) and window |
| `windowLabels` | `Record<string,string>` | gauge window labels (`{ session: '5h' }`) |
| `t` | `Translate` | i18n |
| `header`, `footer` | `Snippet` | inserted at top/bottom. `footer` is **pinned to the bottom** of the column (`.pdmux-sidebar-foot`: `margin-top:auto` + `sticky`), so cards scroll under it when the fleet overflows. App-specific things like an account block go here — the package supplies the slot and the geometry only |
| `onOpenService` | `(url, hostId) => void` | open a service |
| `onOpenSettings` | `(hostId, anchor: HTMLElement) => void` | the ⚙ click (passes the popover anchor) |

```svelte
<HostSidebar {cards} now={Date.now() / 1000} onOpenService={(url) => window.open(url, '_blank', 'noopener')} />
```

### `HostCard`

| prop | type | description |
|---|---|---|
| `host` | `{ id, name, state?: 'online'\|'offline'\|'unknown', update?, power? }` | `state` is a status dot before the name: filled (online), a ring (offline), a dashed ring (unknown). `update` and `power` are `{ kind, label, short? }`: a badge on the row's second line that shows `short` (one word) and is named by `label` (the whole sentence); both stay when the row is folded |
| `panes`, `activity` | `number[]`, `ActivityCounts` | the row's second line: the terminal numbers (`onOpenPane`) and what its sessions are doing |
| `agents` | `AgentRow[]` (core `agentRows()`) | the agent widget |
| `resources` | `{ cpuPct, memPct, diskPct, swapPct, memHint?, diskHint?, swapHint? }` | the four resource rows (swap sits under memory) |
| `history` | `HostSeries` (core `historySeries()`) | trends |
| `services` | `ServiceOption[]` (core `serviceOptions()`) | shortcuts |
| `prefs` | `CardPrefs` (core `cardPrefs()`) | which widgets are shown |
| **callbacks** | `onOpenService`, `onOpenSettings` | |

### `UsageGaugeRow` / `ResourceRow` / `MetricSparkline`

| Component | Key props | Rules |
|---|---|---|
| `UsageGaugeRow` | `row: AgentRow`, `windowLabels` | an unreported window is **not drawn**. ≤20% uses the danger colour; a value an hour old says when it was measured (`usageAgeText()`), and one older than two hours is dimmed. One that another host of the account measured says so in its accessible name (`elsewhere`). Limits that have all reset (`row.reset`) are said in words, with when (`usageResetText()`), not drawn as a gauge |
| `ResourceRow` | `label`, `pct`, `samples`, `hint` | unmeasured is `—` (not red); ≥80% is red |
| `MetricSparkline` | `samples`, `now`, `windowSec` | x = timestamp (right = now), `null` breaks the line, and with no data **nothing is drawn at all** |

### `ServiceLauncher`

| prop | type | description |
|---|---|---|
| `options` | `ServiceOption[]` | the first `up` service is preselected |
| `disabled` | `boolean` | everything is disabled when the host is offline |
| `onOpen` | `(url) => void` | also fires on `Enter` |

### `CardSettingsPopover`

| prop | type | description |
|---|---|---|
| `hostName`, `prefs`, `details` | — | `details` = `{ key, label, value }[]` (address, SSH, …) |
| `anchor` | `{ x, y }` | the trigger's bottom-left viewport coordinates. The box is clamped on screen |
| `actions` | `Snippet?` | an app-owned slot rendered **below** the toggles (`data-pdmux-popover-acts`). The package supplies the separator above it and the padding around it. With nothing passed, nothing is drawn |
| `onToggle` / `onClose` | `(widget) => void` / `() => void` | |

> `actions` is **not** a callback like `onDelete`. What goes in there today is "delete this host", and
> an irreversible operation needs a confirmation dialog, a typing gate, an API call and wording saying
> the tokens disappear with it — none of which is the business of a package that only knows how to
> draw. The package supplies **the place**, the app supplies **the judgement** (`(shell)/+layout.svelte`
> in `apps/web`).
> ⚠ A button inside the slot still gets **its appearance from the app, but not its position** — the
> separator, the padding and the 44 px floor under `(pointer: coarse)` come from the package.
> Previously the consuming app reproduced that rhythm itself with `border-t mt-1 pt-2`, which meant a
> consumer recreating the spacing of a panel it could not even see.

> **The design vocabulary is shadcn's, the dependency is not.** This panel uses shadcn's popover and
> menu vocabulary verbatim (`--popover`/`--accent`/`--input`/`--ring` tokens, the `--radius` scale,
> 32 px menu rows, full-width separators, an `h-[1.15rem] w-8` switch) but **does not import**
> shadcn-svelte — that is not a library you install but code copied into an app's source, and bits-ui
> sits underneath it. A package whose only peer is `svelte` would break its own contract by pulling
> that in. So the switch is **a native checkbox** painted that way (`role="switch"`, with checked
> state, keyboard handling and label association left to the browser). Tokens fall back in three
> steps, `--color-popover` → `--popover` → a literal: Tailwind v4 emits only the `@theme inline`
> variables that are **actually used**, so reading just one side silently drops to a hardcoded grey
> even in a themed app (which is exactly what happened to `--color-accent` in this dashboard).

> **The ⚙ trigger has to be control-sized** — 36 px for a fine pointer (the registry's
> `size="icon-lg"`), 44 px for coarse. The size is absorbed into the card's padding with negative
> margins so the header stays 24 px (cards do not each grow by 13 px). The icon is an **inline SVG**:
> `⚙` is an emoji-presentation codepoint, so the platform picked the font — and therefore the weight
> and size. Contract = TC-PDUI-167.

> Opening and closing the popover (the document click handler) is the consumer's job. The component
> stops propagation of clicks inside it — if a re-render detaches the clicked node from the DOM, that
> is misread as an "outside click" and the panel closes mid-operation.

### `SplitHandle`

| prop | type | description |
|---|---|---|
| `axis` | `'x' \| 'y'` | a column boundary (default) or a row boundary — `y` measures `clientY` and sets `aria-orientation="horizontal"` |
| `invert` | `boolean` | `true` when the pane grows **against** the axis direction — the right-hand dock (dragging left widens it), a bottom panel (dragging up heightens it) |
| `onDrag` / `onCommit` | `(delta: number) => void` | during the drag / on release |

```svelte
<SplitHandle onCommit={(d) => (layout = setSidebarWidth(layout, layout.sidebarWidth + d))} />
<!-- A consumer's own resizable column. The pdmux app's list column is a fixed 232 px and has no handle;
     the app still uses SplitHandle for the dock and the dock's detail. -->

<!-- bottom panel: the handle is above the panel, so invert -->
<SplitHandle axis="y" invert onCommit={(d) => (layout = setDockDetailHeight(layout, base + d))} />
```

⚠ The delta is **relative to where the gesture started**. Adding it to the current value accumulates
on every pointer move and the width runs away, so the caller captures the value at gesture start as a
baseline and adds to that (`dragSidebar`, `dragDock` and `dragDetail` all share this shape).
⚠ Internally it uses `setPointerCapture`. Built with document listeners, the drag **freezes** the
moment the pointer enters the terminal (measured).

### `TerminalGrid`

| prop | type | description |
|---|---|---|
| `layout` | `TerminalLayout` | the core reducer's result, unchanged |
| `hosts` | `GridHost[]` | labels and reachability |
| `adapter` | `TerminalAdapter` | **required**. See §3 |
| `createSurface` | `TerminalSurfaceFactory` | defaults to xterm. Injected in tests |
| `owner?` | `string` | whose terminals these are. Another value is another person: every pane is made anew |
| `idleTtlMs` (600000), `maxPanes` (12), `sweepMs` (30000) | `number` | the hidden-pane reclamation policy. `sweepMs=0` means no timer |
| `paneClickAction` | `ClickAction` | optional consumer override for inactive body clicks only; header clicks still toggle zoom, and the serialized `layout.clickAction` stays intact |
| `paneActions` | `Snippet<[TerminalPaneActionContext]>` | optional app-owned header controls. The context exposes target, output, scrollback, zoom, detach and close operations |
| **callbacks** | `onAssign(index, anchor)` · `onClose(index)` · `onRemove(index)` · `onZoom(slotId)` · `onFocus(slotId)` · `onDetach(slot)` · `onSwap(from, to)` · `onExit(slotId, code)` | |

Behaviour: a pane belongs to **one host, one session and one kind**, not to its slot id. A slot that names another
one (`samePaneTarget`) gets a new pane and the old terminal is closed; a label, a rename or an id learnt for the
session that is open keeps it. An off-page pane stays **mounted and `hidden`** (moving it reconnects the terminal), a pane
whose cell disappeared is released immediately, and hidden panes are reclaimed by TTL and count cap.
Clicking a pane header toggles `onZoom` independently of the body click preference. The core
`toggleZoom` reducer restores the previous split, slot order, and page on the second click without
remounting terminals. Header drags, cancelled presses, and embedded action buttons do not toggle zoom.

#### File links

A printed path of a file the host can preview becomes a link when the grid is given
`resolveFiles(slot, paths)` and `onOpenFile(slot, { file, line?, column? })` (both pass through
`TerminalPane`). The package finds the candidates (`findPathCandidates` in `@pdmux/core`: relative
and absolute paths, `~/`, `file://`, `a/`/`b/` diff prefixes, `:12`, `:12:5`, `(12,5)`, `#L12`,
`, line 12`), registers them with xterm's own `registerLinkProvider`, and asks the app about a
line only after the pointer has rested on it for 120 ms. Nothing is drawn until the host
confirms a path. Answers are cached 15 s, misses 3 s, at most 512 per terminal (the oldest go
first). A question that got no answer (a failed request, a busy host, the request budget, a host
that did not answer in time) is not a miss: the word stays plain and is asked again while the
pointer stays, after 1 s and 2 s, then not for a minute.

Text glued to the end of a path (`…/a.md`
then a non-ASCII particle, with or without a `:14-17` suffix) is also asked cut before the glued
text. A path is read from one line as the terminal holds it (its own soft wrap joined back); rows a
program broke with a newline are never put together, so each printed row is asked about alone.

- **Click** opens after 300 ms (`FILE_LINK_DOUBLE_CLICK_MS`; a slower double click opens the viewer); a second press in that time cancels it, so a double click still
  selects a word. A drag still selects. Ctrl+click (Cmd on a Mac) opens at once. Shift and Alt are
  left to selection.
- **A program that captures the mouse** (`mouseTrackingMode` is not `none`): a press on a
  confirmed link is kept from the program and a click opens the file; a press that turns into a
  drag is replayed to the program, so it receives the whole drag. A press beside a link reaches
  the program as before.
- **Touch**: a tap (under 500 ms and 8 px) on a candidate asks at once and opens what the host
  confirms. The tap still focuses the terminal.
- **OSC 8**: `file:` hyperlinks open in the viewer like a printed path; `http(s)` keep xterm's
  confirm-then-open behaviour.

The app answers `resolveFiles` with `GET /api/hosts/:hostId/files/resolve?session=<sessionId or
tmuxId>&path=…` (never the session's name; a session with neither id has no links) and opens the
file viewer. A host whose agent is too old (409 `HOST_FILES_UNSUPPORTED`) is not asked again until
its agent version changes; after a 429 the app stops asking for at least the `Retry-After`. A
question it did not get an answer to rejects (`FileLinkUnanswered`) instead of answering `null`.

The **file viewer** is pdmux's own popup, beside the four kinds `DESIGN.md` (Popups) names: one
file, read-only, opened from a path a terminal printed. It is centred, at most 960px wide and
`min(80vh, 900px)` high, and the whole screen on a phone. It holds no list, opens nothing on top
of itself (another link replaces what it shows), and its controls are ghost icon buttons, 44px on
a phone. "Open in Files" closes it and lets the files dock show the file where it lives.

The optional `TerminalSurface.setAppearance(preferences)` updates font, palette and cursor options
without replacing its buffer. A factory that changes rendering after connection creation can expose
`onAppearanceChange(listener)`; the pane then refits and resizes its existing adapter connection.
The desktop factory uses device preferences while ordinary web consumers keep the existing defaults.

#### Text the terminal was not sent yet

A keyboard that rewrites its last character without announcing it (Korean on an iPhone) leaves one
character held in the surface, drawn at the cursor as `.pdmux-unsent`. Two optional methods of
`TerminalSurface` keep it in order, and `TerminalPane` calls them:

- `releaseInput()` sends the held character now. Whatever sends input to the session by another way than
  the surface calls it first, so the character goes out ahead of it.
- `setInputState(state)` says what becomes of input now. At `lost` (no connection) the held character
  stays drawn and goes out first at the next `open`, once; what is typed meanwhile is handed to the
  consumer, which refuses it. `returning` is for a consumer that takes input again before its socket is
  back: the kept character waits, unless something else is sent, which it goes ahead of. `ended` (the
  session is over) keeps, draws and sends nothing.

A surface without them behaves as before. How it works: [`IME_INPUT.md`](IME_INPUT.md) §3.

### `TerminalPane` / `EmptyCell`

The grid renders these for you. Only needed when using them directly:

| Component | Key props | Callbacks |
|---|---|---|
| `TerminalPane` | `slot`, `index`, `hostName`, `adapter`, `visible`, `onScreen`, `order`, `zoomed`, `focused`, `keyBar`, `solo`, `clickAction`, `actions` | `onAssign` `onZoom` `onFocus` `onClose` `onDetach` `onDragStart/Move/End` `onExit` |
| `EmptyCell` | `index`, `kind: 'hole'\|'padding'`, `order`, `dropTarget` | `onAssign`, `onRemove` (not rendered for padding) |

A pane whose session a workflow run holds takes a `run` prop (`{ runId, label, subject, tags }`; the grid
reads it from the session's `automation.lease.run` with `slotRun`). The head then draws one **run chip**
first, then the run's tags, then the person's own tags, all in the one list that `fitPaneHead` fits:
the person's tags fold first, then the run's tags, and the run chip is the last chip to fold (`lead` in
`fitPaneHead`). "+N" is what the line keeps to the end: whenever anything is hidden it is drawn, beside
the chip when both fit and alone when they do not, and the name keeps its 64px floor (the size control
and the spare marks give way first). A chip alone is drawn only when nothing else is hidden. Inside its
120px a long text ends in an ellipsis. A run's chips carry a small workflow icon instead of a colour, are
labels and not controls, isolate their text direction (`unicode-bidi: isolate`), and the head's
accessible name lists them, each item isolated. A dry run's chip says so in its description. The app adds
one menu item that opens the run through `paneActions`. `sessionRun` returns the run exactly while the
lease row is there and the host is online, also after a person typed, with its text cleaned at the read.
Geometry: `[TC-PDUI-320]` to `[TC-PDUI-325]` and `[TC-PDUI-330]` to `[TC-PDUI-337]`.

**`onClose` means "I would like to close", not "close"** — the component raises no confirmation of its
own. Putting a confirmation dialog inside the package would drag in the consuming app's dialog system,
wording and i18n, which crosses the boundary. The pdmux web app renders package operations through
`paneActions`, keeps Close behind a shadcn menu, then shows `confirm-dialog` and applies `clearSlot`
after confirmation. The wording describes **what does not happen** — the session stays on the host and
reattaches when reopened (which is why no heavy gate like retyping a name is used). Contract =
TC-PDTERM-123.

### `ShellViewTabs` — removed

Removed in the 2026-12 redesign; it had been deprecated and unused since the product shell stopped drawing
it. Navigation is now app code: the rail on a wide screen and the phone's bottom tabs (home, terminals,
workflows, hosts), which keep the package's `pdmux-tabs` styles and the shell's `tabs` region. Git and
Files are switches in the terminal screen's header, not tabs.

### `TerminalComposer` — removed

Removed in the 2026-12 redesign. It was an input line under the terminal, for composed text a phone
could not type into the terminal itself. Korean on an iPhone now goes straight into the terminal, and
the line's height belongs to the terminal: [`IME_INPUT.md`](IME_INPUT.md).

### `TerminalKeyBar` (soft-keyboard helpers)

| prop | type | description |
|---|---|---|
| `sets` | `HelperKeySet[]` | the pages, defaults to `HELPER_KEY_SETS` (three of seven keys, below) |
| `ctrl` | `boolean` | the Ctrl latch indicator — the state belongs to the caller |
| `t` | `Translate` | optional translator for the spoken labels |
| `onKey` | `(id: HelperKeyId) => void` | the key pressed. Byte conversion is `pressHelperKey` in `@pdmux/core`; `paste` has no bytes, the caller reads the clipboard |

The pages, in the order a coding CLI's questions need them:

| page | keys |
|---|---|
| `main` | esc, Shift+Tab (drawn as the word `⇧tab`), left, down, up, right, Enter |
| `control` | Paste (drawn as an icon), tab, Ctrl+C, Ctrl+D, Ctrl+R, Ctrl+L, Ctrl+Z |
| `move` | home, end, pgup, pgdn, `/`, `\|`, `~` |

The row shows **as many whole pages side by side as leave every key at least 44px wide** (it measures
itself with a `ResizeObserver`; 4px gaps and padding). At 320px that is one page and the page button
(eight cells, about 35px each, drawn one type step smaller so `home` and `pgdn` are not clipped); an
834px pane shows two pages; a pane wide enough for all three has no page button. The page button is the
**last** cell and its face is one dot per screen with the current one filled; its spoken label names the
page it will bring. The first paint, before the row is measured, is one page, and a resize keeps the page
that was showing when it still exists. Backspace is not on the row (the phone's own keyboard has it), and
neither is the forward delete (the arrows and Backspace do its work); their bytes stay in `pressHelperKey`.

**Hold to repeat.** The arrows, pgup and pgdn repeat while held (the forward delete too, for a caller whose
own `sets` offer it): the first repeat after 400ms,
then every 100ms (`HELPER_REPEAT_*` in `@pdmux/core`). Every other key sends once however long it is
held. The repeat stops when the finger lifts, the press is cancelled or its capture is lost, the finger
leaves the key, the keys on the row change (a page turn, a fold, other `sets`), the row unmounts, the
window loses the focus or the page is hidden. The keys have no long-press menu and no text selection.

**Paste acts when the finger is lifted on it** (`HELPER_LIFT_KEYS`), not when it lands: for a touch, a browser
counts `pointerup` as something a person did and hands out the clipboard only then. `onKey('paste')` is called
inside that event. Lifting elsewhere, a cancelled press and a change of the row are no press.

⚠ **Every press is `pointerdown` + `preventDefault`, never `click`.** A button that takes focus steals
it from the terminal's hidden textarea, and at that moment a mobile browser closes the soft keyboard —
the row would be removing its own reason to exist. `TerminalPane` renders it via the `keyBar` prop and
**never calls `focus()` after a key**: the press took no focus, and focusing the terminal opens a keyboard
the person had closed (on Android also when the terminal has the focus already). The row has no scroll
buttons; a finger drag on the terminal is the wheel.

⚠ **When it renders — one terminal on screen, whatever has the focus.** `TerminalPane` draws the row
when `keyBar && visible && onScreen && solo`: `keyBar` is the device gate (the app passes
`(pointer: coarse)` → desktop never gets it however visible), `visible && onScreen` means this pane's box
is on screen, and `solo` means the grid is showing **one** cell (phone, `tab`, zoom). **Requiring
`active` (focus) would be wrong** — a phone focuses nothing until you tap, so the row would hide behind a
tap (reported from an iPhone; Chrome device emulation did not reproduce it because the pane came up
focused). It sends to **its own pane's `connection`**, so keyboard focus was never needed anyway. **A
split of two, four or nine draws no row, on the focused pane either**: it would take too much of a small
pane. Zooming a pane or going back to one terminal brings it back. Typing needs no row: a tap on any pane
opens the keyboard there. Contract = TC-PDTERM-131, TC-PDTERM-220.

**`onKeyRow(height)` says how much of the screen the row takes.** `TerminalPane` and `TerminalGrid` call it
with the row's drawn height in px whenever that changes, and with 0 when the row goes (a split, another tab,
a closed pane). An app that floats something over the bottom edge needs it: the dashboard lifts its toasts
by the tab bar's height plus this one (`toastOffsets` in `apps/web`), because a toast used to cover the keys.
Contract = TC-PDWEB-494.

### `TerminalPaste` (pasting on a phone)

Drawn by `TerminalPane` with the key row; an app does not place it itself. The terminal's input field is hidden, so a long press
offers no "Paste", and a phone has no Ctrl+V. The Paste key calls `read()`, which reads the clipboard at once
(`adapters/clipboard-read.ts`) and gives the text to the pane:

- The text is cleaned with `pasteText` (`@pdmux/core`): every control character but the tab and the line ends
  is taken out, the bracketed-paste markers with it, so the text cannot end the paste early or press a key.
  `TerminalSurface.paste` then sends it as the engine pastes, as one piece of input. A character that is still
  being built goes out first, and no Enter is added. Without bracketed paste a program gets the line ends as
  Enter, as it does for a paste on a desktop. **A desktop's paste is cleaned the same way**, whether it comes from the
  keys, the browser's menu or the middle button: `terminal-surface.ts` takes the `paste` event before the engine does.
- It is one question to the browser and one paste per press, however often the key is pressed while the browser
  asks. `clipboard.read()` is used where it exists, because it answers for text and pictures at once (Safari
  would show its "Paste" bubble again for a second read); `readText()` is for a browser without it. Text wins
  over a picture, and a picture alone goes the way of `TerminalPicture`. Where the app takes none, it is said to be no text.
- **Where the page may not read** (plain http, an older browser, a permission turned off) a panel opens above
  the row with a field in which the phone's own "Paste" works. What is pasted there goes the same way. What a
  keyboard's own clipboard puts there arrives like typed text, so an **Insert** button shows for it. Before that the
  same place offers **Add picture**, which needs no clipboard. Escape and the close button send nothing.
- **A person who turned the browser's question away gets a line, not the panel.** Both end in the same
  `NotAllowedError`; what tells them apart is the time (`ASKED_MS`).
- **The text belongs to the session the key was pressed in.** When the pane shows another session by the time
  the text arrives, left the screen, or cannot send (`TerminalConnection.canSend`), nothing is sent and a line
  says so. The same line says that the clipboard has no text.
- The text is never logged, stored or put into an error.

The panel and the line lie over the terminal's last rows and never resize it.

### `TerminalPicture` (a picture into a terminal)

Drawn by `TerminalPane` when the app passes `onPicture`; an app does not place it itself. A coding CLI attaches a picture
when its path is pasted, so the app stores the picture on the session's host
([FILE-TRANSFERS.md](FILE-TRANSFERS.md#pictures-put-into-a-session)) and the pane pastes the path.

```ts
onPicture?: (slot: TerminalSlot, picture: Blob, sending: PictureSending) => Promise<PictureAnswer>
// PictureSending = { signal: AbortSignal; onShare(share: 0…1): void }
// PictureAnswer  = { path: string } | { problem: string; again: boolean }
```

- **Four ways in, one `add()`:** a paste that brings a picture and no text (`TerminalSurface.setPastedFiles`), a file dropped
  on the pane, the file picker that `TerminalPaneActionContext.addPicture` opens (for the app's menu), and the phone's Paste
  key with its panel. A pane to view has none of them, and `addPicture` is absent there and in a temporary terminal.
- **What goes in** is `picturePathText(path)` (`@pdmux/core`): an absolute path without control characters, escaped with
  backslashes. Each picture is a paste of its own, with no space around it and no Enter. The next one starts when the one before is in.
- **Ctrl+V is a paste only over a coding CLI** (`runsAiProgram`: `claude`, `codex`, `opencode` and `gemini` in front of the
  session), for text too. In a shell, in an editor and in a program nobody named it stays that program's key, and
  Ctrl+Shift+V pastes text. ⚠ That key never brings a picture: it is "paste without formatting", and Chromium then hands
  the page nothing but text. The browser's menu, the pane's menu and a drop do. On a Mac, an iPhone and an iPad nothing
  changes: they paste with Cmd+V (`ctrlVPastes`).
- **Over `ssh`, `mosh`, `docker`, `podman`, `kubectl`, `sudo` and `su`** (`showsElsewhere`) the line asks first, because
  what runs there may not see this host's files.
- **The line is a row between the terminal and the key row**, so it covers neither. The pane keeps its grid while the line
  shows, as it does for an open keyboard, and the session is not resized.
- **The picture belongs to the session it was put into**, by the check the Paste key uses (`sameTerminal`). When the pane
  shows another session by then, left the screen, or takes no input, nothing is pasted and the line offers **Copy path**.
- The picture is held until it is in or given up. Neither it nor its name is logged, stored or put into an error.

### Reaching earlier output — the gesture and the sheet

**Everything that scrolls a pane is one path: it dispatches a WHEEL EVENT and lets xterm route it.**
A finger drag on the surface and `surface.scrollPages()` (kept for consumers; the product draws no button
for it) end up in the same call, because which of three answers is right is only knowable at that instant
and only xterm knows it (`@xterm/xterm` 5.5.0, `Terminal.ts`):

1. the program asked for wheel mouse reports → one report is encoded for it;
2. else the buffer keeps no scrollback → `ESC[A`/`ESC[B` for the program (this is a multiplexer pane);
3. else → xterm scrolls its own viewport (a `shell` pane's 5000 lines).

⚠ **A gesture must not carry a copy of that routing.** The drag used to hand-roll case 2 and stand down
whenever the program held the mouse — which is the case a coding agent's TUI creates, so a phone had no
gesture at all on the panes this product exists to watch while a desktop wheel worked.

⚠ **Notches, not one large delta — and their SCALE depends on who answers.** A mouse report carries no
magnitude, so the count of events is the whole message. While xterm answers (cursor keys, or its own
viewport) one notch moves three lines, so three rows of finger travel per notch tracks the finger
exactly. A program holding the mouse decides for itself and moves less, so there it is one row per
notch — at three it was reported from a phone as scrolling far too slowly. The ratio cannot be exact by
construction, because nothing ever reports how far the program went. Either way one move is capped at
twelve rows of travel, so a discontinuity (the keyboard opening, a rotation, a re-fit) cannot arrive as
a single jump.

⚠ **Notches leave at a hand's rate, and wait for the pane to answer.** A fling that emitted one
per frame put about ninety reports a second on the wire; no mouse spins that fast, and a program is
free to fold such a burst into a single scroll — one coding agent's TUI does, which is why the same
gesture worked on the pane beside it and not on that one. Worse, sending ahead of a program that
reads input on its own render loop builds a BACKLOG, which arrives later as "it scrolled by itself".
So one notch is outstanding at a time: the next goes when the pane repaints (the only
acknowledgement a terminal offers) or after a ceiling, and the queue is bounded in TIME rather than
in notches. The wait applies only where something can answer — moving xterm's own viewport produces
no output, so waiting there would throttle a plain shell pane that is working fine.

⚠ **A drag on a multiplexer pane whose program is NOT holding the mouse asks for the history rather
than sending cursor keys.** xterm's fallback is right when the full-screen program is the program
and wrong when a multiplexer forwards keys to whatever runs inside it — there the arrow meant as a
scroll walks a coding agent's prompt history. `onScrollbackRequest`'s listener answers `true` when
it has taken the gesture, and then nothing is sent; `vim` in a plain pane is unaffected because a
consumer with no multiplexer answers falsy.

⚠ **A release with speed on it flings.** One-to-one is right for placing the view and wrong for
travelling — an hour of a coding agent's transcript is an hour of dragging — so velocity is measured
over the last moves and decays after the release, feeding the same notch machinery the drag uses.
Flicks compound within 300ms, a finger down stops it (which is what makes it safe to be generous), and
it is bounded three ways rather than trusted: a ceiling per fling, the per-frame cap, and a late frame
is skipped rather than scaled — a backgrounded tab resumes with a gap of seconds.

Two things hold it together: `.pdmux-pane-surface` declares `touch-action: pan-x pinch-zoom` (the
engine must not claim the vertical axis and make `touchmove` uncancellable; pinch-zoom and the
browser's own back gesture stay), and `scrollback: 5000` must stay larger than a pane's rows — on the
normal buffer that is what keeps case 3 reachable instead of case 2 typing `ESC[A` at a shell prompt.

**The output sheet** (`TerminalHistory`, opened from the pane's **Show output** action) shows the same output as selectable
text, and its job is to be honest about what it is holding:

| prop | meaning |
|---|---|
| `lines` | attributed lines, oldest first |
| `scrollback` | `false` = this is one screen, not a history (xterm's alternate buffer) |
| `screenOnly` | the MULTIPLEXER has nothing either: a full-screen program owns the pane |
| `pending` / `failed` | a fetch is in flight / could not be made |

`onReadHistory` (`TerminalGrid`, `TerminalPane`) is the consumer offering to ask the host; returning
`null` means **the ask failed**, and an empty result means the pane really is that short. Both used to
be the same silence, and a sheet showing one screen with a note about the multiplexer's history sent
people to another machine to look for output nobody had kept.

⚠ **A full-screen program's earlier output is not in the multiplexer.** It draws on the pane's
*alternate* screen and tmux keeps history for the normal one, so no capture can produce it — measured
across one fleet: 48 lines of history behind such a pane against 1991 behind a pane whose program prints
normally. The only thing that can show it is the program itself, which is why the gesture above matters
more than the sheet does.

### `TerminalTargetPicker`

| prop | type | description |
|---|---|---|
| `hosts` | `PickerHost[]` | chips for offline hosts are disabled |
| `index` | `number \| null` | the cell that opened it (the first empty cell if absent) |
| `hostId`, `taken`, `anchor`, `width` | — | `taken` = new session names already in use |
| `onApply` | `(target: PickerTarget, index) => void` | `{ hostId, kind: 'attach'\|'new'\|'shell', session }` |
| `onCancel` | `() => void` | |

> `PickerHost.multiplexer` is **optional and defaults to `true`**. `false` means "that host reported
> for itself that it has no multiplexer", and only then are the session list, `new session` and the
> name field locked while `shell` stays open (contract = TC-PDUI-018). A consumer that passes nothing
> behaves exactly as before — reading "unknown" as "absent" would make every older host that does not
> send this field lose its sessions.

### `GitGraph` / `GitRefPanel` / `CommitDetail` / `DiffView`

The consuming Git dock renders repository-only controls, refs, remote status, graph and detail
splitters only for a selected repository. Before that it distinguishes host selection, loading,
an empty repository list and a failed request. Discovery remains available for an empty list;
remote checks require a repository, including after their baseline read. A repository with no
commits still renders its empty graph. The working tree has changes but no committed file-tree
tab. Closing an in-flight file read or choosing a cached file clears loading and invalidates the
previous response, so it cannot reopen a closed file or replace the current file.

The agent decodes Git's C-quoted patch paths, including octal UTF-8 bytes, before emitting
per-file patches. It handles rename headers and preserves literal backslashes in actual names
without changing the host's Git configuration. For previously stored collector output,
`normalizeDiffFilePaths` in core repairs recognizable joined quoted headers at API read time
and in the dock, so an older server can still supply readable files to a newer desktop.
This compatibility pass does not rewrite stored objects or decode ordinary relative names.
Ambiguous legacy fragments are left unchanged rather than guessing a different filename.

| Component | Key props | Callbacks |
|---|---|---|
| `GitGraph` | `commits`, `refs`, `uncommitted` (core `uncommittedSummary()`), `uncommittedLabel`, `head`, `selectedSha`, `formatDate` | `onSelect(sha)` — the uncommitted row is `sha === 'uncommitted'` |

> The `selectedSha` row gets `aria-current="true"` and is drawn with **a colour different from hover,
> a leading accent bar and a bold subject** (contract = TC-PDUI-149). At first selection and hover
> shared a colour and it became "I cannot tell which commit I am looking at" — the row whose detail is
> open is the source of that detail, so it has to be identifiable in the list.

| `GitRefPanel` | `head: RepoHead`, `refs: RefInput[]` | — (a read-only panel) |
| `CommitDetail` | `commit`, `detail`, `pending` (core `pendingNote()`), `loading`, `formatDate`, `height` | — |
| `DiffView` | `files`, `note` | — |

These are read-only — actions like checkout, merge and fetch are **absent, not disabled**.

**`CommitDetail.height`** — `null` (the default) means content height (giving a one-line commit message
a fixed frame leaves empty space below it). Dragging the row handle sets it to that pixel value and
adds `data-pdmux-sized="true"` — a marker so the stylesheet grants a larger share of the column (75%)
only to **a panel somebody deliberately grew**. The cap is not taste but an **invariant**: the graph
must not be crushed into uselessness and the page must not start scrolling
([`ARCHITECTURE.md`](ARCHITECTURE.md) §7). Persistence is the consumer's — the dashboard dock uses the
stored layout (`dockDetailHeight`), a detached window uses local state (so that window's proportions do
not follow into the dock).

**`GitRefPanel`** — if the graph answers "what happened", this panel answers "**where am I and what is
unpushed**", which is why a person opens the graph at all. Row chips cannot answer it — a diverged
branch may be nowhere near a visible row.

- `head: RepoHead` = `{ branch?, sha?, detached?, upstream?, ahead?, behind?, gone?, path? }`.
  **The panel does not guess what HEAD tracks** — the caller joins it and passes it in (in the app,
  `repoHead()` in `map.ts`).
- `refs: RefInput[]` are grouped into **local / remote / tags** by core's `groupRefs()`, with counts in
  the headings. Local puts **diverged branches first** (what needs attention rises).
- A row is name + `↑n ↓n` + a short sha. Colours match the row chips (local green, remote blue, tags
  amber).
- **`gone` is said loudly as a badge** — the branch is here but its upstream has disappeared, and no
  number expresses that. The HEAD box marks it too with `data-gone="true"`.
- Remote rows carry an "as of the last fetch" note — the collector **does not fetch** (that would be
  writing to somebody else's checkout).
- It is **its own scroll container** (`min-height:0; overflow:auto`). Hundreds of tags do not lengthen
  the page.
- Its width is `clamp(150px, 34%, 260px)` and it is **hidden below 640 px** (in a narrow column the
  graph comes first).

### `FileExplorer` / `FileIcon`

One directory of a host, as a table. Deliberately **not** a tree: `FileTree` folds a chain of
single-child directories into one row and only knows a directory exists if a file inside it does —
both right for a commit's changed files and wrong for browsing, where an empty directory is a real
thing and the levels are what somebody came to walk.

| Component | Key props | Callbacks |
|---|---|---|
| `FileExplorer` | `dir: FsDirView`, `path`, `loading`, `unavailable`, `idle`, `selected`, `file`, `image`, `previewPath`, `previewHeader?: Snippet`, `previewContent?: Snippet`, `sort: FsSort`, `columns: FsColumns`, `scheme`, `formatDate`, `selectable`, `checkDisabledReason(entry)` | `onOpenDir(path)`, `onSelect(name, mode)`, `onCheck(name, mode: CheckMode)`, `onCheckAll(names)`, `onClosePreview()`, `onSort(key)`, `onColumnResize(key, delta, commit, panelWidth)` |
| `FileIcon` | `name`, `dir`, `open`, `root`, `scheme` | — |

**The listing arrives sorted.** `onSort` reports the **key** that was clicked and nothing else; the
consumer applies core's `nextFsSort()` and hands back a reordered `dir`. That is not ceremony — the
consumer owns the selection, and a shift-click range is computed on **array index**, so a component
that reordered rows for display would make a range select different files from the ones the person
dragged between.

**Checkboxes are opt-in, and a checkbox never navigates.** `selectable` draws a checkbox in front of
every row and a select-all box in the header. A click on a box reports `onCheck(name, 'toggle')`, or
`'range'` with Shift; the consumer owns the selection and the anchor a range starts from, exactly as
it does for `onSelect`. A plain click on the name keeps its meaning (a folder opens, a file is
selected). Cmd/Ctrl-click toggles and Shift-click selects a range for either kind, without navigating.
Choosing several folders never requires a mode in which a folder cannot be opened.
`checkDisabledReason(entry)` returns why an entry cannot be checked (or `null`): its box is disabled,
the reason becomes the tooltip and accessible description, and select-all skips it. `onCheckAll`
reports the selection the header asks for: every checkable entry shown, in screen order, or `[]`
when they are all checked already. The header box is checked when every checkable entry is
selected and `indeterminate` when some are. After a click the box is redrawn from `selected`, so a
consumer that declines a toggle never leaves a box drawn checked over an unselected entry.

With checkboxes the row is the `li` (`.pdmux-files-item`, carrying `data-pdmux-entry`,
`data-pdmux-selected` and the kind marks) and it holds two controls, the checkbox's label and the
`.pdmux-files-row` button, because a checkbox cannot be nested in a button. The box costs the name
column `FS_CHECK_W` plus one gap and nothing more: the component decides which number columns fit
on `fsColumnRoom(listingWidth, selectable)` and reports that same room to `onColumnResize`, so a
narrow panel folds a number column instead of squeezing the name (TC-PDUI-231). On a coarse pointer
rows and the header are at least 32 px high and the box's label spans the full row height.

The box is painted after shadcn's Checkbox with one deliberate difference: an unchecked box is
bordered in `--pdmux-muted`, not `--input`, because its border is the control's only boundary and
must clear 3:1 against the row (WCAG 1.4.11). Measured in headless Chromium: `--input` gave 1.27:1
on the app's light row and 1.57:1 in its dark theme; `--pdmux-muted` gives 4.83:1 and 6.75:1. A
disabled box is dashed, filled with `--pdmux-hover` and faded, so it never reads as an empty
enabled one (TC-PDUI-232).

**The app owns extended previews.** `previewPath` gives the panel its title and visibility;
`previewHeader` and `previewContent` let the consuming app provide tabs, download controls and native
viewers without importing its design system into this package. Omitting them keeps the existing
`file`/`image` preview. The dashboard uses core's `previewableAs` classification and keys its content
by host and file, so switching a file stops media and discards stale text responses. See
[file previews](FILE-TRANSFERS.md#previews) for supported formats and boundaries.

**Column widths are pixels the consumer holds, and the clamp is core's.** `onColumnResize` reports a
delta measured **from where the gesture started** (add it to the width the gesture started from — a
base latch; adding it to the current width compounds every pointer move) together with the listing's
measured width, which `setFsColumnWidth()` needs to keep the name column above its floor when the dock
is narrow. Which columns fit is `visibleFsColumns()`, derived from the current widths rather than from
a breakpoint: one viewport holds a 420 px dock and a full-width window at the same time.

**The header lives inside the scroll box, stuck to its top.** Above it, the header would be as wide as
the panel while the rows are as wide as the panel minus the scrollbar, and every column would sit a
scrollbar to the right of its own values (TC-PDUI-224).

**`0` means "the host did not say", not zero.** `modified` and `mode` arrive as `0` from a failed stat
or from an agent older than the field, and the columns render `—`. A size of `0` is a real empty file.

**`scheme` is a prop because the package cannot read the theme.** The app switches with `mode-watcher`,
whose signal is a class on the document, and `prefers-color-scheme` disagrees with it the moment
somebody picks a theme their OS does not use. Nine of the vendored icons have a light-background twin
upstream and the scheme chooses between them — `file_type_yaml` is `#ffe885` alone, luminance 0.90,
invisible on a light card.

> ⚠ **The icons are vscode-icons under CC BY-SA 4.0 and must stay unmodified.** Recolouring one makes
> it Adapted Material and ShareAlike would reach this repository, which is Apache-2.0. So the
> `data-pdmux-file-kind` palette colours the **name** and never the icon, and the vendored SVGs are not
> minified, re-pathed or merged. `THIRD-PARTY-NOTICES.md` carries the attribution;
> `packages/ui/src/icons/vscode-icons/SOURCE.md` carries the tag and a digest per file. The one
> transformation `tools/build-file-icons.mjs` applies is prefixing element ids with the icon's name —
> a technical modification CC BY-SA §2(a)(4) permits, and a necessary one: seven upstream icons declare
> gradients as `id="a"`, and inlined into one document a `.rb` and a `.zip` would steal each other's.

---

## 3. The terminal adapter (transport belongs to the app)

```ts
interface TerminalAdapter {
  open(target: { slotId; hostId; kind: 'session' | 'shell'; session?; cols; rows }):
    TerminalConnection | Promise<TerminalConnection>;
}
interface TerminalConnection {
  send(data: string): void;
  mouse?(report: { button: number; x: number; y: number }): void;   // a mouse report that is no text; absent = dropped
  resize(cols: number, rows: number): void;
  onData(cb: (data: string) => void): () => void;   // the return value unsubscribes
  onExit(cb: (code: number | null) => void): () => void;
  close(): void;
}
```

```ts
// the built-in adapter for demos and tests (panes work with no server)
import { EchoTerminalAdapter } from '@pdmux/ui';
const adapter = new EchoTerminalAdapter();
```

The app implements the WebSocket adapter. There is only one rule to respect — **buffer output that
arrives before `onData` is subscribed** (the built-in echo adapter does). Otherwise the connection
banner disappears.

---

## 4. Verification

```bash
bun run --cwd packages/core test     # pure logic
bun run --cwd packages/ui test       # components (jsdom)
bun run --cwd packages/ui test:geometry                      # browser geometry (opt-in)
PDMUX_BROWSER_CHANNEL=chrome bun run --cwd packages/ui test:geometry   # use an installed Chrome (no download)
```

---

## 5. Explanations: the circled i (the web app)

The pages of `apps/web` keep their explanations behind a circled i (`InfoHint`), not in the open. These
components belong to the app, not to this package. `apps/web/test/explanations.test.ts` enforces the rule and
reads its lists from `apps/web/test/explanations.json`.

### What goes where

1. **Stays on the page**, where a person sees it without asking: the state of a thing; the format and the limits
   of a field, and what an empty field means; errors; warnings about what is lost, opened or cannot be undone;
   what to do when a list is empty; the one line people choose by (a card, a step, a row of a list in which every
   row would need a hint); why a control is disabled.
2. **Goes behind the circled i**: what a thing is, why it is there, and background only some people need.
3. **Is dropped**, with its key: a text that only repeats its label.

A text that does two of these is two keys, one for each half.

**A price, a limit that stops something, and something deleted, replaced, interrupted or linked belong to the first group**, also
when the rest of the text explains: *Each run costs model usage.* stands on the page, how the estimate is made does not. Write one
short line for it. In the settings of a workflow step that line is `nodeRules` when it is about the whole step, and
`fieldRules` or `typeFieldRules` when it is about one field. The one exception is the menu of a pane, which has no sentences.

A hint says **three sentences at most** and holds **no link and no button**: one shown by the pointer closes when
the pointer leaves it. One card, one field group or one menu has **at most three hints**. When it needs more,
write better labels, keep one line on the page, or join the texts in one hint at the group's title. Texts with
one anchor are paragraphs of one hint: `text={[copy.what, copy.why]}`.

### The markup

`label` is the words of the title or the label the hint stands beside. The button is called "Help: {label}".

**Beside a title.** In a row that may be narrow the title truncates and the hint does not.

```svelte
<div class="flex min-w-0 items-center gap-1">
  <h2 class="min-w-0 truncate text-sm font-medium">{copy.title}</h2>
  <InfoHint label={copy.title} text={copy.help} />
</div>
```

**Beside a label.** The negative margin keeps the row as high as the label, so a field with a hint lines up with
the field next to it. On touch the target is 44px and the margin goes; give a neighbour without a hint
`pointer-coarse:min-h-11` on its label's row.

```svelte
<div class="flex items-center gap-1">
  <Label for="folder">{copy.folder}</Label>
  <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.folder} text={copy.folderHelp} /></span>
</div>
```

**A field that was described by the text** keeps its description: the hint holds the text under the id for a
screen reader. What stays on the page is named as well.

```svelte
<span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.folder} text={copy.folderHelp} descriptionId="folder-help" /></span>
…
<Input id="folder" aria-describedby="folder-help folder-format" />
<p id="folder-format" class="text-muted-foreground text-xs">{copy.folderFormat}</p>
```

**A dialog or a sheet.** The hint stands beside the title, not inside it, because the title names the window. The
description stays for a screen reader. `focusPastHint` keeps the focus off the hint when the window opens:
without it the window opens on the hint and not on its first field. The header has `min-w-0` because a dialog is a
grid, and a child of a grid does not shrink below its title.

```svelte
<Dialog.Content onOpenAutoFocus={focusPastHint}>
  <Dialog.Header class="min-w-0">
    <div class="flex min-w-0 items-center gap-1 pe-8">
      <Dialog.Title class="min-w-0 truncate">{copy.title}</Dialog.Title>
      <span class="-my-3 inline-flex"><InfoHint label={copy.title} text={copy.help} /></span>
    </div>
    <Dialog.Description class="sr-only">{copy.help}</Dialog.Description>
  </Dialog.Header>
```

**An item of a menu.** The circled i is an item of its own at the end of the same row: the arrow keys reach it,
choosing it keeps the menu open, and the first press elsewhere in the menu only closes the text.

```svelte
<InfoHintMenuRow label={copy.wake} text={copy.wakeHelp}>
  {#snippet children(descriptionId)}
    <DropdownMenu.CheckboxItem aria-describedby={descriptionId} {checked}>{copy.wake}</DropdownMenu.CheckboxItem>
  {/snippet}
</InfoHintMenuRow>
```

An explanation that holds only at times, such as why the item cannot be used now, is `undefined` the rest of the time: the
circled i comes and goes with it, and the item stays where the focus is. No sentence stands under an item of a menu.

**A card in a loop.** The label is the card's own name, so that the buttons of a list differ for a screen reader,
and an id carries the row's key.

```svelte
{#each cards as card (card.id)}
  <div class="flex min-w-0 items-center gap-1">
    <h3 class="min-w-0 truncate text-sm font-medium">{card.title}</h3>
    <InfoHint label={card.title} text={card.help} descriptionId={`card-help-${card.id}`} />
  </div>
  <Switch aria-describedby={`card-help-${card.id}`} aria-label={card.title} />
{/each}
```

### When the check fails

- *"Put it behind an InfoHint, or write … why it stays"*: the page draws a text that looks like an explanation.
  Move it, or add its key to `stays` with one of `state`, `format`, `danger`, `error`, `empty`, `choice`, `once` (a page people
  pass through once, such as signing in or adding a first host, says what comes next).
- *"stays on the page … and … has it behind a hint only"*: a state, a format, an error or a warning went behind a
  circled i. Put it back; only what people choose by (`choice`) may be in both places.
- *"speaks of a price, a limit, or something stopped, deleted, replaced or linked, behind a circled i"*: say that in one short
  line on the page, and write under `consequences` the key of the text behind the hint with the key of that line. When the line stands
  where the thing happens, write `elsewhere <key>`. When the words are there but nobody loses, pays or is stopped, write `nothing`;
  when the label beside the hint says it already, `named`. ⚠ The check reads the English words and takes your reason at its word: a
  limit said in other words, and a warning nobody wrote, it does not find.
- *"more than three sentences behind one circled i"*: the paragraphs of one hint count together.

---

## 6. The colour of something that waits (the web app)

`docs/DESIGN.md` lists the status colours. `warning` is kept for what a person has to do: a question, an
approval, a session somebody has to free. Something that goes on by itself is `info`, also while it waits: for
a time, for a free place, for a command that is not ready yet.
