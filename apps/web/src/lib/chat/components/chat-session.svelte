<script lang="ts">
  /**
   * The chat of the session this was made for (`chat-view.svelte` makes another for another).
   *
   * ⚠ WHAT IS SEEN IS WHAT WAS ON SCREEN (the inbox's counts go by it): the end of the whole thread,
   * in a window the person looks at. A filter, a search, a side that could not be read or a place
   * further up hides newer messages, so none of those says anything. Notes and answers are read each
   * for themselves, so each is seen up to its own newest one on screen (`ChatThread.drawn`).
   */
  import { onMount, tick, untrack, type Snippet } from "svelte";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import { Button } from "#lib/components/ui/button/index.js";
  import { conversationsApi } from "#lib/conversations/api.js";
  import type { Target } from "#lib/conversations/model.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { notesApi } from "#lib/notes/api.js";
  import { mayNudge, nudgeHold } from "#lib/notes/note-nudge.js";
  import { noteTimes } from "#lib/notes/note-times.js";
  import { ReadingPlace } from "#lib/notes/reading-place.js";
  import { rereadInLanguage } from "#lib/notes/reread-in-language.svelte.js";
  import { SessionNudge } from "#lib/notes/session-nudge.svelte.js";
  import { counted, keptWords } from "#lib/notes/thread-model.js";
  import { ChatThread } from "../chat-thread.svelte";
  import type { ChatSource } from "../chat-source";
  import { isTyped, stateNow, waitsFor } from "../composer-model";
  import { Covered } from "../covered.svelte";
  import { watchUp } from "../going-up";
  import { chatKey, noteRefOf } from "../model";
  import { entriesOf, firstUnseen, isMine, lastWaiting, matches, otherEnds, type ChatFilter } from "../thread-view";
  import type { ChatTarget } from "../types";
  import ChatComposer from "./chat-composer.svelte";
  import ChatFilters from "./chat-filters.svelte";
  import ChatHead from "./chat-head.svelte";
  import ChatMenu from "./chat-menu.svelte";
  import ChatMessage from "./chat-message.svelte";
  import ChatNote from "./chat-note.svelte";
  import ChatNudge from "./chat-nudge.svelte";
  import ChatOutgoing from "./chat-outgoing.svelte";

  let { source, target: asked, head, lead, actions, filterEnd, onTerminal }: {
    source: ChatSource;
    target: ChatTarget;
    head: boolean;
    lead?: Snippet;
    actions?: Snippet;
    filterEnd?: Snippet;
    onTerminal?: (target: Target) => void;
  } = $props();

  // One session for as long as this lives; its name and host may still change.
  const target = untrack(() => asked);
  const key = chatKey(target);
  const ref = noteRefOf(target);
  // The box outlives this view, and what it sent or took back with it.
  const composer = untrack(() => source.chat.boxOf(target));
  const thread = new ChatThread(target, undefined, composer.ledger);

  const i18n = getI18n();
  const copy = $derived(i18n.t.chat);
  const notes = $derived(i18n.t.notes);
  const times = $derived(noteTimes(i18n.locale));

  let filter = $state.raw<ChatFilter>({ kind: "all" });
  let finding = $state(false);
  let words = $state("");

  const match = $derived.by(() => {
    const [chosen, looked] = [filter, finding ? words : ""];
    return (item: (typeof thread.items)[number]) => matches(item, chosen, looked);
  });
  const filtered = $derived(filter.kind !== "all" || (finding && words.trim() !== ""));
  const shown = $derived(thread.items.filter(match));
  const senders = $derived(otherEnds(thread.items));
  /** The prompts on their way are the AI's side; a search takes those with its words. */
  const sending = $derived.by(() => {
    if (filter.kind !== "all" && filter.kind !== "ai") return [];
    const looked = finding ? words.trim().toLowerCase() : "";
    return thread.outgoing.filter((row) => row.text.toLowerCase().includes(looked));
  });

  /** What was not seen when it was opened, kept: seeing it takes nothing of the line away. */
  let unseen = $state.raw<{ row: ReturnType<typeof source.inbox.rows.get>; upTo: string } | null>(null);
  /** Where that starts. It may be further up than what was read so far: the line then goes up with every older page. */
  const newFrom = $derived(unseen ? (firstUnseen(thread.items.filter((item) => item.at <= unseen!.upTo), unseen.row)?.at ?? null) : null);
  let marked = $state(false);
  $effect(() => {
    if (marked || thread.status !== "ready" || source.inbox.asOf === null) return;
    unseen = untrack(() => ({ row: source.inbox.rows.get(key), upTo: thread.items.at(-1)?.at ?? "" }));
    marked = true;
  });
  const entries = $derived(entriesOf(shown, times, newFrom));

  const showing = $derived(
    thread.status !== "ready" ? thread.status : thread.items.length === 0 && !thread.more ? "empty" : shown.length === 0 ? "nothing" : "shown",
  );

  /** How long notes are kept, said where nothing older is left to read; an AI's messages are not notes. */
  const kept = $derived(
    filter.kind !== "ai" && !thread.more && thread.retentionDays !== null ? keptWords(thread.retentionDays, notes) : null,
  );

  // ── The reading place ──────────────────────────────────────────────────────
  let box = $state<HTMLElement | null>(null);
  let list = $state<HTMLElement | null>(null);
  /** The top of the prompts on their way, where there are any: what was said ends above it. */
  let edge = $state<HTMLElement | null>(null);
  /** The end of what was said is in view, in a box that is on screen. ⚠ A long prompt under it can fill the box alone. */
  let atEnd = $state(false);
  let fresh = $state(0);
  /** Less than the gap above the prompts and a line. */
  const EDGE = 24;
  const place = new ReadingPlace("data-pdmux-item", (follows) => {
    atEnd = (edge ? inBox(edge) : follows) && (place.box?.clientHeight ?? 0) > 0;
    if (atEnd || (follows && !edge)) fresh = 0;
  });

  function inBox(element: HTMLElement): boolean {
    const frame = place.box?.getBoundingClientRect();
    const { top } = element.getBoundingClientRect();
    return !!frame && top >= frame.top + EDGE && top <= frame.bottom + 1;
  }

  function toEnd(): void {
    place.toEnd();
  }

  /** To the end of what was said, also where the prompts under it are longer than the box. */
  function toNewest(): void {
    toEnd();
    if (!box || !edge || inBox(edge)) return;
    box.scrollTop += edge.getBoundingClientRect().top - box.getBoundingClientRect().bottom;
    place.scrolled();
  }

  /** Where the focus goes when the button that had it is gone. */
  const focusThread = (): void => box?.focus({ preventScroll: true });

  // A prompt goes on by itself, and with its state its buttons go.
  $effect.pre(() => {
    void sending;
    if (!untrack(() => edge)?.contains(document.activeElement)) return;
    void tick().then(() => {
      if (document.activeElement === document.body) focusThread();
    });
  });

  /** What went under a filter or a search that hides it would be gone without a trace. */
  function sent(held: boolean): void {
    if (!held || sending.length === thread.outgoing.length) return toEnd();
    finding = false;
    void choose({ kind: "all" });
  }

  $effect.pre(() => {
    void entries;
    void thread.more;
    void thread.olderFailed;
    void sending;
    untrack(() => {
      place.box = box;
      const keep = place.hold();
      void tick().then(() => {
        place.box = box;
        keep();
      });
    });
  });
  $effect(() => {
    place.box = box;
    const under = list;
    return untrack(() => place.observe(under));
  });

  /** For a screen reader, what came while the end is on screen: one short line, never the text itself. */
  let announced = $state("");
  function announce(count: number): void {
    announced = "";
    void tick().then(() => (announced = counted(count, copy.freshOne, copy.fresh)));
  }

  /** What came below while the person read further up. */
  let newest = "";
  let counting: unknown;
  let had = new Set<string>();
  $effect(() => {
    const items = shown;
    const chosen = match;
    untrack(() => {
      if (chosen !== counting) {
        counting = chosen;
        fresh = 0;
      } else if (newest) {
        const came = items.filter((item) => item.at >= newest && !had.has(item.key));
        if (edge ? !atEnd : !place.follows) fresh += came.length;
        else {
          const others = came.filter((item) => (item.kind === "note" ? !isMine(item.note) : item.message.role === "assistant"));
          if (others.length > 0) announce(others.length);
        }
      }
      newest = items.at(-1)?.at ?? "";
      had = new Set(items.map((item) => item.key));
    });
  });

  /** For a screen reader: a prompt that turned out not to have gone, or not surely. Said once, at the change. */
  let turned = $state("");
  let states = new Map<string, string>();
  $effect(() => {
    const rows = thread.outgoing;
    untrack(() => {
      const lost = (["failed", "uncertain"] as const).filter((state) =>
        rows.some((row) => row.state === state && states.has(row.id) && states.get(row.id) !== state),
      );
      states = new Map(rows.map((row) => [row.id, row.state]));
      if (lost.length === 0) return;
      turned = "";
      void tick().then(() => (turned = lost.map((state) => copy.outgoing[state]).join(" ")));
    });
  });

  let olderBox = $state<HTMLElement | null>(null);
  /** The choice whose last step back showed nothing. Going up asks for no more of it: the button does. */
  let fruitless: unknown = null;
  async function older(): Promise<void> {
    const [chosen, before] = [match, shown.length];
    const held = olderBox?.contains(document.activeElement);
    place.release();
    await thread.older(chosen);
    await tick();
    if (chosen === match) fruitless = shown.length === before ? chosen : null;
    if (!thread.more && held && document.activeElement === document.body) focusThread();
  }

  /** The person goes up and nears the top. ⚠ WHAT FAILED IS ASKED FOR AGAIN BY THE BUTTON ALONE, or every move would ask. */
  function goUp(): void {
    if (thread.status === "ready" && thread.more && !thread.readingOlder && !thread.olderFailed && fruitless !== match) void older();
  }
  function scrolled(): void {
    // A screen ahead, so the older ones are mostly there when the person is.
    if (place.scrolled() && box && box.scrollTop < box.clientHeight) goUp();
  }
  $effect(() => (box ? watchUp(box, goUp) : undefined));

  /** A filter keeps reading until it shows something or nothing is left, once for each choice; also where the last one is still read for. */
  async function choose(next: ChatFilter): Promise<void> {
    filter = next;
    await tick();
    toEnd();
    if (thread.readingOlder || (shown.length === 0 && thread.more)) await thread.older(match);
  }

  // ── Seen ───────────────────────────────────────────────────────────────────
  let visible = $state(document.visibilityState === "visible");
  let focused = $state(document.hasFocus());
  const covered = new Covered();
  onMount(() => covered.watch());
  const looking = $derived(marked && atEnd && visible && focused && !covered.now && !filtered && thread.status === "ready" && !thread.failing);
  $effect(() => {
    // What comes under the id of one that ended is the next session's, and nobody looks at that.
    if (!looking || thread.ended) return;
    return untrack(() => source.inbox.watch(target));
  });
  // Scrolled up, covered, not in front or gone. That the session ended is none of these: its last words are drawn still.
  $effect(() => (looking ? () => source.inbox.leave(target) : undefined));
  $effect(() => {
    const upTo = thread.drawn;
    if (!looking) return;
    untrack(() => {
      if (!edge) return source.inbox.see(target, upTo);
      // What has just come may have been put out of view: the place knows once it is drawn.
      void tick().then(() => {
        if (looking) source.inbox.see(target, upTo);
      });
    });
  });

  // ── Reading ────────────────────────────────────────────────────────────────
  onMount(() => {
    void thread.refresh();
    return thread.listen(source.feed);
  });
  /** Read when the server goes, to know that nothing can be read, and when it is back, for what was missed. */
  let reached = untrack(() => !source.feed.stale);
  $effect(() => {
    const now = !source.feed.stale;
    if (now === reached) return;
    reached = now;
    untrack(() => void thread.refresh());
  });
  const host = $derived(source.feed.hosts.find((one) => one.id === target.hostId));
  $effect(() => {
    const sessions = host?.sessions;
    // One opened again after its end was reported: no report from here on says that it was there.
    const past = asked.life === undefined ? source.chat.past(asked) : { born: undefined };
    untrack(() => (past ? thread.over(past.born) : thread.reported(sessions)));
  });
  rereadInLanguage(() => void thread.refresh(true));

  // ── The request to read the notes ─────────────────────────────────────────
  const count = $derived(source.notes.of(ref));
  const unread = $derived(thread.ended ? 0 : (count?.unread ?? 0));
  const nudge = untrack(() => source.chat.asking.get(key)) ?? new SessionNudge(ref);
  const askable = $derived(unread > 0 && mayNudge(host));
  const hold = $derived(nudgeHold(host, ref));
  const nudging = $derived(!thread.ended && (askable || nudge.phase !== "none" || nudge.outcome !== null));
  // Once the session read them no note waits: the request and its answer stay where they stand, and the focus with them.
  let stood: string | null = null;
  const under = $derived.by(() => {
    if (!nudging) return (stood = null);
    return (stood = lastWaiting(entries, source.feed.now) ?? (entries.some((entry) => entry.item.key === stood) ? stood : null));
  });
  let counting_unread = 0;
  $effect(() => {
    const now = unread;
    untrack(() => {
      if (now > counting_unread) nudge.forget();
      counting_unread = now;
    });
  });

  async function ask(): Promise<void> {
    const { asking } = source.chat;
    asking.set(key, nudge);
    await nudge.ask();
    asking.delete(key);
    // "No unread note waits" may be news here too.
    await Promise.all([source.notes.refresh(), thread.refresh()]);
  }

  // ── The menu's actions ────────────────────────────────────────────────────
  let toolError = $state("");
  let busy = $state(false);
  const connected = $derived(thread.conversations.find((chat) => chat.connected));
  const wait = $derived(waitsFor(stateNow(host, target, connected), isTyped(host, target)));

  async function act(action: () => Promise<unknown>, failed: () => string): Promise<boolean> {
    if (busy) return false;
    busy = true;
    toolError = "";
    try {
      await action();
      await Promise.all([source.notes.refresh(), thread.refresh()]);
      return true;
    } catch {
      toolError = failed();
      return false;
    } finally {
      busy = false;
    }
  }
</script>

<svelte:window onfocus={() => (focused = true)} onblur={() => (focused = false)} />
<svelte:document onvisibilitychange={() => (visible = document.visibilityState === "visible")} />

{#snippet keptLine(centred: boolean)}
  {#if kept}<p class={["text-muted-foreground text-xs", centred && "text-center"]} data-testid="chat-kept">{kept}</p>{/if}
{/snippet}

{#snippet onTheWay()}
  {#if sending.length > 0}
    <div bind:this={edge}>
      <ChatOutgoing rows={sending} box={composer} {times} {wait} ended={thread.ended} onGone={focusThread} />
    </div>
  {/if}
{/snippet}

{#snippet menu()}
  <ChatMenu
    accepting={!count?.muted}
    known={source.notes.known}
    ended={thread.ended}
    {unread}
    {busy}
    connected={!!connected}
    onAccepting={(next) => void act(() => notesApi.setAccepting(ref, next), () => notes.switchFailed)}
    onMarkRead={() => void act(() => notesApi.ackAll(ref), () => notes.switchFailed)}
    onFind={() => (finding = true)}
    onTerminal={onTerminal && !thread.ended ? () => onTerminal(target) : undefined}
    onDisconnect={() => (connected ? act(() => conversationsApi.disconnect(connected.id), () => i18n.t.conversations.disconnectFailed) : Promise.resolve(false))}
  />
{/snippet}

{#if head}
  <ChatHead target={asked} ai={!!connected} ended={thread.ended} {lead} {actions} {menu} />
{/if}
<ChatFilters {filter} {senders} bind:finding bind:words onChoose={(next) => void choose(next)} menu={head ? undefined : menu} end={filterEnd} />
{#if toolError}<p class="text-status-danger mx-auto w-full max-w-3xl shrink-0 px-3 pb-1 text-xs" role="alert" data-testid="chat-tool-error">{toolError}</p>{/if}
{#if thread.missing}
  <div class="mx-auto flex w-full max-w-3xl shrink-0 items-center gap-2 px-3 pb-1 text-xs" role="alert" data-testid="chat-missing" data-missing={thread.missing}>
    <p class="text-status-warning min-w-0 flex-1">{thread.missing === "notes" ? copy.missingNotes : copy.missingAi}</p>
    <Button variant="outline" size="sm" class="tap-target shrink-0" onclick={() => void thread.refresh()} data-testid="chat-missing-retry"><RotateCwIcon class="size-3.5" aria-hidden="true" />{notes.retry}</Button>
  </div>
{/if}

{#if thread.away}<p class="text-muted-foreground mx-auto w-full max-w-3xl shrink-0 px-3 pb-1 text-xs" role="status" data-testid="chat-away">{copy.away}</p>{/if}

<div class="relative flex min-h-0 flex-1 flex-col">
  <p class="sr-only" role="status" data-testid="chat-announced">{announced}</p>
  <p class="sr-only" role="status" data-testid="chat-outgoing-announced">{turned}</p>
  <p class="sr-only" role="status" data-testid="chat-older-announced">{thread.readingOlder ? copy.olderReading : ""}</p>
  <!-- The box takes the focus, so the arrow keys scroll it in every browser. It is `relative`, so what is
       placed out of view inside it (the words for a screen reader) stays inside it and scrolls no page. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={box}
    class="focus-visible:ring-ring/50 relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-3 pb-4 outline-none [overflow-anchor:none] focus-visible:ring-3 focus-visible:ring-inset"
    role="region"
    aria-label={fmt(copy.threadOf, { name: asked.name })}
    tabindex="0"
    onscroll={scrolled}
    data-testid="chat-thread"
    data-chat-state={showing}
  >
    <!-- The column of the box below (`composer-box.svelte`): 768px with its 12px sides. The scrollbar stays at the edge. -->
    <div bind:this={list} class="mx-auto grid w-full max-w-[46.5rem] grid-cols-1 gap-4">
      {#if showing === "reading"}
        <p class="text-muted-foreground text-sm" role="status">{copy.reading}</p>
      {:else if showing === "failed"}
        <div>
          <p class="text-status-danger text-sm" role="alert">{copy.failed}</p>
          <Button variant="outline" size="sm" class="tap-target mt-3" onclick={() => void thread.refresh()} data-testid="chat-retry"><RotateCwIcon class="size-3.5" aria-hidden="true" />{notes.retry}</Button>
        </div>
      {:else if showing === "empty"}
        <!-- Of one that ended, what was said may only not be readable by its id any more. -->
        {#if !thread.ended && sending.length === 0}<p class="text-muted-foreground text-sm">{copy.empty}</p>{/if}
        {@render keptLine(false)}
        {@render onTheWay()}
      {:else}
        {#if thread.more}
          <div bind:this={olderBox} class="mx-auto flex w-fit flex-col items-center gap-1" data-testid="chat-older-place">
            {#if thread.olderFailed}<p class="text-status-danger text-xs" role="alert">{copy.olderFailed}</p>{/if}
            <!-- Not `disabled` while it reads: that would take the focus away from who pressed it. -->
            <Button variant="outline" size="sm" class="tap-target aria-disabled:opacity-60" aria-disabled={thread.readingOlder} onclick={() => void older()} data-testid="chat-older">
              {#if thread.readingOlder}<LoaderCircleIcon class="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />{copy.olderReading}
              {:else if thread.olderFailed}<RotateCwIcon class="size-3.5" aria-hidden="true" />{notes.retry}
              {:else}{copy.older}{/if}
            </Button>
          </div>
        {/if}
        {@render keptLine(true)}
        {#if showing === "nothing"}
          {#if sending.length === 0}<p class="text-muted-foreground text-center text-sm" data-testid="chat-nothing">{finding && words.trim() ? copy.nothingFound : copy.nothing}</p>{/if}
        {:else}
          <ol class="grid grid-cols-1 gap-4" data-testid="chat-list">
            {#each entries as entry (entry.item.key)}
              <li class="grid min-w-0 grid-cols-1 gap-4" data-pdmux-item={entry.item.key}>
                {#if entry.day}<p data-pdmux-over class="text-muted-foreground text-center text-xs" data-testid="chat-day">{entry.day}</p>{/if}
                {#if entry.fresh}
                  <p data-pdmux-over class="text-primary before:border-primary/40 after:border-primary/40 flex items-center gap-2 text-xs font-medium before:flex-1 before:border-t after:flex-1 after:border-t" data-testid="chat-new-line">{copy.newHere}</p>
                {/if}
                {#if entry.switched}
                  <p data-pdmux-over class="text-muted-foreground text-center text-xs" data-testid="chat-other-conversation">{copy.otherConversation}</p>
                {/if}
                {#if entry.item.kind === "note"}
                  <ChatNote note={entry.item.note} {times} now={source.feed.now} />
                {:else}
                  <ChatMessage item={entry.item} head={entry.head} {times} />
                {/if}
                {#if entry.item.key === under}
                  <ChatNudge {nudge} {askable} {hold} {unread} mine={entry.item.kind === "note" && isMine(entry.item.note)} onAsk={ask} />
                {/if}
              </li>
            {/each}
          </ol>
        {/if}
        {#if nudging && under === null}
          <ChatNudge {nudge} {askable} {hold} {unread} mine={false} onAsk={ask} />
        {/if}
        {@render onTheWay()}
      {/if}
    </div>
  </div>
  <div class="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center" aria-live="polite">
    {#if fresh > 0}
      <Button variant="outline" size="sm" class="tap-target bg-background dark:bg-background dark:hover:bg-muted pointer-events-auto rounded-full shadow-md" onclick={toNewest} data-testid="chat-fresh"><ArrowDownIcon class="size-3.5" aria-hidden="true" />{counted(fresh, copy.freshOne, copy.fresh)}</Button>
    {/if}
  </div>
</div>

<ChatComposer {source} {thread} onSent={sent} {onTerminal} />
