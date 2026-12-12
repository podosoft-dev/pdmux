<script lang="ts" module>
  /**
   * One value a phone hides with `hideBelow`, repeated for the row. Every item is one line.
   * A value (a date, an address, a number) must be shown whole: the row's full width fits a
   * date and time even at 320 px. `text` marks free text (a name, a description, a
   * message), which may end with an ellipsis. Either shows in full on hover; the phone
   * table spec checks that only free text is ever cut.
   */
  export type RowDetail = { label: string; value: string; text?: boolean; class?: string };
</script>

<script lang="ts">
  import { cn } from "#lib/utils.js";

  /**
   * The columns a phone hides, repeated for the row: one line per item. Render it in
   * DataTable's `details` snippet, which puts it below the row across every column; hidden
   * from `md` up, where the columns themselves show.
   *
   * ⚠ `w-0 min-w-full` keeps a long name from widening the table. A cell of an auto-layout
   * table is as wide as its longest unbreakable line, so a `nowrap` text would otherwise
   * push the table past the screen; with no width of its own the list takes the row's width.
   */
  let { items, class: className }: { items: RowDetail[]; class?: string } = $props();
</script>

<dl data-testid="row-details" class={cn("text-muted-foreground w-0 min-w-full text-xs md:hidden", className)}>
  {#each items as item (item.label)}
    <div data-slot="row-detail" class={cn("flex min-w-0 gap-1", item.class)}>
      <dt class="shrink-0">{item.label}</dt>
      <dd
        data-free-text={item.text ? "" : undefined}
        class="min-w-0 truncate"
        title={item.value}
      >
        {item.value}
      </dd>
    </div>
  {/each}
</dl>
