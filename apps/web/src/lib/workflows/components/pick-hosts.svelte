<script lang="ts">
  /**
   * The hosts a "pick a session" step did not take, each with why, and the sessions on them with theirs. Closed at first when
   * there are several, with their number in sight: a step that took a session is opened for that session. Open from the start when
   * the step found none, since why is then what a person came for.
   *
   * ⚠ NO COLOUR. A host that was behind another one, or that people keep busy, is nothing to act on.
   */
  import { untrack } from "svelte";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.js";
  import type { PickHosts, PickLine } from "../pick-view";

  let { view, stepId }: { view: PickHosts; stepId: string } = $props();

  const panel = $derived(`pick-hosts-${stepId}`);
  let pressed = false;
  // ⚠ DECIDED ONCE, when the list is first drawn: a waiting step looks again and again, and a second host that turns up must not
  // close the list under its reader.
  let open = $state(untrack(() => view.foundNone || (view.hosts.length === 1 && view.more === null)));
  /** The step gave up while its line was open: the reasons come out, unless the reader has closed them. */
  $effect.pre(() => {
    if (view.foundNone && !pressed) open = true;
  });
  function press(): void {
    pressed = true;
    open = !open;
  }
</script>

<!-- A name from another machine: its direction is isolated, so that it cannot reorder the words beside it. -->
{#snippet line(one: PickLine, host: boolean)}
  <p class="flex min-w-0 flex-wrap gap-x-2">
    <bdi class={["min-w-0 wrap-anywhere", host && "font-medium"]} data-testid="workflow-pick-name">{one.name}</bdi>
    <span class={["min-w-0 break-words", !host && "text-muted-foreground"]} data-testid="workflow-pick-why">{one.why}</span>
  </p>
{/snippet}

<section class="grid min-w-0 gap-1 text-xs" data-testid="workflow-pick-hosts">
  <!-- The text starts on the detail's line; the hover reaches 8px past it on both sides. -->
  <Button
    variant="ghost"
    size="sm"
    class="hover:bg-state-hover aria-expanded:bg-transparent aria-expanded:hover:bg-state-hover dark:hover:bg-state-hover relative -mx-[9px] h-auto min-h-7 min-w-0 justify-start py-1 pr-8 pl-2 text-left text-xs font-medium whitespace-normal tabular-nums pointer-coarse:min-h-11"
    aria-expanded={open}
    aria-controls={open ? panel : undefined}
    onclick={press}
    data-testid="workflow-pick-toggle"
  >
    <span class="min-w-0">{view.title}</span>
    <ChevronDownIcon class={["text-muted-foreground absolute top-1/2 right-2 size-3.5 -translate-y-1/2 motion-safe:transition-[rotate]", open && "rotate-180"]} aria-hidden="true" />
  </Button>
  {#if open}
    <ul id={panel} class="grid min-w-0 gap-2" data-testid="workflow-pick-list">
      {#each view.hosts as host, index (index)}
        <li class="grid min-w-0 gap-0.5" data-testid="workflow-pick-host">
          {@render line(host, true)}
          {#if host.sessions.length > 0}
            <ul class="grid min-w-0 gap-0.5">
              {#each host.sessions as session, at (at)}<li class="min-w-0" data-testid="workflow-pick-session">{@render line(session, false)}</li>{/each}
            </ul>
          {/if}
          {#if host.more}<p class="text-muted-foreground" data-testid="workflow-pick-sessions-more">{host.more}</p>{/if}
        </li>
      {/each}
    </ul>
    {#if view.more}<p class="text-muted-foreground" data-testid="workflow-pick-hosts-more">{view.more}</p>{/if}
  {/if}
</section>
