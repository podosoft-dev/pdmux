# Design principles

The shared look of this app: which tokens to use, the type scale, how states,
buttons, page headers, popups and lists look, and the checks that keep them.
PodoKit's admin console follows these rules, and so should every screen you add.
PodoKit manages this file; `podo update` keeps it current.

## Why

Without shared rules every screen makes its own choices, and together they stop
reading as one product. Every button, badge and heading gets the same visual
weight, so nothing says what to do first. Each feature brings its own status
colours, so green means "done" on one screen and "online" on the next, and red
means both "failed" and "delete". Type sizes drift by a pixel per screen until a
page uses nine of them. Popups open popups until the one in front is three deep
and Escape closes the wrong one. Each rule below exists to stop one of these;
when a rule seems wrong for your screen, weigh it against the problem it
prevents rather than guessing at its intent.

## Colour tokens

Colour comes from the theme only. The theme sets a few base colours
(`--background`, `--foreground`, `--card`, `--primary`, `--muted-foreground`,
`--border`, …) in `apps/web/src/app.css`, and an admin can switch them at runtime
with a theme preset. Everything below is derived from those, so it works with
every preset, light and dark.

| Token | Tailwind utility | Use it for |
|---|---|---|
| `--background` | `bg-background` | The page |
| `--card` | `bg-card` | Cards and popups |
| `--surface` | `bg-surface` | A quiet panel, a table's head row |
| `--surface-recess` | `bg-surface-recess` | Wells, tracks, the neutral chip |
| `--line-soft` | `border-line-soft` | Dividers inside a panel; `--border` for outlines |
| `--state-hover` | `bg-state-hover` | A row under the pointer |
| `--state-selected` | `bg-state-selected` | The selected row or item |
| `--track` | `bg-track` | The empty part of a bar, loading placeholders |
| `--scrim` | `bg-scrim` | Behind a popup: it darkens, never blurs |
| `--foreground` | `text-foreground` | Body text |
| `--muted-foreground` | `text-muted-foreground` | Secondary text, labels, counts |
| `--destructive` | `bg-destructive` | The background of a delete button only |

Never write a raw colour (`#3b82f6`, `rgb(…)`, `bg-[#…]`) or a Tailwind palette
class (`text-red-600`, `bg-emerald-100`) in a component. Error text is
`text-status-danger`, never `text-destructive`: a failed, blocked or invalid
state is a status, and a delete action is the component's `variant="destructive"`. If a colour is missing,
add a token in `apps/web/src/app.extensions.css` and use that.

## Status

One set of status colours for the whole app. Each reaches 4.5:1 as text on
`--background` and `--card` in every preset.

| Kind | Token | Utility | Means |
|---|---|---|---|
| success | `--status-success` | `text-status-success` | Done, connected, succeeded, active |
| warning | `--status-warning` | `text-status-warning` | Waiting for a person, needs attention |
| danger | `--status-danger` | `text-status-danger` | Failed, disconnected, blocked |
| info | `--status-info` | `text-status-info` | In progress, for your information |
| idle | `--status-idle` | `text-status-idle` | Resting, off, not set |

Draw a state with the status chip, `#lib/components/status-chip.svelte`:

```svelte
<StatusChip kind="success" icon={CircleCheckIcon}>{t.users.active}</StatusChip>
```

A coloured chip mixes `--status-soft` (10% light, 16% dark) of its colour into
the background; its text is the status colour. The `idle` chip is neutral: text
in `--foreground`, icon in `--muted-foreground`, on `--surface-recess`. A role or
a category that is not a state is an `idle` chip, never a coloured one.

### The attention badge

A count that asks a person to act (approvals waiting, items that need you) is a
solid badge: `bg-attention text-attention-foreground`, a circle for one digit, a
pill from two, `99+` above 99. Use it for nothing else. A count that only counts
stays in `text-muted-foreground`.

## Type

Six sizes, three weights.

| Size | Utility | Use it for |
|---|---|---|
| 11px | `text-2xs` | Badges, group labels |
| 12px | `text-xs` | Secondary information, descriptions, table head labels |
| 13px | `text-ui` | The default: rows, buttons, body text |
| 14px | `text-sm` | Dialog body, form input text |
| 16px | `text-base` | Section titles, the title of a dense screen, phone inputs |
| 20px | `text-xl` | The page title |

- Weights are 400 (`font-normal`) and 500 (`font-medium`); titles use 600
  (`font-semibold`). Never 700 or above.
- Do not use other sizes (`text-lg`, `text-2xl` and up, `text-[15px]`).
- One font, `--font-sans`, for text, inputs and buttons alike. To use your own,
  set it in `apps/web/src/app.extensions.css`; PodoKit does not ship font files:

  ```css
  @theme {
    --font-sans: "Inter Variable", ui-sans-serif, system-ui, sans-serif;
  }
  ```

## Buttons

- **One filled primary button per screen**: the screen's main action. Every other
  action is `outline`, `secondary` or `ghost`.
- A delete is quiet (`ghost` or `outline` text) on the page; the filled
  `destructive` button belongs to the confirm dialog that asks about it.
- Sizes: 28px compact (`size="sm"`), 32px default, 44px on touch.

## Page header

Every page has one header, the same everywhere:
`[back] Title status ………… actions`, with tabs directly underneath. A top-level
page (one in the main navigation) has no back button. Use
`#lib/components/page-header.svelte`:

```svelte
<PageHeader title={t.users.title}>
  {#snippet actions()}<Button onclick={add}><PlusIcon />{t.users.addUser}</Button>{/snippet}
</PageHeader>
```

`description`, `back`, `status` and `tabs` are optional. The title is 20px at
600 and carries no icon. The title is never squeezed out: it keeps at least
16rem (or the whole row, when narrower), and on a phone the actions wrap onto
their own line below it; a title longer than the row ends with an ellipsis.

## Popups

There are four kinds, and only four:

1. **Menu**: a list of actions or choices next to the control that opened it.
2. **Confirm**: 400px wide, one question, Cancel and the action.
3. **Edit panel**: from the right, 480px, to create or edit one thing.
4. **Settings window**: tabs on the left, content on the right.

Rules for all of them:

- Never put a list or table in a popup; give it a page.
- Never open a popup over a popup. The one exception is a confirm.
- Buttons: Cancel first, then the main action; a delete goes at the far left.
- The page behind is darkened with `--scrim`, never blurred. The managed
  `app.css` sets this for every shadcn overlay (`[data-slot$="-overlay"]`:
  dialog, sheet, alert dialog, drawer), so an overlay added with the shadcn CLI
  follows it without edits to `ui/**`; `tests/ui/overlays.ui.spec.ts` (with
  `admin-dashboard`) checks a dialog and a sheet.
- On a phone, a popup is a sheet from the bottom or a full screen.
- A settings window shows Cancel and Save only on tabs that have something to
  save. A tab whose changes apply at once says so and offers only Close.

## Lists

- Every list or table uses the shared `DataTable` (sortable head, pagination in
  the footer). Rows are 44px with 13px text; the head row is 36px on `bg-surface`
  with 12px labels.
- Every line of a row starts at the same x as its name.
- The toolbar above a list is one quiet row: the search group first (field,
  input and button, 32px), the filters after it, no box and no row headings. On
  a phone the search group takes the first row and each filter starts at the
  same left edge. Without search or filters there is no toolbar.
- A table never scrolls sideways on a phone. It shows its two or three most
  useful columns; give the others `hideBelow` (`"sm"`, `"md"`, `"lg"`, `"xl"`),
  and `DataTable` hides them in the head and in every row. Repeat what a phone
  hides with `#lib/components/row-details.svelte` (with `admin-dashboard`) in
  `DataTable`'s `details` snippet, or in the row's menu, so nothing is out of
  reach. The details are a line of their own below the row, across every
  column: inside one cell they get a third of the screen and a date is cut.
- A repeated value is one line and whole: a date, a time, an address or a
  number never breaks inside itself and is never cut, at 390px or at 320px.
  `RowDetails` puts each item on its own line. Mark free text, such as a name or
  a description, with `text: true`: it may end with an ellipsis (the whole text
  is its tooltip). Show a date without seconds on a phone:
  `formatDateTime(value, { short: true })`.
- The pager under a table shows only its arrows on a phone.
- The row's own cells wrap on a phone, anywhere if they must, so a long address
  in the first column cannot widen the table.

## Explanations

A sentence under a control costs room every day and helps once. Before you write one,
ask in this order:

1. Does it only repeat the name? Leave it out.
2. Would a better name make it unnecessary? Change the name.
3. Does somebody who does not know it make a mistake or get stuck? It **stays on the
   page**: a state, an error, the values and the limits a field accepts, what an empty
   field means, a warning, why something is unavailable, what to do about an empty list,
   the one line people choose by in a list of choices.
4. Everything else (what a thing is, why it is there, background) goes **behind the
   circled i**, `#lib/components/info-hint.svelte` (with `admin-dashboard`).

A text that does both is two messages, one for each half. A hint has at most three
sentences and no link or button, and one card, field group or menu has at most three
hints. On a screen people pass once (sign-in, first setup), keep the text on the page.

```svelte
<div class="flex min-w-0 items-center gap-1">
  <h2 class="min-w-0 truncate text-base font-semibold">{t.title}</h2>
  <InfoHint label={t.title} text={t.help} />
</div>
```

- `label` is the words it stands beside: the button is called "Help: …". Put it next to
  the heading or the `Label`, never inside.
- `text` is one text or a list of paragraphs.
- A field keeps its description: give the hint a `descriptionId` and name that id in the
  field's `aria-describedby`, together with what stays on the page.
- A label's line does not grow: the hint has a negative margin, and on touch its 44px
  pressable area lies over the line.
- A dialog or sheet with a hint beside its title takes `onOpenAutoFocus={focusPastHint}`
  (exported by the same file). Otherwise it opens with the hint's text over it.
- In a menu use `#lib/components/info-hint-menu-row.svelte`. The circled i is a menu item
  of its own there, so the arrow keys reach it:

```svelte
<InfoHintMenuRow label={t.wake} text={t.wakeHelp}>
  {#snippet children(descriptionId)}
    <DropdownMenu.CheckboxItem aria-describedby={descriptionId} {checked}>{t.wake}</DropdownMenu.CheckboxItem>
  {/snippet}
</InfoHintMenuRow>
```

## Empty, loading and error

One look each, everywhere:

- **Empty**: a muted icon, one sentence that says what is missing, and at most
  one outline button that leads to where it can be created.
- **Loading**: placeholder bars on `bg-track` in the shape of the content.
  Not a spinner in the middle of the page.
- **Error**: one sentence in `text-status-danger` on a danger-soft panel, with a
  Retry button. Never show an internal error code or a stack trace; map the
  API's `error.code` to a translated sentence.

## Touch

On a touch device, everything you can press is at least 44px tall and wide. The
visible shape may be smaller (36px) if the pressable area is 44px.

## Icons

- Lucide (`@lucide/svelte`) only. Never a text character as an icon
  (`✕`, `×`, `▸`, `⇞`, `✓`).
- 16px (`size-4`) by default, 14px (`size-3.5`) inside lists, 20px in a phone's
  bottom tabs.
- The words stay the accessible name; the icon is `aria-hidden`.

## Layout and navigation

- **One set of top-level destinations**, three to five of them. The desktop
  navigation and the phone's bottom tabs show the same set, and the current one
  is always marked. Bottom tabs are sections of the app, never views of one
  screen.
- **Navigation goes to screens.** Things that open a popup (settings, the account
  menu) sit apart from it, at the end of the sidebar or in the header.
- **Content first.** The thing the user came for (a table, an editor, a
  terminal, a canvas) gets the room. Count the rows of chrome above it and
  remove what does not earn its place. A side column collapses with one control.
  Below about 1200px, side panels open over the content instead of squeezing it.
  When you change a shell, measure the share of the viewport the content gets
  and keep that number in a test.
- **One shell for product screens**: the same page header, the same paddings and
  the same maximum widths everywhere.

## Sizes

| What | Size |
|---|---|
| List row (dense lists, side panels) | 30px; 44px on touch |
| Table row (`DataTable`) | 44px |
| Toolbar above a list | 40px |
| Control heights | 28px compact, 32px default, 44px touch |
| Icons | 16px default, 14px in lists, 20px in phone bottom tabs |
| Side panel (dock) | 360px |
| Edit panel | 480px |
| Confirm dialog | 400px |
| Phone header | 44px |
| Phone bottom tabs | 52px plus the safe area (`env(safe-area-inset-bottom)`) |
| Admin sidebar | 256px |
| Admin header | 56px |

## Words

- The same thing has the same name everywhere: a menu entry, the breadcrumb and
  the title of the page it opens use the same word, in every locale ("Sessions",
  not "Sessions" in the menu and "User sessions" on the page). With
  `admin-dashboard`, `lib/admin/nav-titles.test.ts` checks PodoKit's pages in
  every locale, and `tests/ui/admin-nav-titles.ui.spec.ts` walks the admin menu,
  your own entries included, and compares each entry with the page it opens.
- Plain words. Say what happened and what to do next, not how the system works.
- No internal codes on screen: no error codes, enum keys, role keys or IDs where
  a person reads. Map them to translated words.
- That includes the audit log. PodoKit names its own actions; name the actions
  your app records in your catalogue, `apps/web/src/lib/i18n/catalogs/app/<code>.json`,
  under `auditActions`, with the dots of the code as underscores, in every
  locale:

  ```json
  { "auditActions": { "invoice_paid": "Paid an invoice" } }
  ```

  The app catalogue merges after the modules', so the page finds your name before
  it falls back to showing the code.
- Every string is in every locale, added in the same change.
- Dates and times are in the app's language, never the browser's: format them
  with `formatDateTime` from `#lib/i18n` (with `admin-dashboard`), which uses the
  active app locale and the site timezone on the server and in the browser alike.
  Do not call `toLocaleString(undefined, …)` or `Intl.DateTimeFormat()` without a
  locale: a Korean screen in an English browser then prints an English date, and
  the server and the browser can disagree at hydration.

## Contrast

All text reaches **4.5:1** against what it sits on (WCAG 2.2, 1.4.3), in light
and dark and in every theme preset. Two shipped tests prove it:

- `apps/web/src/lib/design/contrast.test.ts` checks the tokens in `app.css`.
- `apps/web/src/lib/site/themes.test.ts` (with `admin-dashboard`) checks every
  theme preset in both modes.

They check body and secondary text on the page and on cards, the label of the
filled primary button, each status colour as text and inside its chip, the idle
chip and the attention badge. To check your own colours, use the same helper:

```ts
import { contrastFailures, readCustomProperties } from "#lib/design/contrast.js";
expect(contrastFailures({ ...readCustomProperties(css, ":root"), primary: "#0f766e" })).toEqual([]);
```

Run them with `bun run --cwd apps/web test`.

## Design-rules check

`apps/web/src/lib/design/design-rules.test.ts` fails when a covered component:

- names a Tailwind palette colour (`text-red-600`, `bg-emerald-100/50`, `bg-white`);
- writes a raw colour into its styling (`bg-[#123456]`, `style="color: #f00"`, a
  colour in a `<style>` block);
- uses a type size outside the scale (`text-lg`, `text-2xl`, `text-[15px]`);
- uses a weight of 700 or more (`font-bold`);
- colours text with `text-destructive` (also `hover:text-destructive/80`): use
  `text-status-danger` for a failed, blocked or invalid state, and the
  component's `variant="destructive"` for a delete action. `bg-destructive`
  stays allowed.

Each failure says what to use instead.

Which files it covers is yours to decide, in `apps/web/design-rules.json`:

```json
{
  "include": ["src/routes/(admin)/**/*.svelte", "src/lib/components/**/*.svelte"],
  "exclude": ["src/lib/components/ui/**"],
  "tiers": ["managed", "assembled"],
  "baseline": {}
}
```

- `include` and `exclude` are globs relative to `apps/web`.
- `tiers` limits the check to files with that ownership tier in
  `.podokit/files.lock`. The default covers only the files PodoKit manages, so an
  update never starts failing on your code. Add `"owned"` to check your own
  screens too, and add their folders to `include`.
- `baseline` records violations that already exist, per file. The check fails
  only on a violation that is not in it, so you can adopt the rules first and fix
  old screens later. To record the current state as the baseline:

  ```bash
  DESIGN_RULES_UPDATE_BASELINE=1 bun run --cwd apps/web test -- design-rules
  ```

  Commit the result, and let the baseline shrink as you fix things; do not grow
  it to make a new screen pass.

## Adopting these rules in an existing app

After `podo update` has added `docs/DESIGN.md`:

1. Read `docs/DESIGN.md` once, end to end.
2. Copy the "Design principles" section into your `AGENTS.md`. The file is
   owned, so the update never writes it: the plan lists it as `review` ("the
   template changed", or "differs from this version's template" when the lock
   does not yet record its template). `podo diff AGENTS.md` shows the section (under "Code
   style", before "i18n & errors").
3. Bring your owned screens that PodoKit generated up to date the same way,
   with `podo diff <path>`: with `admin-dashboard`, the pages and the layout
   under `apps/web/src/routes/(admin)/` and `routes/setup-2fa/`. Until then the
   admin specs skip, with the reason, the checks on those pages' new markup,
   and the back-to-home link stays in the sidebar; the ported layout draws it
   in its header and passes `backLink={false}` to the sidebar.
4. Move the app's own colours to tokens: define them in `:root` and `.dark` in
   `apps/web/src/app.extensions.css`, map them in `@theme`, and replace raw
   colours and palette classes in components with the utilities.
5. Put your screens under the design-rules check: add their globs to `include`
   and `"owned"` to `tiers` in `apps/web/design-rules.json`.
6. Record the baseline once with `DESIGN_RULES_UPDATE_BASELINE=1 bun run --cwd
   apps/web test -- design-rules`, commit it, and shrink it screen by screen.
7. After changing any colour, run `bun run --cwd apps/web test` again so the
   contrast tests check it.
8. Review each changed screen at desktop width and at 390px, in light and dark,
   with real data in it.
9. Find the owned pages that hide, restyle or select PodoKit's markup from the
   outside, for example a page that wraps a managed component and hides its
   title with `[&>div>h1]:hidden`. That markup is not a promise: when an update
   changes it (the account page's `h1` became the shared page header), the rule
   stops matching and nothing fails. Target the documented hooks instead
   (`data-slot="page-header"`, `data-slot="status-chip"`,
   `data-testid="row-details"`), and look at those pages again after every
   update.
