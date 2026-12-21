---
name: podokit-design
description: Use for ANY UI work in apps/web — a new page, component, dialog, list, form, empty or error state, or a change to colours, type, spacing, buttons or icons. Applies PodoKit's design principles (docs/DESIGN.md) and runs the design checks.
---

# Build UI that follows the design principles

The full guide is `docs/DESIGN.md`. Work through this list for every UI change.

## Use

- **Colour tokens only**: `bg-background`, `bg-card`, `bg-surface`,
  `bg-surface-recess`, `border-border`, `border-line-soft`, `bg-state-hover`,
  `bg-state-selected`, `bg-track`, `bg-scrim`, `text-foreground`,
  `text-muted-foreground`. A missing colour becomes a new token in
  `apps/web/src/app.extensions.css`.
- **Page header**: every page starts with `#lib/components/page-header.svelte`
  (title, optional back link, status, actions, tabs underneath). No icon in the
  title. A top-level page has no back link.
- **States**: `#lib/components/status-chip.svelte` with `success`, `warning`,
  `danger`, `info` or `idle`. Roles and categories are `idle` chips.
- **Counts that ask a person to act**: one `bg-attention text-attention-foreground`
  badge. Counts that only count stay `text-muted-foreground`.
- **Lists**: the shared `DataTable` (see the podokit-data-table skill when the
  admin-dashboard module is installed); never a list inside a popup.
- **Explanations**: leave out a sentence that repeats the name. What somebody needs in
  order not to make a mistake or get stuck stays on the page; the rest goes behind
  `#lib/components/info-hint.svelte` (with the admin-dashboard module).
- **Type**: `text-2xs` 11, `text-xs` 12, `text-ui` 13 (default), `text-sm` 14,
  `text-base` 16, `text-xl` 20 (page title). `font-medium` for emphasis,
  `font-semibold` for titles.
- **Layout**: content first — the table, editor or canvas gets the room; keep
  chrome above it to a few rows, and side panels open over it below about 1200px.
- **Navigation**: the same 3–5 destinations on desktop and in the phone's bottom
  tabs; settings and account open popups and sit apart from them.
- **Icons**: Lucide, `size-4` (14px `size-3.5` in lists), `aria-hidden`, with the
  words as the accessible name.

## Do not

- Write a Tailwind palette class (`text-red-600`, `bg-emerald-50`, `bg-white`) or a
  raw colour (`#…`, `rgb(…)`, `bg-[#…]`, a colour in `style=`).
- Show an internal code, role key or enum value where a person reads; use the
  translated word, and the same word in the menu and the page title.
- Use `text-lg`, `text-2xl` and larger, `text-[15px]`, or `font-bold`.
- Colour text with `text-destructive`: error text is `text-status-danger`, a delete
  action is `variant="destructive"`.
- Put a second filled primary button on a screen. Other actions are `outline`,
  `secondary` or `ghost`; the filled `destructive` button lives only in the
  confirm dialog.
- Open a popup over a popup (a confirm is the one exception), or blur the page
  behind a popup.
- Use a text character as an icon (`✕`, `▸`, `✓`), or make a touch target smaller
  than 44px.
- Edit `src/lib/components/ui/**`; wrap it instead.

## Check

1. `bun run --cwd apps/web test` runs the contrast tests and the design-rules check. A new
   violation fails it. Fix the code; do not grow the baseline in
   `apps/web/design-rules.json` to make a new screen pass.
2. If you changed colours, the contrast tests must stay green: all text at least
   4.5:1 in light and dark.
3. Render the screen and look at it in light **and** dark, at desktop width and
   at 390px, with real data in it. Check that nothing is cut off, overlaps or
   collapses to zero width.
4. Every new string is in every locale.
