---
name: podokit-data-table
description: Use when building ANY list or table view in this project (users, sessions, orders, any collection) — including inside dialogs. PodoKit requires the shared DataTable component; never assemble a table by hand.
---

# Build a list with the shared DataTable

**Every** list/table in this project must use `#lib/components/data-table.svelte`
(`DataTable`) — it provides sortable headers and a footer pagination, consistently.
Do **not** assemble `Table.Root` / `Table.Header` / `Table.Body` by hand, and don't
put pagination outside the table. For the page around it (page header, status
chips, tokens), follow the podokit-design skill.

```svelte
<script lang="ts">
  import TypeIcon from "@lucide/svelte/icons/type";
  import AtSignIcon from "@lucide/svelte/icons/at-sign";
  import ShieldUserIcon from "@lucide/svelte/icons/shield-user";
  import DataTable from "#lib/components/data-table.svelte";
  import { cn } from "#lib/utils.js";
  const columns = [
    { key: "name", label: "Name", icon: TypeIcon, sortable: true },
    { key: "email", label: "Email", icon: AtSignIcon, sortable: true },
    { key: "role", label: "Role", icon: ShieldUserIcon, sortable: true, hideBelow: "md" },
  ];
  let { rows } = $props();   // Svelte 5 runes only
</script>

<DataTable {columns} {rows} ariaLabel="Users" label="{rows.length} users">
  {#snippet row(item, { cellClass })}
    <Table.Cell class={cellClass("name")}>{item.name}</Table.Cell>
    <Table.Cell class={cellClass("email")}>{item.email}</Table.Cell>
    <Table.Cell class={cn(cellClass("role"), "text-muted-foreground")}>{item.role}</Table.Cell>
  {/snippet}
</DataTable>
```

- **Client data** (bounded): pass `rows`; DataTable sorts/paginates internally.
- **Server data** (huge lists): use `manualSort` + `manualPagination` + `total`
  + `onChange` (re-fetch with `sortBy`/`sortDirection`/`page`).
- Nested/derived sort keys: give the column a `value` accessor.
- Responsive columns: set `hideBelow` to `sm`, `md`, `lg`, or `xl`; `DataTable`
  hides that column in the head and, by position, in every row (`cellClass`
  still works). Never repeat the responsive class by hand. A table never
  scrolls sideways on a phone: keep two or three columns at 390px and repeat
  the hidden values with `<RowDetails>` in the `details` snippet (a line below
  the row across every column, `data-testid="row-details"`) or in its menu.
- Header icons: give every data column an `icon` (a Lucide component), drawn
  14 px and muted before the label the way Notion marks a property's type.
  It is hidden from assistive technology, so the label stays the header's
  name. Reuse the icon the other tables give the same concept: name/title
  `Type`, email `AtSign`, role `ShieldUser`, status `CircleDot`, any date or
  time `Calendar`, IP `Globe`, device `MonitorSmartphone`, user/actor/author
  `User`, action/event `Zap`, count `Hash`, notification channel `Radio`,
  notification target `BellRing` (the full table is in `docs/development.md`,
  "Data tables"). Leave it out of the actions column.
- Header controls such as a select-all checkbox: pass a `head` snippet on the
  column; it replaces the label, icon, and sort button. Give the control an
  aria-label.
- Give each table an `ariaLabel` and scope Playwright locators to that table.
- No footer needed: `perPage={0}`.
- **Search & filters**: put the shared `table-toolbar.svelte` (`TableToolbar`)
  above the DataTable. Filters + search apply together on the Search button/Enter
  (don't query on every keystroke); the search field is a `select` of columns.

The `/admin/users` page is the reference implementation (server offset paging);
`/admin/sessions` shows keyset paging with a cursor. See `docs/development.md`
("Data tables", "Search & filters") on the PodoKit repo.
