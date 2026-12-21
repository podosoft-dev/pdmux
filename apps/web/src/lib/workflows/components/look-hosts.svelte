<script lang="ts">
  /**
   * What a look at the hosts found: first whether it was clear which one to take and why not, then the hosts in the order they
   * are tried, each with what that order and the reasons go by. The first few are always in sight, since the reasons are about
   * the first and the one after it; the rest come with a press.
   *
   * ⚠ NO COLOUR. The run goes on either way, and a busy host is nothing a reader of the run has to act on.
   */
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { LookHostLine, LookView } from "../look-view";

  let { view, stepId }: { view: LookView; stepId: string } = $props();

  /** Up to this many are drawn at once; of more, only the first ones. */
  const ALL = 5;
  const FIRST = 3;

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView.look);
  const shown = $derived(view.hosts.length <= ALL ? view.hosts : view.hosts.slice(0, FIRST));
  const rest = $derived(view.hosts.slice(shown.length));
  const panel = $derived(`look-hosts-${stepId}`);
  let open = $state(false);
</script>

<!-- Names, accounts and tags are another machine's or a person's text: each keeps its own direction. -->
{#snippet row(host: LookHostLine, at: number)}
  <li class="flex min-w-0 gap-2" data-testid="workflow-look-host">
    <!-- As wide for 50 as for 1: the names keep one left line. -->
    <span class="text-muted-foreground w-5 shrink-0 tabular-nums">{at}.</span>
    <div class="grid min-w-0 gap-0.5">
      <bdi class="min-w-0 font-medium wrap-anywhere" data-testid="workflow-look-name">{host.name}</bdi>
      {#if host.blocked}<p class="break-words" data-testid="workflow-look-blocked">{host.blocked}</p>{/if}
      {#if host.facts.length > 0}
        <dl class="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 tabular-nums">
          {#each host.facts as fact (fact.key)}
            <div class="flex min-w-0 gap-1" data-key={fact.key}><dt class="text-muted-foreground shrink-0">{fact.label}</dt><dd class="min-w-0 wrap-anywhere"><bdi>{fact.value}</bdi>{#if fact.note}<span class="text-muted-foreground">, {fact.note}</span>{/if}</dd></div>
          {/each}
        </dl>
      {/if}
    </div>
  </li>
{/snippet}

<section class="grid min-w-0 gap-2 text-xs" data-testid="workflow-look">
  {#if view.lead}
    <div class="grid min-w-0 gap-1">
      <p class="text-foreground text-sm break-words" data-testid="workflow-look-lead">{view.lead}</p>
      {#if view.reasons.length > 0}
        <ul class="grid min-w-0 list-disc gap-0.5 ps-4 text-sm" data-testid="workflow-look-reasons">
          {#each view.reasons as reason, index (index)}<li class="break-words">{reason}</li>{/each}
        </ul>
      {/if}
    </div>
  {/if}
  {#if view.title}
    <div class="grid min-w-0 gap-1.5">
      <p class="text-muted-foreground break-words" data-testid="workflow-look-title">{view.title}</p>
      <ol class="grid min-w-0 gap-2" data-testid="workflow-look-list">
        {#each shown as host, index (index)}{@render row(host, index + 1)}{/each}
      </ol>
      {#if rest.length > 0}
        <!-- The text starts on the list's line; the hover reaches 8px past it on both sides. -->
        <Button
          variant="ghost"
          size="sm"
          class="hover:bg-state-hover aria-expanded:bg-transparent aria-expanded:hover:bg-state-hover dark:hover:bg-state-hover relative -mx-[9px] h-auto min-h-7 min-w-0 justify-start py-1 pr-8 pl-2 text-left text-xs font-medium whitespace-normal tabular-nums pointer-coarse:min-h-11"
          aria-expanded={open}
          aria-controls={open ? panel : undefined}
          onclick={() => (open = !open)}
          data-testid="workflow-look-toggle"
        >
          <span class="min-w-0">{fmt(copy.others, { count: rest.length })}</span>
          <ChevronDownIcon class={["text-muted-foreground absolute top-1/2 right-2 size-3.5 -translate-y-1/2 motion-safe:transition-[rotate]", open && "rotate-180"]} aria-hidden="true" />
        </Button>
        {#if open}
          <ol id={panel} class="grid min-w-0 gap-2" start={shown.length + 1} data-testid="workflow-look-rest">
            {#each rest as host, index (index)}{@render row(host, shown.length + index + 1)}{/each}
          </ol>
        {/if}
      {/if}
      {#if view.more}<p class="text-muted-foreground" data-testid="workflow-look-more">{view.more}</p>{/if}
    </div>
  {/if}
</section>
