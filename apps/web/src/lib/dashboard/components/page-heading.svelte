<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  import type { Snippet } from "svelte";
  import type { LucideIcon } from "@lucide/svelte";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import DashboardBack from "./dashboard-back.svelte";
  import InfoHint from "./info-hint.svelte";
  /**
   * `icon`: the page's mark before its title, Notion-style — the same icon the menu entry that
   * leads here carries, so the place and the way to it read as one thing. Decorative: the title
   * is the heading's whole accessible name.
   */
  let { title, help, testId, icon: Icon, children }: { title: string; help?: string; testId?: string; icon?: LucideIcon; children?: Snippet } = $props();
  const settings = useSettings();
  const embedded = $derived(settings?.open ?? false);
</script>

<div class="flex shrink-0 flex-wrap items-center justify-between gap-3">
  <div class="flex min-w-0 items-center gap-3">
    {#if !embedded}<DashboardBack />{/if}
    <div class="flex min-w-0 items-center gap-1">
      <svelte:element this={embedded ? "h2" : "h1"} class="flex min-w-0 items-center gap-2 text-2xl font-semibold" data-testid={testId}>
        {#if Icon}<LabelIcon icon={Icon} size="page" />{/if}
        <span class="min-w-0 break-words">{title}</span>
      </svelte:element>
      {#if help}<InfoHint label={title} text={help} />{/if}
    </div>
  </div>
  {#if children}{@render children()}{/if}
</div>
