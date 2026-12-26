<script lang="ts">
  /**
   * One session of the list: two lines that start at the name's left edge. The time and the number
   * stand at the right and are never cut; the name, the host and the message give way.
   */
  import AttentionCount from "#lib/dashboard/components/attention-count.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { NoteTimes } from "#lib/notes/note-times.js";
  import { counted } from "#lib/notes/thread-model.js";
  import { fromMatch, marks, previewOf, rowAt, rowTime } from "../chat-list-model";
  import { chatKey, figure, unseenOf } from "../model";
  import type { SessionRow } from "../types";

  let { row, words, now, times, current, onSelect }: {
    row: SessionRow;
    /** What the list was searched for, marked where it is found. */
    words: string;
    now: number;
    times: NoteTimes;
    current: boolean;
    onSelect: (row: SessionRow) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.chatList);
  const unseen = $derived(unseenOf(row));
  const preview = $derived(previewOf(row, { list: copy, notes: i18n.t.notes, wake: i18n.t.chat.wake }));
  const at = $derived(rowAt(row));
  const counts = $derived(counted(unseen, i18n.t.chat.freshOne, i18n.t.chat.fresh));
</script>

{#snippet found(text: string)}
  {#each marks(text, words) as part, index (index)}
    {#if part.hit}<mark class="bg-primary/20 text-foreground rounded-xs" data-testid="chat-row-hit">{part.text}</mark>{:else}{part.text}{/if}
  {/each}
{/snippet}

<button
  type="button"
  class={["focus-visible:ring-ring/50 grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-2 text-start outline-none focus-visible:ring-3 focus-visible:ring-inset", current ? "bg-state-selected" : "hover:bg-state-hover"]}
  aria-current={current ? "true" : undefined}
  data-testid="chat-row"
  data-chat-key={chatKey(row)}
  onclick={() => onSelect(row)}
>
  <span class="flex min-w-0 items-baseline gap-1.5">
    <span class={["text-ui min-w-0 truncate", unseen > 0 ? "text-foreground font-medium" : "text-foreground/90 font-normal"]} title={row.name} data-testid="chat-row-name">{@render found(row.name)}</span>
    <span class="text-muted-foreground min-w-0 shrink-[3] truncate text-xs" title={row.hostLabel} data-testid="chat-row-host">{@render found(row.hostLabel)}</span>
  </span>
  <span class="text-muted-foreground justify-self-end text-xs whitespace-nowrap tabular-nums" data-testid="chat-row-time">{at ? rowTime(at, now, times, copy.yesterday) : ""}</span>
  <span class="flex min-w-0 items-baseline gap-1">
    <span
      class={["min-w-0 truncate text-xs", preview?.waiting ? "text-status-warning font-medium" : unseen > 0 ? "text-foreground" : "text-muted-foreground"]}
      data-testid="chat-row-preview"
    >
      {#if preview}{#if preview.who}{fmt(copy.from, { who: preview.who })}{/if}{@render found(fromMatch(preview.text, words))}{/if}
    </span>
    {#if row.ended}<span class="text-muted-foreground shrink-0 text-xs" data-testid="chat-row-ended">{copy.ended}</span>{/if}
  </span>
  <span class="flex min-h-4.5 min-w-4.5 justify-end">
    {#if unseen > 0}
      {#if row.waiting}
        <AttentionCount count={unseen} label={counts} class="h-4.5 min-w-4.5" data-testid="chat-row-count" />
      {:else}
        <span class="bg-muted text-foreground inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1 text-2xs font-medium tabular-nums" data-testid="chat-row-count">
          <span aria-hidden="true">{figure(unseen)}</span><span class="sr-only">{counts}</span>
        </span>
      {/if}
    {/if}
  </span>
</button>
