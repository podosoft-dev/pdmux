<script lang="ts">
  /**
   * One home list's empty, loading and error looks (`docs/DESIGN.md`): placeholder bars on
   * `bg-track` while the first read is out, one danger sentence with Retry when a read failed
   * (the list stays under it: what is on screen may be incomplete, not wrong), and the empty
   * sentence only when the read succeeded and there is nothing — "nothing is waiting" is a claim.
   */
  import type { Component, Snippet } from "svelte";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  let {
    state,
    empty,
    emptyText,
    emptyIcon = CircleCheckIcon,
    failedText,
    onRetry,
    rows = 1,
    children,
  }: {
    state: "loading" | "failed" | "ok";
    empty: boolean;
    emptyText: string;
    emptyIcon?: Component<{ class?: string; "aria-hidden"?: "true" }>;
    failedText: string;
    onRetry: () => void;
    rows?: number;
    children: Snippet;
  } = $props();
  const i18n = getI18n();
  const EmptyIcon = $derived(emptyIcon);
</script>

{#if state === "loading"}
  <div class="grid gap-2 py-1" aria-busy="true" data-pdmux-home-state="loading">
    {#each { length: rows } as _, index (index)}
      <div class="bg-track h-16 rounded-lg"></div>
    {/each}
  </div>
{:else}
  {#if state === "failed"}
    <div class="text-status-danger mb-2 bg-[color-mix(in_oklab,var(--status-danger)_var(--status-soft),var(--background))] flex items-center gap-2 rounded-md px-3 py-2 text-ui" role="alert" data-pdmux-home-state="failed">
      <span class="min-w-0 flex-1">{failedText}</span>
      <Button size="sm" variant="outline" class="h-7 pointer-coarse:h-11" onclick={onRetry}>{i18n.t.overview.home.retry}</Button>
    </div>
  {/if}
  {#if empty && state === "ok"}
    <p class="text-muted-foreground flex items-center gap-2 px-2 py-3 text-ui" data-pdmux-home-state="empty">
      <EmptyIcon class="size-4 shrink-0" aria-hidden="true" />{emptyText}
    </p>
  {:else if !empty}
    {@render children()}
  {/if}
{/if}
