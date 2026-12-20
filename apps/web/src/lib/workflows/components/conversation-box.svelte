<script lang="ts">
  /**
   * A conversation in a box of its own that follows its end. ⚠ SOMEBODY WHO SCROLLED UP IS READING: what comes below them moves
   * nothing, and one that lost its start is kept until they are back at the end.
   */
  import type { Conversation } from "@pdmux/core";
  import { tick, type Snippet } from "svelte";

  import { getI18n } from "#lib/i18n/index.js";
  import { entriesToShow } from "../conversation";
  import { holdLines, holdRun, linesInSight } from "../keep-place";
  import ConversationEntries from "./conversation-entries.svelte";

  let { name, empty, noStart, earlier }: {
    /** Names this conversation on the page. */
    name: string;
    /** Said where what was read has no entry in it. */
    empty: string;
    /** Why its start is not here; unless given, that it is long. */
    noStart?: string | undefined;
    /** What to do about a start that is not here, beside the sentence that says so. */
    earlier?: Snippet;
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

  /** Whether the reader stands at the end, where what is new comes into sight. */
  export function standsAtEnd(): boolean {
    measure();
    return atEnd;
  }

  export const focus = (): void => box?.focus({ preventScroll: true });

  /**
   * Takes what was read, null for nothing new, and draws `also` with it; true when it is the first that is drawn. What is put above the
   * lines in sight does not move them. `anew`: it is drawn from its end, whatever somebody read before.
   */
  export async function take(next: Conversation | null, scroller: HTMLElement | null, also: () => void, { above = false, anew = false } = {}): Promise<boolean> {
    measure();
    if (anew) atEnd = true;
    const seen = atEnd ? [] : linesInSight(box);
    const first = drawn === null && next !== null;
    await holdRun(scroller, () => {
      also();
      if (!next) return;
      newest = next;
      drawn = above ? next : entriesToShow(drawn, next, atEnd);
    });
    await tick();
    if (box && atEnd) box.scrollTop = box.scrollHeight;
    else holdLines(box, seen);
    return first;
  }

  function scrolled(): void {
    measure();
    if (atEnd && newest) drawn = newest;
  }
</script>

{#snippet start(words: string, testid: string)}
  <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
    <p class="text-muted-foreground min-w-0 empty:hidden" data-testid={testid}>{words}</p>
    {@render earlier?.()}
  </div>
{/snippet}

{#if drawn && drawn.entries.length > 0}
  {#if drawn.startMissing}{@render start(noStart ?? copy.startMissing, "workflow-step-conversation-start")}
  {:else if earlier}<div class="min-w-0">{@render earlier()}</div>{/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div bind:this={box} onscroll={scrolled} tabindex="0" role="region" aria-label={copy.label} data-scroll-box class="border-line-soft bg-background focus-visible:ring-ring/50 max-h-[min(32rem,60dvh)] min-w-0 overflow-auto rounded-sm border outline-none [overflow-anchor:none] focus-visible:ring-3" data-testid="workflow-step-conversation-box">
    <ConversationEntries conversation={drawn} {name} />
  </div>
  {#if drawn !== newest}<p class="text-muted-foreground" data-testid="workflow-step-conversation-held">{copy.held}</p>{/if}
{:else if drawn}
  {#if drawn.startMissing}{@render start(noStart ?? copy.noWhole, "workflow-step-conversation-empty")}
  {:else}<p class="text-muted-foreground" data-testid="workflow-step-conversation-empty">{empty}</p>{/if}
{/if}
