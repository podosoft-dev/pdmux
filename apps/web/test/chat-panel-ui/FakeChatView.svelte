<script lang="ts">
  /** Stands in for the panel's content: a head with the frame's buttons, a thread to scroll, a menu and a box to type in. */
  import type { Snippet } from "svelte";
  import type { ChatSource } from "../../src/lib/chat/chat-source";
  import { chatKey } from "../../src/lib/chat/model";
  import type { ChatTarget } from "../../src/lib/chat/types";

  let { source, target, head = true, actions, filterEnd }: {
    source: ChatSource;
    target: ChatTarget;
    head?: boolean;
    actions?: Snippet;
    filterEnd?: Snippet;
    lead?: Snippet;
    onTerminal?: unknown;
  } = $props();

  const key = $derived(chatKey(target));
  let menu = $state(false);
  const lines = Array.from({ length: 40 }, (_, index) => index + 1);
</script>

<div class="flex min-h-0 flex-1 flex-col" data-testid="chat-view" data-session={target.sessionKey}>
  {#if head}
    <header class="border-line-soft flex h-10 shrink-0 items-center gap-1 border-b px-3 pointer-coarse:h-12">
      <b class="min-w-0 truncate text-sm font-semibold">{target.name}</b>
      <span class="text-muted-foreground min-w-0 flex-1 truncate text-xs">{target.host}</span>
      <button type="button" class="text-sm" data-testid="fake-menu" aria-expanded={menu} onclick={() => (menu = !menu)} onkeydown={(event) => { if (event.key === "Escape") menu = false; }}>⋯</button>
      {@render actions?.()}
    </header>
  {/if}
  <div class="flex shrink-0 items-center gap-1 px-3">
    <span class="flex-1 text-xs">All · AI · Note</span>
    {@render filterEnd?.()}
  </div>
  <div class="min-h-0 flex-1 overflow-y-auto px-3 text-sm" data-testid="fake-thread">
    {#each lines as line (line)}
      <p class="py-1">{line === 1 ? "A note with a very long line that has to wrap because nothing in the panel may run over its edge, sessions/checkout-api/refactor-the-coupon-total.ts" : `Message ${line}`}</p>
    {/each}
  </div>
  <textarea
    class="border-input bg-background m-3 h-16 shrink-0 resize-none rounded-md border p-2 text-sm"
    data-testid="fake-composer"
    aria-label="message"
    value={source.chat.drafts.get(key)?.text ?? ""}
    oninput={(event) => source.chat.drafts.set(key, { text: event.currentTarget.value, to: null })}
  ></textarea>
</div>
