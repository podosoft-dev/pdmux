<script lang="ts">
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import * as Pagination from "#lib/components/ui/pagination/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  // Shared table footer: a count label plus shadcn-svelte pagination. The pager
  // is always shown (even for a single page or an empty list) so the footer stays
  // consistent across tables. Bind `page` (1-based). For server-side lists pass
  // `onPageChange` to refetch; client-side lists just bind.
  //
  // The shadcn-svelte primitives fall back to fixed English text and labels, so
  // this wrapper passes the translated ones instead of editing `ui/pagination`.
  type Props = {
    count: number;
    perPage?: number;
    page?: number;
    label?: string;
    onPageChange?: (page: number) => void;
  };
  let { count, perPage = 5, page = $bindable(1), label, onPageChange }: Props = $props();

  const i18n = getI18n();
</script>

<div class="flex items-center justify-between gap-2">
  {#if label}
    <span class="text-muted-foreground shrink-0 text-sm whitespace-nowrap">{label}</span>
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
            <span>{i18n.t.pagination.previous}</span>
          </Pagination.PrevButton>
        </Pagination.Item>
        {#each pages as p (p.key)}
          {#if p.type === "ellipsis"}
            <Pagination.Item><Pagination.Ellipsis /></Pagination.Item>
          {:else}
            <Pagination.Item>
              <Pagination.Link page={p} isActive={currentPage === p.value}>{p.value}</Pagination.Link>
            </Pagination.Item>
          {/if}
        {/each}
        <Pagination.Item>
          <Pagination.NextButton aria-label={i18n.t.pagination.nextPage}>
            <span>{i18n.t.pagination.next}</span>
            <ChevronRightIcon class="size-4" />
          </Pagination.NextButton>
        </Pagination.Item>
      </Pagination.Content>
    {/snippet}
  </Pagination.Root>
</div>
