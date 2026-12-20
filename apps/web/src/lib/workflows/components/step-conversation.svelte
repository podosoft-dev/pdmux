<script lang="ts">
  /**
   * The conversation a step's AI had, once somebody asks for it: nothing is read from the host before the button is pressed. It
   * opens at its end, and goes on by itself while the step, or the session it started, is still at work. What is before the part that
   * was read comes when it is asked for, a part at a time.
   */
  import { conversationOf, missingBefore, withEarlierPart, withNewestPart, type ConversationPages } from "@pdmux/core";
  import { onDestroy, untrack } from "svelte";

  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { CONVERSATION_CHANGED, countedText, earlierPart, earlierText, followConversation, mayPass, NOT_READ, problemText, type AskConversation, type ConversationShown } from "../conversation";
  import { bringIntoSight } from "../keep-place";
  import { thisPage } from "../live-output";
  import ConversationBox from "./conversation-box.svelte";
  import ConversationEarlier from "./conversation-earlier.svelte";

  let { stepId, attempt, number = null, goesOn, ask }: {
    stepId: string;
    /** An earlier attempt of the step by its number; null is the one it is on, or ended with. */
    attempt: number | null;
    /** Said beside the button: which attempt's conversation it is, where that is not plain from its place. */
    number?: number | null;
    goesOn: boolean;
    ask: AskConversation;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView.conversation);
  const panel = $derived(`conversation-of-${stepId}-${attempt ?? "now"}`);

  let open = $state(false);
  let read = $state.raw<ConversationShown>(NOT_READ);
  let round = $state(0);
  let area = $state<HTMLElement | null>(null);
  let box = $state<ReturnType<typeof ConversationBox> | null>(null);
  /** Where the page stood when the button was pressed: a page that was scrolled since is not scrolled for the reader. */
  let pressedAt: number | null = null;

  /** What was read of it: its newest part and the earlier ones. ⚠ RAW: the parts are compared, never changed. */
  let pages = $state.raw<ConversationPages>([]);
  const whole = $derived(pages.length === 0 ? null : conversationOf(pages));
  /** Somebody turned back: from then on nothing that was read is dropped. */
  let turnedBack = $state(false);
  /** The button for an earlier part was pressed, and its answer is not here. */
  let wanted = $state(false);
  /** What came of it: how many entries there were, or why there are none. */
  let came = $state<{ added: number } | { problem: string } | null>(null);
  let button = $state<ReturnType<typeof ConversationEarlier> | null>(null);
  /** One reading of the file. An answer that comes after its end is thrown away. */
  let reading = { asking: false };
  let anew = false;

  const scroller = (): HTMLElement | null => area?.closest<HTMLElement>('[data-testid="workflow-run-scroll"]') ?? null;

  function forget(): void {
    reading = { asking: false };
    [pages, turnedBack, wanted, came] = [[], false, false, null];
  }
  onDestroy(() => (reading = { asking: false }));

  /** The file is not the one that was read: what is shown of it is taken from its end once more. */
  function startAgain(): void {
    forget();
    [came, anew] = [{ problem: CONVERSATION_CHANGED }, true];
  }

  async function take(next: ConversationShown): Promise<void> {
    const part = next.conversation === read.conversation ? null : next.conversation;
    if (part) {
      // Who follows the end has the newest part and no more. Who reads further up keeps what moved out of it.
      const held = turnedBack || box?.standsAtEnd() === false ? pages : [];
      const kept = withNewestPart(held, part);
      if (!kept) startAgain();
      pages = kept ?? withNewestPart([], part) ?? [];
    }
    const drawnAnew = anew && part !== null;
    if (drawnAnew) anew = false;
    const first = await box?.take(part && whole, scroller(), () => (read = next), { anew: drawnAnew });
    if (first && pressedAt !== null && pressedAt === scroller()?.scrollTop) bringIntoSight(scroller(), area);
    await turnBack();
  }

  /** Reads the part somebody asked for, and what is missing between two parts where the file grew by more than one while nobody asked. */
  async function turnBack(): Promise<void> {
    const mine = reading;
    if (mine.asking) return;
    mine.asking = true;
    const over = (): boolean => mine !== reading;
    while (!over()) {
      const asked = wanted;
      const before = asked ? pages[0]?.from : missingBefore(pages);
      if (!before) break;
      const part = await earlierPart(() => ask(stepId, attempt, null, before), over);
      if (part === null) return;
      const next = "problem" in part ? null : withEarlierPart(pages, before, part);
      if (next === null) {
        const problem = "problem" in part ? part.problem : CONVERSATION_CHANGED;
        if (problem === CONVERSATION_CHANGED) {
          startAgain();
          [read, round] = [{ ...read, version: null }, round + 1];
          return;
        }
        // Only for who asked: a part that is missing in between says so in its place, and is asked for again after the newest.
        if (asked) [came, wanted] = [{ problem }, false];
        // ⚠ PRESSED WHILE THE PART IN BETWEEN WAS READ: that press started nothing of its own, so its part is read now.
        else if (wanted) continue;
        break;
      }
      const focused = button?.hasFocus() === true;
      pages = next;
      if (asked) [came, wanted] = [{ added: "problem" in part ? 0 : part.entries.length }, false];
      await box?.take(whole, scroller(), () => {}, { above: true });
      // The button is gone with the last part, and with it the place of whoever works by keyboard.
      if (focused && !button?.hasFocus()) box?.focus();
    }
    mine.asking = false;
  }

  function pressEarlier(): void {
    [turnedBack, wanted, came] = [true, true, null];
    void turnBack();
  }

  $effect(() => {
    void round;
    if (!open) return;
    // The attempt is read at each question: a command that is tried again may name the same conversation from a newer one.
    return followConversation((since) => untrack(() => ask(stepId, attempt, since)), (next) => void take(next), thisPage(), { goesOn, from: untrack(() => read) });
  });

  function press(): void {
    open = !open;
    if (!open) return;
    // Opened again it is read again, from the host: nothing of it was kept.
    read = NOT_READ;
    forget();
    anew = false;
    pressedAt = scroller()?.scrollTop ?? null;
  }

  const counted = $derived(whole === null ? [] : countedText(whole, copy));
  const said = $derived(earlierText(came, whole?.from === 0, copy));
  const more = $derived((whole?.from ?? 0) > 0);
</script>

{#snippet earlier()}
  <ConversationEarlier bind:this={button} {more} reading={wanted} {said} onpress={pressEarlier} />
{/snippet}

<section bind:this={area} class="grid min-w-0 justify-items-start gap-1.5" data-testid="workflow-step-conversation" data-attempt={attempt ?? ""}>
  <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
    <Button variant="outline" size="sm" class="tap-target" aria-expanded={open} aria-controls={open ? panel : undefined} onclick={press} data-testid="workflow-step-conversation-open">{open ? copy.hide : copy.show}</Button>
    {#if number !== null}<p class="text-muted-foreground" data-testid="workflow-step-conversation-attempt">{fmt(copy.newest, { number })}</p>{/if}
  </div>
  {#if open}
    <div id={panel} class="grid w-full min-w-0 gap-1.5" data-testid="workflow-step-conversation-panel">
      <ConversationBox bind:this={box} name={panel} empty={copy.empty} earlier={more || said ? earlier : undefined} />
      {#if !read.conversation && !read.problem}<p class="text-muted-foreground" data-testid="workflow-step-conversation-asking">{copy.asking}</p>{/if}
      {#each counted as sentence (sentence)}<p class="text-muted-foreground" data-testid="workflow-step-conversation-skipped">{sentence}</p>{/each}
      {#if read.problem}
        <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <p class="min-w-0 wrap-anywhere" data-testid="workflow-step-conversation-problem" data-code={read.problem}>{read.conversation ? `${copy.stale} ${problemText(read.problem, copy)}` : problemText(read.problem, copy)}</p>
          {#if !read.goesOn && mayPass(read.problem)}<Button variant="outline" size="sm" class="tap-target" onclick={() => ([read, round] = [{ ...read, problem: null }, round + 1])} data-testid="workflow-step-conversation-again">{copy.again}</Button>{/if}
        </div>
      {/if}
    </div>
  {/if}
</section>
