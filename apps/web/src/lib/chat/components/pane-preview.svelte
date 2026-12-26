<script lang="ts">
  /**
   * The card over the top of a pane for a message that came to its session: who it is from, its text on
   * one line, and a close button. A press on it opens the chat on the session. It is never in the layout
   * and never takes the focus (`PanePreviews` decides how long it stays).
   */
  import { untrack } from "svelte";
  import type { TerminalSlot } from "@pdmux/core";
  import NoteIcon from "@lucide/svelte/icons/file-text";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import CircleHelpIcon from "@lucide/svelte/icons/circle-help";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { ChatSource } from "../chat-source";
  import { chatKey, chatRef } from "../model";
  import { previewText } from "../notice-model";
  import { aiNameOf, previewHeading } from "../notice-words";
  import { openArrival } from "../open-chat";
  import { previewsOf } from "../pane-previews.svelte";

  let { source, paneSlot }: { source: Pick<ChatSource, "inbox" | "chat" | "feed">; paneSlot: TerminalSlot } = $props();

  const i18n = getI18n();
  const previews = $derived(previewsOf(source.inbox));
  const ref = $derived(chatRef(paneSlot));
  const key = $derived(ref ? chatKey(ref) : "");
  const card = $derived(key ? previews.of(key) : undefined);
  const copy = $derived(i18n.t.chatNotice);
  const heading = $derived(card ? previewHeading(card, aiNameOf(source.feed.hosts, card.row, copy), copy) : null);

  // This is drawn only in a pane with room for a card: a message to any other is told as a notice.
  $effect(() => (key ? previews.offer(key) : undefined));
  // An ask that was answered leaves; so does a card whose session the panel shows now.
  $effect(() => {
    previews.settle(source.inbox);
  });
  $effect(() => {
    if (card && ref && source.chat.showing(ref)) untrack(() => previews.dismiss(key));
  });

  function open(): void {
    if (!card) return;
    openArrival(source.chat, card);
    previews.dismiss(key);
  }
  const focusOut = (event: FocusEvent): void => {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) previews.release(key, "focus");
  };
</script>

<!-- Here before its text: a live region that comes with its words is not read. -->
<div role="status" aria-live="polite">
  {#if card && heading}
    <!-- A press on the card must not reach the pane's own pointer handler: that would focus the terminal. -->
    <div
      class="bg-popover text-popover-foreground border-border motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 pointer-events-auto absolute inset-x-2 top-2 flex items-start gap-1 rounded-lg border shadow-lg"
      role="group"
      data-testid="pane-preview"
      data-pdmux-preview={card.ask ? "ask" : card.line?.kind}
      onpointerenter={() => previews.hold(key, "pointer")}
      onpointerleave={() => previews.release(key, "pointer")}
      onpointerdown={(event) => event.stopPropagation()}
      onfocusin={() => previews.hold(key, "focus")}
      onfocusout={focusOut}
    >
      <button type="button" class="focus-visible:ring-ring/50 flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-lg py-2 ps-3 text-start outline-none focus-visible:ring-2" onclick={open} data-testid="pane-preview-open">
        {#if card.ask}
          <CircleHelpIcon class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {:else if card.line?.kind === "note"}
          <NoteIcon class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {:else}
          <SparklesIcon class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {/if}
        <span class="flex min-w-0 flex-1 flex-col">
          <!-- On a narrow pane the header takes a second line: the sender is never squeezed to nothing. -->
          <span class="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-xs">
            <span class="text-foreground max-w-full truncate font-semibold" data-pdmux-preview-from>{heading.from}</span>
            <span class="text-muted-foreground max-w-full truncate" data-pdmux-preview-about>{heading.about}</span>
            {#if card.count > 1}<span class="text-muted-foreground shrink-0 tabular-nums" data-pdmux-preview-count>{fmt(copy.messages, { n: card.count })}</span>{/if}
          </span>
          <span class="text-foreground truncate text-sm" data-pdmux-preview-text>{previewText(card)}</span>
        </span>
      </button>
      <Button variant="ghost" size="icon-sm" class="m-1 size-7 shrink-0 pointer-coarse:m-0 pointer-coarse:size-11" aria-label={copy.close} title={copy.close} onclick={() => previews.dismiss(key)} data-testid="pane-preview-close">
        <XIcon class="size-4" aria-hidden="true" />
      </Button>
    </div>
  {/if}
</div>
