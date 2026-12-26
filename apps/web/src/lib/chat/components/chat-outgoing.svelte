<script lang="ts">
  /** The prompts on their way to an AI, at the end of the thread: the person's bubble and, under it, what became of it. */
  import { tick } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { disabled } from "#lib/conversations/dispatch.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { NoteTimes } from "#lib/notes/note-times.js";
  import type { Wait } from "../composer-model";
  import type { ComposerState } from "../composer-state.svelte";
  import type { OutgoingRow } from "../outgoing.svelte";

  let { rows, box, times, wait, ended, onGone }: {
    rows: readonly OutgoingRow[];
    box: ComposerState;
    times: NoteTimes;
    /** What the first of them waits for in the session. */
    wait: Wait;
    /** The session is over: nothing can be written again. */
    ended: boolean;
    /** The button that was pressed went with its row: the focus needs a place. */
    onGone: () => void;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.chat.outgoing);
  const id = $props.id();
  const first = $derived(rows.find((row) => row.state === "waiting"));
  /** Words in the box are never written over. */
  const taken = $derived(!!box.text || !!box.busy);

  async function act({ currentTarget }: MouseEvent, done: Promise<void>): Promise<void> {
    const button = currentTarget as HTMLElement;
    await done;
    await tick();
    // A button that is off for a moment loses the focus too.
    if (document.activeElement !== document.body) return;
    if (button.isConnected) button.focus({ preventScroll: true });
    else onGone();
  }

  /** Why it waits or did not go, where that can be said in words; a code is never shown. */
  function reason({ id: row, state, code }: OutgoingRow): string {
    if (state === "waiting") {
      if (code === "HOST_OFFLINE") return i18n.t.chatComposer.hostOffline;
      // The others wait for the first.
      if (row === first?.id && wait) return { working: copy.working, asking: copy.asking, draft: i18n.t.chatComposer.queuedDraft }[wait];
      return code === "INLET_GONE" ? copy.notTaking : "";
    }
    if (state !== "failed" || !code) return "";
    if (code === "QUEUE_EXPIRED") return copy.expired;
    if (code === "SESSION_GONE" || code === "CONVERSATION_INACTIVE") return copy.sessionEnded;
    if (code === "CONVERSATION_ACCESS_LOST") return copy.accessLost;
    if (code === "CONVERSATION_CHANGED") return copy.changed;
    if (code === "SESSION_LEASED") return i18n.t.conversations.leased;
    return disabled.has(code) ? copy.automationOff : "";
  }

  function problem(row: OutgoingRow): string {
    const why = box.problems.get(row.id);
    if (why === "tooLate") return row.state === "waiting" || row.state === "delivered" ? copy.tooLate : "";
    if (why === "withdraw") return row.state === "waiting" ? copy.withdrawFailed : "";
    return why === "remove" ? copy.removeFailed : "";
  }
</script>

<ul class="grid grid-cols-1 gap-4" data-testid="chat-outgoing">
  {#each rows as row (row.id)}
    {@const busy = box.removing.has(row.id)}
    {@const over = row.state === "failed" || row.state === "uncertain" || row.state === "withdrawn"}
    <!-- ⚠ No way to send an uncertain one again: it may have arrived. -->
    {@const again = row.mine && !ended && row.text !== "" && (row.state === "failed" || row.state === "withdrawn")}
    <li class="ml-auto grid max-w-[84%] min-w-0 justify-items-end gap-1" data-pdmux-item={`o/${row.id}`} data-testid="chat-outgoing-row" data-state={row.state}>
      <!-- One that ended on an older server comes without its words. -->
      {#if row.text}
        <div class="bg-muted max-w-full min-w-0 rounded-2xl rounded-br-sm px-3.5 py-2">
          <span class="sr-only">{i18n.t.chat.you}</span>
          <p class="min-w-0 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap">{row.text}</p>
        </div>
      {/if}
      <div class="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-right text-xs">
        <time class="text-muted-foreground tabular-nums" datetime={row.createdAt} title={times.full(row.createdAt)}>{times.clock(row.createdAt)}</time>
        <span class={row.state === "failed" ? "text-status-danger" : "text-muted-foreground"}>{copy[row.state]}</span>
        {#if reason(row)}<span class={row.state === "failed" ? "text-status-danger" : "text-muted-foreground"}>{reason(row)}</span>{/if}
        {#if row.mine && (row.state === "waiting" || over)}
          <!-- The buttons move to a second line together. -->
          <span class="flex gap-2">
            {#if row.state === "waiting"}
              <Button variant="ghost" size="sm" class="tap-target" disabled={busy} onclick={(event) => void act(event, box.withdraw(row))}>{copy.withdraw}</Button>
            {/if}
            {#if again}
              <Button variant="outline" size="sm" class="tap-target" disabled={busy || taken} aria-describedby={taken ? `${id}-taken` : undefined} onclick={(event) => void act(event, box.reuse(row))}>{copy.reuse}</Button>
            {/if}
            {#if over}
              <Button variant="ghost" size="sm" class="tap-target" disabled={busy} onclick={(event) => void act(event, box.discard(row))}>{copy.remove}</Button>
            {/if}
          </span>
        {/if}
      </div>
      {#if again && taken && !busy}<p id={`${id}-taken`} class="text-muted-foreground text-right text-xs">{copy.boxTaken}</p>{/if}
      {#if problem(row)}<p class="text-status-danger text-right text-xs" role="alert">{problem(row)}</p>{/if}
    </li>
  {/each}
</ul>
