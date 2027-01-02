<script lang="ts">
  /** What came of the words sent to tags, each receiver by itself, until the person puts it away. */
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { noteSendFailure } from "#lib/notes/notes-model.js";
  import { counted } from "#lib/notes/thread-model.js";
  import type { ComposerState } from "../composer-state.svelte";
  import { failureSentence } from "../outgoing-reason";
  import { codeOf, type TagBatch, type TagRow } from "../tag-send.svelte";

  let { box, onRetry, writable }: {
    box: ComposerState;
    onRetry: (batch: TagBatch) => void;
    /** There is a box to write again in. */
    writable: boolean;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.chatTags);
  const words = $derived(i18n.t.conversations);
  const taken = $derived(!!box.text || box.tags.length > 0 || !!box.busy);

  /** Named one by one, as in `composer-box.svelte`: what a page draws is read from here. */
  const failures = $derived({
    done: "", duplicate: words.duplicate, uncertain: words.uncertain, stale: words.stale, refused: words.refused,
    intervened: words.intervened, leased: words.leased, automation: words.automation, full: words.full,
  });

  function sentence({ state, to, cause, result, away }: TagRow): string {
    switch (state) {
      case "sending":
        return copy.sending;
      case "sent":
        return to.ai ? copy.sentAi : copy.sentNote;
      case "lost":
        // A try after it was refused on the way, or could not be made.
        if (away) return `${copy.gone} ${copy.lostBefore}`;
        return cause === undefined ? copy.lost : `${to.ai ? failures[result ?? "refused"] : noteSendFailure(cause, i18n.t.notes)} ${copy.lostBefore}`;
      case "unsure":
        return to.ai ? words.uncertain : copy.unsureNote;
      case "gone":
        return copy.gone;
      case "failed":
        if (codeOf(cause) === "CONVERSATION_OFFLINE") return i18n.t.chatComposer.hostOffline;
        return to.ai ? failureSentence(codeOf(cause), i18n.t) || failures[result ?? "refused"] : noteSendFailure(cause, i18n.t.notes);
    }
  }

  function summary(batch: TagBatch): string {
    if (batch.running) return counted(batch.rows.length, copy.sendingOne, copy.sendingAll);
    const n = batch.rows.length + batch.empty.length;
    if (batch.failed === 0) return counted(batch.rows.length, copy.allOne, copy.all);
    // ⚠ Without an answer it may have arrived: "not sent" would be a guess.
    const unknown = batch.rows.some((row) => row.state === "lost" || row.state === "unsure");
    return fmt(unknown ? copy.someOpen : copy.some, { failed: batch.failed, n });
  }
</script>

{#if box.batches.length > 0}
  <!-- ⚠ IT GIVES WAY, THE BOX DOES NOT: with a phone's keyboard open there is no room for both. -->
  <div class="bg-background relative max-h-[45%] min-h-0 shrink overflow-y-auto overscroll-contain" data-testid="chat-tag-sent">
    {#each box.batches as batch (batch)}
      <section class="bg-background mx-auto mb-2 grid w-[calc(100%-1.5rem)] max-w-[46.5rem] shrink-0 grid-cols-1 gap-1 rounded-xl border py-1 pl-3 text-xs" aria-label={copy.results} data-testid="chat-tag-results">
        <div class="flex items-center gap-2">
          <p class={["min-w-0 flex-1 font-medium", !batch.running && batch.failed > 0 && "text-status-danger"]} role="status">{summary(batch)}</p>
          <Button variant="ghost" size="icon-sm" class="mr-1 size-7 shrink-0 pointer-coarse:size-11" disabled={batch.running || box.busy === "tags"} aria-label={copy.close} onclick={() => box.dismiss(batch)}>
            <XIcon class="size-4" aria-hidden="true" />
          </Button>
        </div>
        <p class="text-muted-foreground truncate pr-3" dir="auto">{batch.text}</p>
        <ul class="grid max-h-[min(9rem,22dvh)] gap-1 overflow-y-auto pr-3">
          <!-- What needs somebody stands first. -->
          {#each batch.empty as host (host.hostId)}
            <li class="flex flex-wrap gap-x-2" data-testid="chat-tag-result" data-state="empty">
              <bdi class="max-w-full min-w-0 truncate">{host.host}</bdi>
              <span class="text-status-danger min-w-0 wrap-anywhere">{copy.emptyHost}</span>
            </li>
          {/each}
          {#each [...batch.rows].sort((a, b) => Number(a.state === "sent") - Number(b.state === "sent")) as row (row.key)}
            <li class="flex flex-wrap gap-x-2" data-testid="chat-tag-result" data-state={row.state}>
              <span class="max-w-full min-w-0 truncate"><bdi>{row.to.name}</bdi> <bdi class="text-muted-foreground">{row.to.host}</bdi></span>
              <span class={["min-w-0 wrap-anywhere", row.state === "sent" || row.state === "sending" ? "text-muted-foreground" : "text-status-danger"]}>{sentence(row)}</span>
            </li>
          {/each}
        </ul>
        <!-- Over words with tags the box says it (`tagLine`). -->
        {#if batch.again > 0 && box.tagProblem === "unread" && box.tags.length === 0}<p class="text-status-danger pr-3" role="alert">{copy.unread}</p>{/if}
        {#if !batch.running && (batch.again > 0 || (writable && batch.rewritable.length > 0))}
          <div class="flex flex-wrap gap-2 py-1 pr-3">
            {#if batch.again > 0}
              <Button variant="outline" size="sm" class="gap-1.5 pointer-coarse:h-11" disabled={!!box.busy} onclick={() => onRetry(batch)}>
                <RotateCwIcon class="size-3.5" aria-hidden="true" />{counted(batch.again, copy.againOne, copy.again)}
              </Button>
            {/if}
            {#if writable && batch.rewritable.length > 0}
              <Button variant="ghost" size="sm" class="pointer-coarse:h-11" disabled={taken} onclick={() => box.rewrite(batch)}>{i18n.t.chat.outgoing.reuse}</Button>
            {/if}
          </div>
        {/if}
      </section>
    {/each}
  </div>
{/if}
