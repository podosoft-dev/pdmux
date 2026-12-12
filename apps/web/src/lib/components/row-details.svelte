<script lang="ts" module>
  /**
   * One value a phone hides with `hideBelow`, repeated inside the row. `text` marks free
   * text (a description, a message) that may wrap; every other value (a date, an address,
   * a number) stays on one line and ends with an ellipsis when it is too long.
   */
  export type RowDetail = { label: string; value: string; text?: boolean; class?: string };
</script>

<script lang="ts">
  import { cn } from "#lib/utils.js";

  /**
   * The columns a phone hides, repeated in the row: one line per item, below the row's
   * first cell. Hidden from `md` up, where the columns themselves show.
   *
   * ⚠ `w-0 min-w-full` keeps a one-line value from widening the table. A cell of an
   * auto-layout table is as wide as its longest unbreakable line, so a `nowrap` value would
   * otherwise push the table past the screen; with no width of its own the list takes the
   * cell's width and the value is cut with an ellipsis instead.
   */
  let { items, class: className }: { items: RowDetail[]; class?: string } = $props();
</script>

<dl data-testid="row-details" class={cn("text-muted-foreground w-0 min-w-full text-xs md:hidden", className)}>
  {#each items as item (item.label)}
    <div data-slot="row-detail" class={cn("flex min-w-0 gap-1", item.class)}>
      <dt class="shrink-0">{item.label}</dt>
      <dd
        data-free-text={item.text ? "" : undefined}
        class={item.text ? "min-w-0 break-words" : "min-w-0 truncate whitespace-nowrap"}
        title={item.text ? undefined : item.value}
      >
        {item.value}
      </dd>
    </div>
  {/each}
</dl>
