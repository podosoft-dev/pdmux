<script lang="ts">
  /**
   * A conversation in a box of its own that follows its end. ⚠ SOMEBODY WHO SCROLLED UP IS READING: what comes below them moves
   * nothing, and one that lost its start is kept until they are back at the end.
   */
  import type { Conversation } from "@pdmux/core";
  import { tick } from "svelte";

  import { getI18n } from "#lib/i18n/index.js";
  import { entriesToShow } from "../conversation";
  import { holdRun } from "../keep-place";
  import ConversationEntries from "./conversation-entries.svelte";

  let { name, empty, noStart }: {
    /** Names this conversation on the page. */
    name: string;
    /** Said where what was read has no entry in it. */
    empty: string;
    /** Why its start is not here; unless given, that it is long. */
    noStart?: string | undefined;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView.conversation);

  // ⚠ RAW: whether the box shows the newest is asked by comparing the two, and a proxy of each would never be the same.
  let newest = $state.raw<Conversation | null>(null);
  let drawn = $state.raw<Conversation | null>(null);
  let box = $state<HTMLElement | null>(null);
  let atEnd = true;

  const measure = (): void => {
    if (box) atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 2;
  };

  /** Takes what was read, null for nothing new, and draws `also` with it; true when it is the first that is drawn. */
  export async function take(next: Conversation | null, scroller: HTMLElement | null, also: () => void): Promise<boolean> {
    measure();
    const first = drawn === null && next !== null;
    await holdRun(scroller, () => {
      also();
      if (!next) return;
      newest = next;
      drawn = entriesToShow(drawn, next, atEnd);
    });
    await tick();
    if (box && atEnd) box.scrollTop = box.scrollHeight;
    return first;
  }

  function scrolled(): void {
    measure();
    if (atEnd && newest) drawn = newest;
  }
</script>

{#if drawn && drawn.entries.length > 0}
  {#if drawn.startMissing}<p class="text-muted-foreground" data-testid="workflow-step-conversation-start">{noStart ?? copy.startMissing}</p>{/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div bind:this={box} onscroll={scrolled} tabindex="0" role="region" aria-label={copy.label} data-scroll-box class="border-line-soft bg-background focus-visible:ring-ring/50 max-h-[min(32rem,60dvh)] min-w-0 overflow-auto rounded-sm border outline-none focus-visible:ring-3" data-testid="workflow-step-conversation-box">
    <ConversationEntries conversation={drawn} {name} />
  </div>
  {#if drawn !== newest}<p class="text-muted-foreground" data-testid="workflow-step-conversation-held">{copy.held}</p>{/if}
{:else if drawn}
  <p class="text-muted-foreground" data-testid="workflow-step-conversation-empty">{drawn.startMissing ? (noStart ?? copy.noWhole) : empty}</p>
{/if}
