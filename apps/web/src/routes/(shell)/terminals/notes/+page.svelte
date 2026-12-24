<script lang="ts">
  /**
   * Every exchange of notes in the organization (`docs/SESSION-NOTES.md` §2): the pairs of ends, the
   * last to write first, and the thread of the one that is open. Two columns from 900px; below that
   * one at a time, and Back returns from a thread to the pairs.
   *
   * ⚠ IT READS AND MARKS NOTHING. A note is left from the panel of the session it is for, which this
   * page opens beside itself.
   */
  import { onDestroy, tick, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { pushState } from "$app/navigation";
  import { page } from "$app/state";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import SearchIcon from "@lucide/svelte/icons/search";
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import XIcon from "@lucide/svelte/icons/x";
  import { SHELL_STACK_MAX_WIDTH } from "@pdmux/core";
  import ConversationTabs from "#lib/conversations/ConversationTabs.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { TERMINALS_PATH } from "#lib/dashboard/shell-paths.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { notesApi } from "#lib/notes/api.js";
  import NoteHistoryView from "#lib/notes/components/note-history.svelte";
  import NotePairRow from "#lib/notes/components/note-pair-row.svelte";
  import NoteParty from "#lib/notes/components/note-party.svelte";
  import NoteThreadBox from "#lib/notes/components/note-thread.svelte";
  import { NoteExchanges } from "#lib/notes/note-exchanges.svelte.js";
  import { endIcon } from "#lib/notes/note-icons.js";
  import { NoteThread } from "#lib/notes/note-thread.svelte.js";
  import { rereadInLanguage } from "#lib/notes/reread-in-language.svelte.js";
  import { counted, endKey, endWords, keptWords, ofPair, pairSource, runningRef, type NotePair } from "#lib/notes/thread-model.js";
  import type { Note, NoteEnd } from "#lib/notes/types.js";

  const shell = useShellState();
  const i18n = getI18n();
  const copy = $derived(i18n.t.notes);
  const wide = new MediaQuery(`min-width: ${SHELL_STACK_MAX_WIDTH}px`, true);

  /** The longest search the server takes. */
  const WORDS_MAX = 200;
  const PAUSE_MS = 250;

  const chronological = $derived((page.state as { notesHistory?: boolean }).notesHistory ?? (page.url.searchParams.get("view") === "history"));
  function switchView(recent: boolean): void {
    if (recent === chronological) return;
    const url = new URL(page.url.href);
    if (recent) url.searchParams.set("view", "history");
    else url.searchParams.delete("view");
    pushState(url, { ...page.state, notesHistory: recent, pdmuxNotes: undefined });
  }

  // --- the pairs --------------------------------------------------------------
  const all = new NoteExchanges();
  let typed = $state("");
  /** The answer to what is typed; until it comes the list before it stays. */
  let hits = $state.raw<NoteExchanges | null>(null);
  const list = $derived(hits ?? all);
  let pause: ReturnType<typeof setTimeout> | undefined;

  function search(): void {
    clearTimeout(pause);
    const words = typed.trim();
    if (!words) {
      hits = null;
      return;
    }
    pause = setTimeout(() => {
      const next = new NoteExchanges(words);
      void next.refresh().then(() => {
        if (typed.trim() === words) hits = next;
      });
    }, PAUSE_MS);
  }

  let find = $state<HTMLInputElement | null>(null);
  function clear(): void {
    typed = "";
    search();
    find?.focus();
  }

  // --- the open one -----------------------------------------------------------
  let chosen = $state.raw<NotePair | null>(null);
  const chosenKey = $derived(chosen?.key ?? null);
  let thread = $state.raw<NoteThread | null>(null);
  /** Below 900px the thread is on screen only as a step of its own in the history. */
  const threadOpen = $derived(chosen !== null && (page.state as { pdmuxNotes?: string }).pdmuxNotes === "thread");

  // A wide window has room for a thread, so it opens the pair that wrote last.
  $effect(() => {
    const first = all.pairs[0];
    if (wide.current && first && untrack(() => chosen === null)) chosen = first;
  });

  // The open pair as the last answer has it. A session that ended has another key and the same last note.
  $effect(() => {
    const pairs = [...all.pairs, ...(hits?.pairs ?? [])];
    untrack(() => {
      const open = chosen;
      if (open) chosen = pairs.find((pair) => pair.last.id === open.last.id) ?? pairs.find((pair) => pair.key === open.key) ?? open;
    });
  });

  $effect(() => {
    if (!chosenKey) return;
    const pair = untrack(() => chosen);
    const source = pair && pairSource(pair);
    if (!pair || !source) return;
    const next = new NoteThread({
      read: (cursor) => notesApi.session(source, cursor),
      keep: ofPair(pair),
      known: [pair.last],
      total: { notes: pair.notes, asOf: pair.last.createdAt },
    });
    thread = next;
    void next.refresh();
  });

  function open(pair: NotePair): void {
    chosen = pair;
    if (!wide.current) pushState("", { ...page.state, pdmuxNotes: "thread" });
  }

  let back = $state<HTMLElement | null>(null);
  // One column: the focus goes with the person, into the thread and back to the pair they came from.
  let wasOpen = false;
  $effect(() => {
    const now = threadOpen;
    if (now === wasOpen) return;
    wasOpen = now;
    if (wide.current) return;
    const key = untrack(() => chosenKey) ?? "";
    void tick().then(() => (now ? back : document.querySelector<HTMLElement>(`[data-pdmux-pair="${CSS.escape(key)}"]`))?.focus({ preventScroll: true }));
  });

  async function reread(): Promise<void> {
    // The pairs first: they say whether the open one is still the thread being read.
    await Promise.all([all.refresh(), hits?.refresh()]);
    await tick();
    await thread?.refresh();
  }
  $effect(() => {
    if (chronological) return;
    untrack(() => void (chosen ? reread() : all.refresh()));
    return shell.feed.onNotesChanged(() => void reread());
  });
  // The open thread, the pairs and what is searched for alike.
  rereadInLanguage(() => { if (!chronological) void reread(); });
  onDestroy(() => clearTimeout(pause));

  const second = (note: Note): boolean => chosen !== null && endKey(note.from) === endKey(chosen.ends[1]);
  const name = (end: NoteEnd): string => endWords(end, copy).name;

  function leaveNote(end: NoteEnd): void {
    const ref = runningRef(end);
    if (ref) shell.notePanel.show({ ref, ...endWords(end, copy) });
  }
</script>

<svelte:head><title>{copy.all} · PDMux</title></svelte:head>

<div class="flex h-full min-h-0 min-w-0 flex-col" data-pdmux-region="page" data-testid="notes-page">
  <header class="flex h-11 shrink-0 items-center gap-2 border-b ps-2 min-[900px]:h-12 min-[900px]:pe-3" data-testid="notes-page-header">
    <Button
      variant={shell.layout.sidebarOpen ? "secondary" : "ghost"}
      size="icon"
      class="hidden size-8 shrink-0 pointer-coarse:size-11 min-[1200px]:inline-flex"
      aria-label={copy.toggleList}
      title={copy.toggleList}
      aria-pressed={shell.layout.sidebarOpen}
      onclick={() => shell.toggleList()}
      data-testid="notes-list-toggle"
    ><PanelLeftIcon class="size-4" aria-hidden="true" /></Button>
    {#if threadOpen && !wide.current}
      <Button bind:ref={back} variant="ghost" size="icon" class="size-11 shrink-0" aria-label={copy.backToPairs} title={copy.backToPairs} onclick={() => history.back()} data-testid="notes-back"><ChevronLeftIcon class="size-5" aria-hidden="true" /></Button>
    {:else}
      <Button href={TERMINALS_PATH} variant="ghost" size="icon" class="size-11 shrink-0 min-[900px]:size-8 min-[900px]:pointer-coarse:size-11" aria-label={copy.backToTerminals} title={copy.backToTerminals} data-testid="notes-back"><ChevronLeftIcon class="size-5 min-[900px]:size-4" aria-hidden="true" /></Button>
    {/if}
    <h1 class="min-w-0 flex-1 truncate text-base font-semibold"><span class="max-[480px]:hidden">{copy.all}</span><span class="min-[481px]:hidden">{copy.title}</span></h1>
    {#if !threadOpen || wide.current}
      <div class="flex pe-1">
        <Button variant={chronological ? "secondary" : "ghost"} size="sm" class="tap-target px-2" aria-pressed={chronological} onclick={() => switchView(true)} data-testid="notes-by-time">{copy.history.recent}</Button>
        <Button variant={chronological ? "ghost" : "secondary"} size="sm" class="tap-target px-2" aria-pressed={!chronological} onclick={() => switchView(false)} data-testid="notes-by-pair">{copy.history.byPair}</Button>
      </div>
    {/if}
  </header>
  <ConversationTabs notes />

  {#if chronological}
    <NoteHistoryView />
  {:else}
    <div
      class={["grid min-h-0 flex-1 grid-cols-1 min-[900px]:grid-cols-[360px_minmax(0,1fr)]", shell.notePanel.open ? "min-[1200px]:grid-cols-[280px_minmax(0,1fr)]" : ""]}
      data-pdmux-notes-open={threadOpen ? "thread" : "pairs"}
    >
      <section class={["border-line-soft min-h-0 min-w-0 flex-col min-[900px]:flex min-[900px]:border-e", threadOpen ? "hidden" : "flex"]} aria-label={copy.pairs} data-testid="notes-pairs-column">
        <label class="bg-surface-recess focus-within:ring-ring/50 mx-3 my-2 flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 focus-within:ring-3 pointer-coarse:h-11 min-[900px]:mx-4">
          <SearchIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
          <input
            bind:this={find}
            bind:value={typed}
            class="placeholder:text-muted-foreground text-ui min-w-0 flex-1 self-stretch bg-transparent outline-none pointer-coarse:text-base [&::-webkit-search-cancel-button]:hidden"
            type="search"
            maxlength={WORDS_MAX}
            placeholder={copy.findHint}
            aria-label={copy.find}
            oninput={search}
            data-testid="notes-find"
          />
          {#if typed}
            <Button variant="ghost" size="icon-sm" class="text-muted-foreground -me-2 pointer-coarse:size-11" aria-label={copy.clear} title={copy.clear} onclick={clear} data-testid="notes-find-clear"><XIcon class="size-4" aria-hidden="true" /></Button>
          {/if}
        </label>
        <div class="min-h-0 flex-1 overflow-y-auto" data-testid="notes-pairs-scroll" data-pdmux-notes-state={list.status === "ready" ? (list.pairs.length > 0 ? "shown" : list.words ? "none-found" : "empty") : list.status}>
          {#if list.status === "failed"}
            <div class="px-3 py-3 min-[900px]:px-4">
              <p class="text-status-danger text-ui leading-5" role="alert">{copy.readFailed}</p>
              <Button variant="outline" size="sm" class="mt-3 tap-target" onclick={() => void list.retry()} data-testid="notes-pairs-retry"><RotateCwIcon class="size-3.5" aria-hidden="true" />{copy.retry}</Button>
            </div>
          {:else if list.status === "reading"}
            <p class="text-muted-foreground text-ui px-3 py-3 leading-5 min-[900px]:px-4" role="status">{copy.reading}</p>
          {:else if list.pairs.length === 0}
            <div class="grid gap-2 px-3 py-3 min-[900px]:px-4">
              {#if list.words}
                <p class="text-ui leading-5">{fmt(copy.noneFound, { words: list.words })}</p>
                <p class="text-muted-foreground text-xs leading-4">{keptWords(list.retentionDays ?? 0, copy)}</p>
              {:else}
                <p class="text-ui leading-5">{list.retentionDays ? (list.retentionDays === 1 ? copy.noneInOneDay : fmt(copy.noneInDays, { days: list.retentionDays })) : copy.noneNow}</p>
                <p class="text-muted-foreground text-xs leading-4">{copy.howTheyCome}</p>
              {/if}
            </div>
          {:else}
            <ul class="grid grid-cols-1 gap-0.5 px-1 min-[900px]:px-2" data-testid="notes-pairs">
              {#each list.pairs as pair (pair.key)}
                <li><NotePairRow {pair} words={list.words} current={wide.current && pair.key === chosenKey} now={shell.feed.now} onclick={() => open(pair)} /></li>
              {/each}
            </ul>
            <div class="grid justify-items-start gap-2 px-3 pt-3 pb-4 min-[900px]:px-4">
              {#if list.hasMore}
                <Button variant="outline" size="sm" class="tap-target" disabled={list.readingMore} onclick={() => void list.more()} data-testid="notes-pairs-more">{copy.morePairs}</Button>
                {#if list.moreFailed}<p class="text-status-danger text-xs" role="alert">{copy.olderFailed}</p>{/if}
              {:else}
                <p class="text-muted-foreground text-xs leading-4" data-testid="notes-kept">{keptWords(list.retentionDays ?? 0, copy)}</p>
              {/if}
            </div>
          {/if}
        </div>
      </section>

      <section class={["min-h-0 min-w-0 flex-col min-[900px]:flex", threadOpen ? "flex" : "hidden"]} aria-label={copy.title} data-testid="notes-thread-column">
        {#if chosen && thread}
          <header class="border-line-soft shrink-0 border-b px-3 py-2 min-[900px]:px-4" data-testid="notes-ends">
            {#each chosen.ends as end, at (at)}
              {@const Icon = endIcon(end)}
              <div class="text-ui flex min-h-7 items-center gap-2 leading-5 pointer-coarse:min-h-11">
                <Icon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
                <NoteParty {end} />
                {#if runningRef(end)}
                  <Button variant="ghost" size="sm" class="-me-2.5 shrink-0 tap-target" aria-label={fmt(copy.writeFor, { session: name(end) })} onclick={() => leaveNote(end)} data-testid="notes-write"><StickyNoteIcon class="size-3.5" aria-hidden="true" />{copy.write}</Button>
                {/if}
              </div>
            {/each}
          </header>
          {#key thread}
            <NoteThreadBox {thread} {second} label={fmt(copy.threadBetween, { a: name(chosen.ends[0]), b: name(chosen.ends[1]) })} now={shell.feed.now} class="px-3 min-[900px]:px-4" listClass="max-w-[720px]" olderClass="max-[899px]:mx-auto">
              {#snippet empty()}<p class="text-ui leading-5">{copy.noneNow}</p>{/snippet}
            </NoteThreadBox>
          {/key}
        {:else if list.status === "ready" && list.pairs.length > 0}
          <p class="text-muted-foreground text-ui p-3 leading-5 min-[900px]:p-4">{copy.choose}</p>
        {/if}
      </section>
    </div>
  {/if}
</div>
