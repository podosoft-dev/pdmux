<script lang="ts">
  /**
   * The request that the session read its notes, with why it cannot be made now and what came of it.
   * pdmux types one fixed sentence there, and nothing of any note (`docs/SESSION-NOTES.md` §9).
   */
  import { tick } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { NudgeHold } from "#lib/notes/note-nudge.js";
  import type { SessionNudge } from "#lib/notes/session-nudge.svelte.js";

  let { nudge, askable, hold, unread, mine, onAsk }: {
    nudge: SessionNudge;
    /** An unread note waits, and this host takes the request. */
    askable: boolean;
    hold: NudgeHold | null;
    unread: number;
    /** It stands under a note on the right side. */
    mine: boolean;
    onAsk: () => Promise<void>;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.notes.nudge);
  const asking = $derived(nudge.phase !== "none");
  let button = $state<HTMLElement | null>(null);
  let said = $state<HTMLElement | null>(null);
  /** Read, refused and not known never look alike; the words say it too. */
  const COLOR = { reading: "text-foreground", refused: "text-status-danger", unsure: "text-status-warning" } as const;

  async function ask(): Promise<void> {
    if (asking) return;
    const pressed = button !== null && document.activeElement === button;
    await onAsk();
    await tick();
    // The button goes once the session reads them, and the focus with it: whoever pressed it goes on from the answer.
    const now = document.activeElement;
    const over = now === button && (nudge.outcome?.kind === "reading" || button?.matches(":disabled"));
    if (pressed && said && (over || now?.contains(said))) said.focus();
  }
</script>

<div class={["flex min-w-0 flex-col gap-1", mine ? "items-end text-right" : "items-start"]} data-testid="chat-nudge">
  {#if askable || asking}
    <Button variant="outline" size="sm" class="tap-target aria-disabled:opacity-50" bind:ref={button} disabled={hold !== null && !asking} aria-disabled={asking || undefined} onclick={() => void ask()} data-testid="chat-nudge-ask">{copy.ask}</Button>
  {/if}
  <div class="max-w-full text-xs wrap-anywhere">
    <p role="status" bind:this={said} tabindex="-1" class={["outline-none", nudge.outcome ? COLOR[nudge.outcome.kind] : "text-muted-foreground"]} data-pdmux-nudge={nudge.outcome?.kind ?? nudge.phase}>
      {#if nudge.phase === "asking"}{copy.asking}{:else if nudge.phase === "sent"}{copy.sent}{:else if nudge.outcome?.kind === "reading" && unread === 0}{copy.read}{:else if nudge.outcome}{copy.said[nudge.outcome.said]}{:else if !hold}{copy.what}{/if}
    </p>
    {#if askable && hold && !asking && nudge.outcome?.kind !== "reading"}<p class="text-muted-foreground" data-pdmux-nudge-hold={hold}>{copy.hold[hold]}</p>{/if}
  </div>
</div>
