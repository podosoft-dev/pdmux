<script lang="ts">
  /**
   * The conversation a step's AI had, once somebody asks for it: nothing is read from the host before the button is pressed. It
   * opens at its end, and goes on by itself while the step, or the session it started, is still at work.
   */
  import { untrack } from "svelte";

  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { countedText, followConversation, mayPass, NOT_READ, problemText, type AskConversation, type ConversationShown } from "../conversation";
  import { bringIntoSight } from "../keep-place";
  import { thisPage } from "../live-output";
  import ConversationBox from "./conversation-box.svelte";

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

  const scroller = (): HTMLElement | null => area?.closest<HTMLElement>('[data-testid="workflow-run-scroll"]') ?? null;

  async function take(next: ConversationShown): Promise<void> {
    const first = await box?.take(next.conversation, scroller(), () => (read = next));
    if (first && pressedAt !== null && pressedAt === scroller()?.scrollTop) bringIntoSight(scroller(), area);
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
    pressedAt = scroller()?.scrollTop ?? null;
  }

  const counted = $derived(read.conversation === null ? [] : countedText(read.conversation, copy));
</script>

<section bind:this={area} class="grid min-w-0 justify-items-start gap-1.5" data-testid="workflow-step-conversation" data-attempt={attempt ?? ""}>
  <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
    <Button variant="outline" size="sm" class="tap-target" aria-expanded={open} aria-controls={open ? panel : undefined} onclick={press} data-testid="workflow-step-conversation-open">{open ? copy.hide : copy.show}</Button>
    {#if number !== null}<p class="text-muted-foreground" data-testid="workflow-step-conversation-attempt">{fmt(copy.newest, { number })}</p>{/if}
  </div>
  {#if open}
    <div id={panel} class="grid w-full min-w-0 gap-1.5" data-testid="workflow-step-conversation-panel">
      <ConversationBox bind:this={box} name={panel} empty={copy.empty} />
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
