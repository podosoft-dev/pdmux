<script lang="ts">
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import * as Pagination from "#lib/components/ui/pagination/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  // Shared table footer: a count label plus shadcn-svelte pagination. The pager
  // is always shown (even for a single page or an empty list) so the footer stays
  // consistent across tables. Bind `page` (1-based). For server-side lists pass
  // `onPageChange` to refetch; client-side lists just bind.
  //
  // The shadcn-svelte primitives fall back to fixed English text and labels, so
  // this wrapper passes the translated ones instead of editing `ui/pagination`.
  // A page button's `aria-label` ("Page 2") is set by bits-ui after ours, so its
  // translated name comes from `aria-labelledby`, which takes precedence.
  type Props = {
    count: number;
    perPage?: number;
    page?: number;
    label?: string;
    onPageChange?: (page: number) => void;
  };
  let { count, perPage = 5, page = $bindable(1), label, onPageChange }: Props = $props();

  const i18n = getI18n();
  const uid = $props.id();
  const last = $derived(Math.max(1, Math.ceil(count / perPage)));

  // With many pages the pager holds up to nine 32px items and no longer fits a
  // 320px phone. There it shows the first, the current, and the last page, and
  // the page that alone would be missing between two of those.
  function shownOnPhone(value: number, current: number): boolean {
    return (
      value === 1 ||
      value === last ||
      value === current ||
      (value === 2 && current === 3) ||
      (value === last - 1 && current === last - 2)
    );
  }
</script>

<!-- ⚠ At 320 px the label, the words and three page buttons were 330 px in a 286 px
     table, so the whole table scrolled sideways. A phone shows the arrows only (the
     buttons keep their names) and the pager moves below the label if it must. -->
<div class="flex flex-wrap items-center justify-between gap-2">
  {#if label}
    <span class="text-muted-foreground text-ui shrink-0 whitespace-nowrap">{label}</span>
  {/if}
  <Pagination.Root
    count={Math.max(count, 1)}
    {perPage}
    bind:page
    {onPageChange}
    aria-label={i18n.t.pagination.label}
  >
    {#snippet children({ pages, currentPage })}
      <Pagination.Content>
        <Pagination.Item>
          <Pagination.PrevButton aria-label={i18n.t.pagination.previousPage}>
            <ChevronLeftIcon class="size-4" />
            <span class="max-sm:hidden">{i18n.t.pagination.previous}</span>
          </Pagination.PrevButton>
        </Pagination.Item>
        {@const crowded = pages.length > 5}
        {#each pages as p (p.key)}
          {#if p.type === "ellipsis"}
            <Pagination.Item><Pagination.Ellipsis /></Pagination.Item>
          {:else}
            <Pagination.Item class={crowded && !shownOnPhone(p.value, currentPage) ? "max-sm:hidden" : undefined}>
              <Pagination.Link page={p} isActive={currentPage === p.value} aria-labelledby={`${uid}-page-${p.value}`}>
                <span id={`${uid}-page-${p.value}`} class="sr-only">{fmt(i18n.t.pagination.page, { page: p.value })}</span>
                <span aria-hidden="true">{p.value}</span>
              </Pagination.Link>
            </Pagination.Item>
          {/if}
        {/each}
        <Pagination.Item>
          <Pagination.NextButton aria-label={i18n.t.pagination.nextPage}>
            <span class="max-sm:hidden">{i18n.t.pagination.next}</span>
            <ChevronRightIcon class="size-4" />
          </Pagination.NextButton>
        </Pagination.Item>
      </Pagination.Content>
    {/snippet}
  </Pagination.Root>
</div>
