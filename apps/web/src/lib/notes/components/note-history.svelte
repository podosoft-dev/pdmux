<script lang="ts">
  import { onMount } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
  import SlidersHorizontalIcon from "@lucide/svelte/icons/sliders-horizontal";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import { SHELL_STACKED_QUERY, type TerminalSlot } from "@pdmux/core";
  import { Button } from "#lib/components/ui/button/index.js";
  import { useHostRows } from "#lib/dashboard/host-rows.svelte.js";
  import { revealSession } from "#lib/dashboard/reveal-session.js";
  import { managedSessions } from "#lib/dashboard/session-manager.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { notesApi } from "../api";
  import { NoteHistory } from "../note-history.svelte";
  import { noteTimes } from "../note-times";
  import { noteKey, noteRef } from "../notes-model";
  import { rereadInLanguage } from "../reread-in-language.svelte";
  import { endWords, keptWords, runningRef } from "../thread-model";
  import type { HistoryFilters, HistorySession, NoteEnd } from "../types";
  import HistoryEnds from "./history-ends.svelte";
  import NoteCard from "./note-card.svelte";
  import NoteParty from "./note-party.svelte";

  const shell = useShellState();
  const hostRows = useHostRows();
  const stacked = new MediaQuery(SHELL_STACKED_QUERY);
  const i18n = getI18n();
  const copy = $derived(i18n.t.notes);
  const times = $derived(noteTimes(i18n.locale));
  let typed = $state("");
  let expanded = $state(false);
  let gone = $state(false);
  let list = $state.raw(new NoteHistory({}));
  const filters = $derived(list.filters);
  const selected = $derived([filters.fromHost, filters.toHost, filters.fromSession, filters.toSession].filter(Boolean).length);
  let fromSessions = $state.raw<HistorySession[]>([]);
  let toSessions = $state.raw<HistorySession[]>([]);
  let pause: ReturnType<typeof setTimeout> | undefined;

  async function refresh(): Promise<void> {
    const current = list;
    await current.refresh();
    if (current !== list || !current.page) return;
    fromSessions = current.page.fromSessions;
    toSessions = current.page.toSessions;
  }

  function update(next: HistoryFilters): void {
    clearTimeout(pause);
    gone = false;
    list = new NoteHistory({ ...next, q: typed.trim() || undefined });
    void refresh();
  }

  function search(): void {
    clearTimeout(pause);
    pause = setTimeout(() => update(filters), 250);
  }

  onMount(() => {
    void refresh();
    const stop = shell.feed.onNotesChanged(() => void refresh());
    return () => {
      clearTimeout(pause);
      stop();
    };
  });
  rereadInLanguage(() => void refresh());

  const slots = $derived.by(() => {
    const result = new Map<string, TerminalSlot>();
    for (const row of managedSessions(hostRows().map((row) => row.view), "", "", shell.feed.now)) {
      const ref = noteRef(row.slot);
      if (row.online && ref) result.set(noteKey(ref), row.slot);
    }
    return result;
  });

  async function jump(end: NoteEnd, at: string): Promise<void> {
    const ref = runningRef(end);
    if (!ref) return;
    gone = false;
    try {
      // The same tmux id can now belong to another session.
      const { endedAt } = await notesApi.session({ ...ref, at });
      const slot = slots.get(noteKey(ref));
      if (slot && !endedAt) {
        await revealSession(shell, slot, stacked.current);
        return;
      }
    } catch {
      // A revoked host can disappear between the two reads.
    }
    gone = true;
    void refresh();
  }
</script>

{#snippet party(end: NoteEnd, label: string, at: string)}
  {@const ref = runningRef(end)}
  <div class="flex min-w-0 flex-1 items-center gap-1 text-xs">
    <span class="text-muted-foreground min-w-8 @sm:sr-only">{label}</span>
    <NoteParty {end} chipIcon />
    {#if ref && slots.has(noteKey(ref))}
      {@const words = endWords(end, copy)}
      {@const open = fmt(copy.history.open, { session: words.name, host: words.host ?? "" })}
      <Button variant="ghost" size="icon" class="tap-target size-8 shrink-0" aria-label={open} title={open} onclick={() => void jump(end, at)} data-testid="history-open-session">
        <SquareTerminalIcon class="size-4" aria-hidden="true" />
      </Button>
    {/if}
  </div>
{/snippet}

<div class="min-h-0 flex-1 overflow-y-auto">
  <div class="mx-auto grid max-w-3xl grid-cols-1 gap-2 px-3 py-3">
    <div class="flex items-center gap-2">
      <input type="search" class="bg-surface-recess text-ui h-9 min-w-0 flex-1 rounded-md border px-3 pointer-coarse:h-11" bind:value={typed} oninput={search} maxlength={200} aria-label={copy.find} placeholder={copy.findHint} data-testid="history-search" />
      <Button variant={expanded ? "secondary" : "outline"} size="sm" class="tap-target" aria-expanded={expanded} onclick={() => expanded = !expanded} data-testid="history-filters">
        <SlidersHorizontalIcon class="size-4" aria-hidden="true" />{copy.history.filters}{selected ? " (" + selected + ")" : ""}
      </Button>
    </div>
    {#if expanded}
      <HistoryEnds {fromSessions} {toSessions} {filters} onchange={update} />
    {/if}
    <div class="flex flex-wrap items-center">
      {#each ([undefined, "read", "unread"] as const) as read}
        <Button variant={filters.read === read ? "secondary" : "ghost"} size="sm" class="tap-target px-2" aria-pressed={filters.read === read} onclick={() => update({ ...filters, read })} data-testid={"history-" + (read ?? "all")}>{read ? copy.history[read] : copy.ends.all}</Button>
      {/each}
      {#if selected || filters.read || typed || filters.q}
        <Button variant="ghost" size="sm" class="tap-target ms-auto px-2" onclick={() => { typed = ""; update({}); }} data-testid="history-reset">{copy.history.reset}</Button>
      {/if}
    </div>
    {#if gone}<p role="alert" class="text-status-danger text-ui">{copy.history.gone}</p>{/if}
    {#if list.failed}
      <div role="alert" class="text-ui"><span class="text-status-danger">{copy.readFailed}</span> <Button variant="outline" size="sm" class="tap-target" onclick={() => void refresh()} data-testid="history-retry">{copy.retry}</Button></div>
    {/if}
    {#if list.page}
      <ul class="@container grid grid-cols-1 gap-2">
        {#each list.page.notes as note, index (note.id)}
          {#if index === 0 || times.day(list.page.notes[index - 1]!.createdAt) !== times.day(note.createdAt)}
            <li class="text-muted-foreground pt-2 text-xs font-medium">{times.heading(note.createdAt)}</li>
          {/if}
          <NoteCard {note} {times} now={shell.feed.now} own={false} second={false}>
            {#snippet parties()}
              <div class="flex flex-col gap-1 @sm:flex-row @sm:items-center @sm:gap-2">
                {@render party(note.from, copy.history.sender, note.createdAt)}
                <ArrowRightIcon class="text-muted-foreground hidden size-4 shrink-0 @sm:block" aria-hidden="true" />
                {@render party(note.to, copy.history.recipient, note.createdAt)}
              </div>
            {/snippet}
          </NoteCard>
        {:else}
          <li class="text-ui py-5" data-testid="history-empty">{selected || filters.q || filters.read ? copy.history.empty : copy.noneNow}</li>
        {/each}
      </ul>
      {#if list.page.next}
        <Button variant="outline" class="tap-target justify-self-start" disabled={list.readingMore} onclick={() => void list.more()} data-testid="history-more">{copy.olderMore}</Button>
        {#if list.moreFailed}<p role="alert" class="text-status-danger text-xs">{copy.olderFailed}</p>{/if}
      {:else}
        <p class="text-muted-foreground py-2 text-xs">{keptWords(list.page.retentionDays, copy)}</p>
      {/if}
    {:else if !list.failed}
      <p class="text-muted-foreground text-ui">{copy.reading}</p>
    {/if}
  </div>
</div>
