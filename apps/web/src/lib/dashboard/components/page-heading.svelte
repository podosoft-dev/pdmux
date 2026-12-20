<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  import type { Snippet } from "svelte";
  import type { LucideIcon } from "@lucide/svelte";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import DashboardBack from "./dashboard-back.svelte";
  /**
   * `icon`: the page's mark before its title, Notion-style — the same icon the menu entry that
   * leads here carries, so the place and the way to it read as one thing. Decorative: the title
   * is the heading's whole accessible name.
   */
  let { title, testId, icon: Icon, children }: { title: string; testId?: string; icon?: LucideIcon; children?: Snippet } = $props();
  const settings = useSettings();
  /**
   * Inside the settings window the window's own head names the tab and holds its explanation
   * (`settings-dialog.svelte`), so the heading stays for screen readers and the actions stay on screen.
   */
  const embedded = $derived(settings?.open ?? false);
</script>

{#snippet heading()}
  <svelte:element this={embedded ? "h2" : "h1"} class={["flex min-w-0 items-center gap-2 text-xl font-semibold", embedded ? "sr-only" : ""]} data-testid={testId}>
    {#if Icon}<LabelIcon icon={Icon} size="page" />{/if}
    <span class="min-w-0 break-words">{title}</span>
  </svelte:element>
{/snippet}

{#if embedded && !children}
  <!-- Nothing of it is drawn, so it takes no row of its own. -->
  {@render heading()}
{:else}
<div class="flex shrink-0 flex-wrap items-center justify-between gap-3">
  <div class="flex min-w-0 items-center gap-3">
    {#if !embedded}<DashboardBack />{/if}
    {@render heading()}
  </div>
  {#if children}{@render children()}{/if}
</div>
{/if}
