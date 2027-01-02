<script lang="ts">
  /**
   * One note of the chat: what this session received on the left; on the right the person's own, outlined, and what
   * this session sent, tinted and naming both ends. The text is plain, as written (`note-text.svelte`).
   */
  import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import NoteText from "#lib/notes/components/note-text.svelte";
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

{#snippet status(right: boolean)}
  <p class={["text-muted-foreground flex flex-wrap items-center gap-x-1 text-xs tabular-nums", right && "justify-end"]} data-testid="chat-note-status">
    <time datetime={note.createdAt} title={times.full(note.createdAt)}>{times.clock(note.createdAt)}</time>
    <span aria-hidden="true">·</span>
    <span class={fate.kind === "waiting" ? "text-foreground font-medium" : ""}>{fateWords(fate, note.createdAt, i18n.t.notes, times)}</span>
  </p>
{/snippet}

{#snippet words()}
  <NoteText {note} class="text-sm leading-relaxed" data-testid="chat-note-text" />
{/snippet}

<!-- Less than the whole width on both sides, so a long note shows its side too; no line longer than reads well. -->
{#if mine}
  <div class="ml-auto grid max-w-[min(90%,38rem)] justify-items-end gap-1" data-testid="chat-note" data-side="mine" data-fate={fate.kind}>
    <p class="text-muted-foreground flex items-center gap-1 text-xs"><StickyNoteIcon class="size-3.5" aria-hidden="true" />{copy.myNote}</p>
    <div class="border-foreground/25 bg-background max-w-full rounded-2xl rounded-br-sm border px-3.5 py-2.5">
      {@render words()}
    </div>
    {@render status(true)}
  </div>
{:else}
  <div
    class={["grid max-w-[min(90%,38rem)] gap-1.5 rounded-2xl border px-3.5 py-2.5", sent ? "border-foreground/25 bg-background ml-auto rounded-tr-sm" : "bg-surface-recess mr-auto rounded-tl-sm [--muted-foreground:var(--muted-on-band)]", note.kind === "overlap" && "border-dashed"]}
    data-testid="chat-note"
    data-side={sent ? "sent" : "received"}
    data-fate={fate.kind}
  >
    <p class="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs" data-testid="chat-note-who">
      <Icon class="size-3.5 shrink-0" aria-hidden="true" />
      {#if sent}
        <bdi class="max-w-full truncate font-semibold">{endWords(note.from, i18n.t.notes).name}</bdi>
        <ArrowRightIcon class="text-muted-foreground size-3 shrink-0" aria-hidden="true" /><span class="sr-only">{copy.sentTo}</span>
      {/if}
      <bdi class="max-w-full truncate font-semibold">{named.name}</bdi>
      <span class="text-muted-foreground min-w-0 wrap-anywhere">{#if named.host}<bdi>{named.host}</bdi>{" · "}{/if}{sent ? copy.sent : copy.received}</span>
      {#if named.chip}<StatusChip class="h-4 rounded-sm px-1">{named.chip}</StatusChip>{/if}
    </p>
    {@render words()}
    {@render status(sent)}
  </div>
{/if}
