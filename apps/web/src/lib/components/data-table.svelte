<script lang="ts" module>
  import type { Snippet } from "svelte";
  import type { LucideIcon } from "@lucide/svelte";
  import { cn } from "#lib/utils.js";

  export type DataTableBreakpoint = "sm" | "md" | "lg" | "xl";
  export type DataTableColumn<Row> = {
    key: string;
    label: string;
    // A Lucide icon drawn before the label, the way Notion marks a property's
    // type: 14 px and muted, hidden from assistive technology, so the label stays
    // the header's accessible name. Use the same icon for the same concept in
    // every table (docs/development.md, "Data tables"); leave it out for an
    // actions column. Ignored when `head` is set.
    icon?: LucideIcon;
    // Header content in place of the label and sort button, such as a
    // select-all checkbox. Give it its own accessible name.
    head?: Snippet;
    sortable?: boolean;
    class?: string;
    hideBelow?: DataTableBreakpoint;
    // Value used for client-side sorting (defaults to row[key]). Use for nested
    // or derived fields, e.g. (s) => s.user.email.
    value?: (row: Row) => string | number | boolean | Date | null | undefined;
  };
  export type SortState = { key: string; dir: "asc" | "desc" };
  export type DataTableRowContext = {
    cellClass: (columnKey: string) => string | undefined;
  };

  const HIDE_BELOW_CLASS: Record<DataTableBreakpoint, string> = {
    sm: "max-sm:hidden",
    md: "max-md:hidden",
    lg: "max-lg:hidden",
    xl: "max-xl:hidden",
  };

  // A row's cells come from the page's snippet, so the table hides the cells of
  // a `hideBelow` column by position. Tailwind only generates classes it finds
  // written out, hence the literal list: the first twelve columns.
  const HIDE_CELL_BELOW_CLASS: Record<DataTableBreakpoint, string[]> = {
    sm: ["max-sm:[&>td:nth-child(1)]:hidden", "max-sm:[&>td:nth-child(2)]:hidden", "max-sm:[&>td:nth-child(3)]:hidden", "max-sm:[&>td:nth-child(4)]:hidden", "max-sm:[&>td:nth-child(5)]:hidden", "max-sm:[&>td:nth-child(6)]:hidden", "max-sm:[&>td:nth-child(7)]:hidden", "max-sm:[&>td:nth-child(8)]:hidden", "max-sm:[&>td:nth-child(9)]:hidden", "max-sm:[&>td:nth-child(10)]:hidden", "max-sm:[&>td:nth-child(11)]:hidden", "max-sm:[&>td:nth-child(12)]:hidden"],
    md: ["max-md:[&>td:nth-child(1)]:hidden", "max-md:[&>td:nth-child(2)]:hidden", "max-md:[&>td:nth-child(3)]:hidden", "max-md:[&>td:nth-child(4)]:hidden", "max-md:[&>td:nth-child(5)]:hidden", "max-md:[&>td:nth-child(6)]:hidden", "max-md:[&>td:nth-child(7)]:hidden", "max-md:[&>td:nth-child(8)]:hidden", "max-md:[&>td:nth-child(9)]:hidden", "max-md:[&>td:nth-child(10)]:hidden", "max-md:[&>td:nth-child(11)]:hidden", "max-md:[&>td:nth-child(12)]:hidden"],
    lg: ["max-lg:[&>td:nth-child(1)]:hidden", "max-lg:[&>td:nth-child(2)]:hidden", "max-lg:[&>td:nth-child(3)]:hidden", "max-lg:[&>td:nth-child(4)]:hidden", "max-lg:[&>td:nth-child(5)]:hidden", "max-lg:[&>td:nth-child(6)]:hidden", "max-lg:[&>td:nth-child(7)]:hidden", "max-lg:[&>td:nth-child(8)]:hidden", "max-lg:[&>td:nth-child(9)]:hidden", "max-lg:[&>td:nth-child(10)]:hidden", "max-lg:[&>td:nth-child(11)]:hidden", "max-lg:[&>td:nth-child(12)]:hidden"],
    xl: ["max-xl:[&>td:nth-child(1)]:hidden", "max-xl:[&>td:nth-child(2)]:hidden", "max-xl:[&>td:nth-child(3)]:hidden", "max-xl:[&>td:nth-child(4)]:hidden", "max-xl:[&>td:nth-child(5)]:hidden", "max-xl:[&>td:nth-child(6)]:hidden", "max-xl:[&>td:nth-child(7)]:hidden", "max-xl:[&>td:nth-child(8)]:hidden", "max-xl:[&>td:nth-child(9)]:hidden", "max-xl:[&>td:nth-child(10)]:hidden", "max-xl:[&>td:nth-child(11)]:hidden", "max-xl:[&>td:nth-child(12)]:hidden"],
  };

  /** Classes for a body row that hide the cells of each `hideBelow` column. */
  export function getDataTableRowClass<Row>(columns: DataTableColumn<Row>[]): string {
    return columns
      .flatMap((column, index) => (column.hideBelow ? [HIDE_CELL_BELOW_CLASS[column.hideBelow][index] ?? ""] : []))
      .filter(Boolean)
      .join(" ");
  }

  export function getDataTableColumnClass<Row>(
    column: DataTableColumn<Row>,
  ): string | undefined {
    return cn(column.class, column.hideBelow ? HIDE_BELOW_CLASS[column.hideBelow] : undefined);
  }

  // Shared page size for all admin tables — sized so a desktop viewport shows a
  // full list at a glance (rather than the old 5-row pages). Change it here to
  // retune every table at once.
  export const DEFAULT_PAGE_SIZE = 15;
</script>

<script lang="ts" generics="Row">
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import TablePagination from "#lib/components/table-pagination.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import ChevronUpIcon from "@lucide/svelte/icons/chevron-up";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronsUpDownIcon from "@lucide/svelte/icons/chevrons-up-down";

  // The one table used across the admin console: sortable headers + a shared
  // pagination footer, which stays in view when the columns scroll sideways. Two modes:
  //  - client (default): pass all `rows`; sorting + paging happen here.
  //  - manual (server): set manualSort/manualPagination, pass `total`, and refetch
  //    in `onChange` using the emitted sort + page.
  type Props = {
    columns: DataTableColumn<Row>[];
    rows: Row[];
    row: Snippet<[Row, DataTableRowContext]>; // renders the <Table.Cell>s for one row
    // What a phone hides with `hideBelow`, repeated for the row (usually a
    // <RowDetails>). Drawn below the row across its full width, below `md` only.
    details?: Snippet<[Row]>;
    getKey?: (row: Row, index: number) => string | number;
    empty?: string;
    ariaLabel?: string;
    sort?: SortState | null;
    manualSort?: boolean;
    page?: number;
    perPage?: number; // 0 => no pagination footer
    total?: number; // server total (defaults to rows.length)
    label?: string;
    manualPagination?: boolean;
    onChange?: (state: { sort: SortState | null; page: number }) => void;
  };
  let {
    columns,
    rows,
    row,
    details,
    getKey = (_r, i) => i,
    empty = "No data.",
    ariaLabel,
    sort = $bindable(null),
    manualSort = false,
    page = $bindable(1),
    perPage = 0,
    total,
    label,
    manualPagination = false,
    onChange,
  }: Props = $props();

  function toggle(col: DataTableColumn<Row>): void {
    if (!col.sortable) return;
    sort =
      sort?.key === col.key
        ? { key: col.key, dir: sort.dir === "asc" ? "desc" : "asc" }
        : { key: col.key, dir: "asc" };
    if (!manualPagination) page = 1;
    onChange?.({ sort, page });
  }

  function cellClass(columnKey: string): string | undefined {
    const column = columns.find((candidate) => candidate.key === columnKey);
    return column ? getDataTableColumnClass(column) : undefined;
  }

  const rowContext: DataTableRowContext = { cellClass };
  const rowHideClass = $derived(getDataTableRowClass(columns));

  // The sort arrows' size, so an icon never makes a header taller than its row.
  const COLUMN_ICON_CLASS = "text-muted-foreground size-3.5";

  function cmp(a: unknown, b: unknown): number {
    if (a == null && b == null) return 0;
    if (a == null) return -1;
    if (b == null) return 1;
    if (typeof a === "number" && typeof b === "number") return a - b;
    if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  }

  const sorted = $derived.by(() => {
    if (manualSort || !sort) return rows;
    const active = sort;
    const col = columns.find((c) => c.key === active.key);
    const read = (r: Row) => (col?.value ? col.value(r) : (r as Record<string, unknown>)[active.key]);
    const factor = active.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => cmp(read(a), read(b)) * factor);
  });
  const view = $derived.by(() =>
    perPage && !manualPagination ? sorted.slice((page - 1) * perPage, page * perPage) : sorted,
  );
  const count = $derived(total ?? rows.length);
</script>

<div data-slot="data-table" class={cn("overflow-hidden rounded-lg border", view.length === 0 && "@container")}>
  <Table.Root aria-label={ariaLabel}>
    <Table.Header class="bg-surface">
      <Table.Row class="hover:bg-transparent">
        {#each columns as col (col.key)}
          <Table.Head
            class={cn("text-muted-foreground h-9 text-xs font-medium", col.sortable && !col.head && "pointer-coarse:h-11", getDataTableColumnClass(col))}
            aria-sort={sort?.key === col.key ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
          >
            {#if col.head}
              {@render col.head()}
            {:else if col.sortable}
              <Button variant="ghost" size="sm" class="-mx-2 h-auto gap-1 px-2 py-1 text-xs font-medium pointer-coarse:min-h-11 pointer-coarse:min-w-11" onclick={() => toggle(col)}>
                {#if col.icon}<LabelIcon icon={col.icon} class={COLUMN_ICON_CLASS} />{/if}
                {col.label}
                {#if sort?.key === col.key}
                  {#if sort.dir === "asc"}<ChevronUpIcon class="size-3.5" />{:else}<ChevronDownIcon class="size-3.5" />{/if}
                {:else}
                  <ChevronsUpDownIcon class="size-3.5 opacity-40" />
                {/if}
              </Button>
            {:else if col.icon}
              <!-- align-top: the icon would otherwise become the span's baseline
                   and push the label off the line it shares with other headers. -->
              <span class="inline-flex items-center gap-1 align-top">
                <LabelIcon icon={col.icon} class={COLUMN_ICON_CLASS} />{col.label}
              </span>
            {:else}
              {col.label}
            {/if}
          </Table.Head>
        {/each}
      </Table.Row>
    </Table.Header>
    <Table.Body>
      {#each view as r, i (getKey(r, i))}
        <!-- On a phone a cell wraps, anywhere if it must (a long address), so a
             row never scrolls sideways; wider screens keep one line per cell. -->
        <Table.Row class={cn("text-ui h-11 [&>td]:py-1 max-md:[&>td]:whitespace-normal max-md:[&>td]:wrap-anywhere", details && "max-md:border-b-0", rowHideClass)}>{@render row(r, rowContext)}</Table.Row>
        {#if details}
          <!-- ⚠ A row of its own, not a list inside the first cell: a phone gives that
               cell a third of the screen, which cut a date and time ("Expires 12/1…").
               Spanning every column, a value gets the row's full width. -->
          <Table.Row data-slot="row-details-row" class="hover:bg-transparent md:hidden">
            <Table.Cell colspan={columns.length} class="pt-0 pb-2">{@render details(r)}</Table.Cell>
          </Table.Row>
        {/if}
      {:else}
        <Table.Row>
          <!-- ⚠ As wide as the frame, not as the table, and it stays there (100cqw is the
               frame's width): on a phone a sentence on one line, or the headers alone, made
               the table wider than the screen, which cut a message centred on the table. -->
          <Table.Cell colspan={columns.length} class="p-0">
            <div class="text-muted-foreground text-ui sticky left-0 w-[100cqw] px-2 py-8 text-center whitespace-normal wrap-anywhere">{empty}</div>
          </Table.Cell>
        </Table.Row>
      {/each}
    </Table.Body>
  </Table.Root>
  <!-- Every DataTable ends with its pager, inside the same frame. ⚠ Not in a `tfoot`: that
       scrolls sideways with the columns, and on a phone the page buttons were out of view. -->
  {#if perPage}
    <div data-slot="data-table-pager" class="border-t p-2">
      <TablePagination
        {count}
        {perPage}
        bind:page
        {label}
        onPageChange={manualPagination ? (p) => onChange?.({ sort, page: p }) : undefined}
      />
    </div>
  {/if}
</div>
