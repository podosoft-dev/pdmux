<script lang="ts">
  /**
   * One note of the chat: the person's own on the right, outlined; anyone else's, and what this session
   * sent, on the left in a card that says who and which way. The text is plain, as written.
   */
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { fateWords } from "#lib/notes/fate-words.js";
  import { endIcon } from "#lib/notes/note-icons.js";
  import type { NoteTimes } from "#lib/notes/note-times.js";
  import { endWords, noteFate } from "#lib/notes/thread-model.js";
  import type { SessionNote } from "#lib/notes/types.js";
  import { isMine, otherEnd } from "../thread-view";

  let { note, times, now }: { note: SessionNote; times: NoteTimes; now: number } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.chat);
  const mine = $derived(isMine(note));
  const sent = $derived(note.direction === "sent");
  const other = $derived(otherEnd(note));
  const named = $derived(endWords(other, i18n.t.notes));
  const Icon = $derived(endIcon(other));
  const fate = $derived(noteFate(note, now));
</script>

{#snippet status()}
  <p class="text-muted-foreground flex flex-wrap items-center gap-x-1 text-xs tabular-nums" data-testid="chat-note-status">
    <time datetime={note.createdAt} title={times.full(note.createdAt)}>{times.clock(note.createdAt)}</time>
    <span aria-hidden="true">·</span>
    <span class={fate.kind === "waiting" ? "text-foreground font-medium" : ""}>{fateWords(fate, note.createdAt, i18n.t.notes, times)}</span>
  </p>
{/snippet}

{#snippet words(padding: string)}
  <!-- Plain text, as written: never markup, never a link. -->
  <p class={["min-w-0 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap", padding]} data-testid="chat-note-text">{note.text}</p>
{/snippet}

{#if mine}
  <div class="ml-auto grid max-w-[84%] justify-items-end gap-1" data-testid="chat-note" data-side="mine" data-fate={fate.kind}>
    <p class="text-muted-foreground flex items-center gap-1 text-xs"><StickyNoteIcon class="size-3.5" aria-hidden="true" />{copy.myNote}</p>
    <div class="border-foreground/25 bg-background max-w-full rounded-2xl rounded-br-sm border px-3.5 py-2">
      {@render words("")}
    </div>
    {@render status()}
  </div>
{:else}
  <div
    class={["bg-surface-recess mr-auto grid max-w-[94%] gap-1 rounded-2xl rounded-tl-sm border px-3.5 py-2.5 [--muted-foreground:var(--muted-on-band)]", note.kind === "overlap" && "border-dashed"]}
    data-testid="chat-note"
    data-side={sent ? "sent" : "received"}
    data-fate={fate.kind}
  >
    <p class="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs">
      <Icon class="size-3.5 shrink-0" aria-hidden="true" />
      <bdi class="max-w-full truncate font-semibold">{named.name}</bdi>
      <span class="text-muted-foreground min-w-0 wrap-anywhere">{#if named.host}<bdi>{named.host}</bdi>{" · "}{/if}{sent ? copy.sent : copy.received}</span>
      {#if named.chip}<StatusChip class="h-4 rounded-sm px-1">{named.chip}</StatusChip>{/if}
    </p>
    {@render words("")}
    {@render status()}
  </div>
{/if}
