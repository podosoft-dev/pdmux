<script lang="ts">
  /** One message of an AI chat: the person's in a bubble on the right, the AI's answer on the left as Markdown, pdmux's own sentence as a line. */
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import { providers } from "#lib/conversations/model.js";
  import Reply from "#lib/conversations/Reply.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import type { NoteTimes } from "#lib/notes/note-times.js";
  import type { TimelineItem } from "../timeline";
  import { isWake } from "../thread-view";

  let { item, head, times }: { item: Extract<TimelineItem, { kind: "message" }>; head: boolean; times: NoteTimes } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.chat);
  const message = $derived(item.message);
</script>

{#if isWake(item)}
  <p class="text-muted-foreground text-center text-xs" data-testid="chat-wake">{copy.wake} · <time datetime={message.createdAt}>{times.clock(message.createdAt)}</time></p>
{:else if message.role === "user"}
  <div class="ml-auto grid max-w-[84%] justify-items-end gap-1" data-testid="chat-message" data-role="user">
    <div class="bg-muted max-w-full rounded-2xl rounded-br-sm px-3.5 py-2">
      <span class="sr-only">{copy.you}</span>
      <p class="min-w-0 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap">{message.text}</p>
    </div>
    <time class="text-muted-foreground text-xs tabular-nums" datetime={message.createdAt} title={times.full(message.createdAt)}>{times.clock(message.createdAt)}</time>
  </div>
{:else}
  <div class="grid min-w-0 grid-cols-1 gap-1.5 text-sm leading-relaxed" data-testid="chat-message" data-role="assistant">
    {#if head}
      <p class="flex items-center gap-1.5 text-xs" data-testid="chat-message-head">
        <SparklesIcon class="size-3.5" aria-hidden="true" /><span class="font-semibold">{providers[item.chat.provider]}</span>
        <time class="text-muted-foreground tabular-nums" datetime={message.createdAt} title={times.full(message.createdAt)}>{times.clock(message.createdAt)}</time>
      </p>
    {/if}
    <Reply text={message.text} />
  </div>
{/if}
