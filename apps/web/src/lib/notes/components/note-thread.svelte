<script lang="ts">
  /**
   * A thread of notes in its own scrolling box, oldest first, opened at its end: one session's
   * (`own`), or a pair's. Mount it anew for another thread (`{#key thread}`): its place belongs to one.
   *
   * ⚠ A NEW NOTE NEVER MOVES WHAT A PERSON IS READING. At the end the box follows; anywhere else the
   * note they see stays where it is, whatever came under it, went above it or was read before it, and
   * a button says how many are new. The browser's own scroll anchoring is off: Safari has none, and
   * two of them would move it twice.
   */
  import { tick, untrack, type Snippet } from "svelte";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { NoteThread } from "../note-thread.svelte";
  import { noteTimes } from "../note-times";
  import { counted, keptWords } from "../thread-model";
  import type { Note } from "../types";
  import NoteCard from "./note-card.svelte";

  let {
    thread,
    second,
    own = false,
    label,
    now,
    class: className = "",
    listClass = "",
    olderClass = "mx-auto",
    empty,
    after,
  }: {
    thread: NoteThread;
    /** Whether a note is the second voice's. */
    second: (note: Note) => boolean;
    own?: boolean;
    /** Whose notes these are, for a screen reader. */
    label: string;
    now: number;
    /** The box's padding. */
    class?: string;
    listClass?: string;
    olderClass?: string;
    /** What the thread says when it has no notes. */
    empty: Snippet;
    /** Something about the notes, under the newest one. It scrolls with them, so it takes no room from them. */
    after?: Snippet;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.notes);
  const times = $derived(noteTimes(i18n.locale));
  const days = $derived.by(() => {
    let day = "";
    return thread.notes.map((note) => {
      const at = times.day(note.createdAt);
      const heading = at === day ? null : times.heading(note.createdAt);
      day = at;
      return { note, heading };
    });
  });

  let box = $state<HTMLElement | null>(null);
  let tail = $state<HTMLElement | null>(null);
  /** Close enough to the end to count as there: less than a note. */
  const NEAR = 40;
  /** The end is on screen, so the box follows it. A press on "older" is about the start, not the end. */
  let follows = true;
  /** Where the box was when it was last moved or looked at. */
  let placed = -1;

  const atEnd = (): boolean => !box || box.scrollHeight - box.scrollTop - box.clientHeight < NEAR;

  /** Takes where the box is for where the person wants to be. */
  function judge(): void {
    if (!box) return;
    placed = box.scrollTop;
    follows = atEnd();
  }

  /** Goes to the newest note, as after leaving one. */
  export function toEnd(): void {
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    placed = box.scrollTop;
    follows = true;
    thread.seen();
  }

  /** The first note in view and where it is, so it can be put back there. */
  function placeOf(): { id: string; top: number } | null {
    if (!box) return null;
    const edge = box.getBoundingClientRect().top;
    for (const element of box.querySelectorAll<HTMLElement>("[data-pdmux-note]")) {
      const { top, bottom } = element.getBoundingClientRect();
      if (bottom > edge) return { id: element.dataset.pdmuxNote ?? "", top };
    }
    return null;
  }

  // Before the list is drawn again: where things are. After: the end, or the same note in the same place.
  $effect.pre(() => {
    void thread.notes;
    void thread.hasOlder;
    untrack(() => {
      // A scroll event comes a frame late, and a note can be first.
      if (box?.clientHeight && placed >= 0 && box.scrollTop !== placed) judge();
      const place = follows ? null : placeOf();
      void tick().then(() => {
        if (!box) return;
        if (follows) return toEnd();
        const same = place && box.querySelector(`[data-pdmux-note="${CSS.escape(place.id)}"]`);
        if (same) box.scrollTop += same.getBoundingClientRect().top - place.top;
        judge();
        if (follows) thread.seen();
      });
    });
  });

  // The box shrinks when the draft under it grows or a keyboard opens, and what is under the notes grows; its end stays in view.
  $effect(() => {
    if (!box) return;
    const observer = new ResizeObserver(() => {
      if (follows) toEnd();
    });
    observer.observe(box);
    if (tail) observer.observe(tail);
    return () => observer.disconnect();
  });

  function scrolled(): void {
    // The event of `toEnd` comes a frame late. What grew under the notes since is not a person who scrolled away.
    if (follows && box?.scrollTop === placed) return;
    judge();
    if (follows) thread.seen();
  }

  async function older(): Promise<void> {
    follows = false;
    await thread.readOlder();
    await tick();
    // The button went with the last of them; the focus goes to the thread, not to the page.
    if (!thread.hasOlder) box?.focus({ preventScroll: true });
  }
</script>

<div class="relative flex min-h-0 flex-1 flex-col">
  <!-- The box takes the focus, so the arrow keys scroll it in every browser. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={box}
    class={["focus-visible:ring-ring/50 min-h-0 flex-1 overflow-y-auto overscroll-contain pt-3 pb-4 outline-none [overflow-anchor:none] focus-visible:ring-3 focus-visible:ring-inset", className]}
    role="region"
    aria-label={label}
    tabindex="0"
    onscroll={scrolled}
    data-testid="session-notes-thread"
    data-pdmux-notes-state={thread.status === "ready" ? (thread.notes.length > 0 ? "shown" : "empty") : thread.status}
  >
    {#if thread.status === "failed"}
      <p class="text-status-danger text-ui leading-5" role="alert">{copy.readFailed}</p>
      <Button variant="outline" size="sm" class="mt-3 tap-target" onclick={() => void thread.retry()} data-testid="session-notes-retry"><RotateCwIcon class="size-3.5" aria-hidden="true" />{copy.retry}</Button>
    {:else if thread.status === "reading"}
      <p class="text-muted-foreground text-ui leading-5" role="status">{copy.reading}</p>
    {:else if thread.notes.length === 0}
      {@render empty()}
    {:else}
      {#if thread.hasOlder}
        <div class={["mb-1 flex w-fit flex-col gap-1", olderClass]}>
          <Button variant="outline" size="sm" class="tap-target" disabled={thread.readingOlder} onclick={() => void older()} data-testid="session-notes-older">
            {thread.older === null ? copy.olderMore : counted(thread.older, copy.olderOne, copy.older)}
          </Button>
          {#if thread.olderFailed}<p class="text-status-danger text-xs" role="alert">{copy.olderFailed}</p>{/if}
        </div>
      {:else if thread.retentionDays !== null}
        <p class={["text-muted-foreground pb-1 text-xs leading-4", listClass]} data-testid="session-notes-kept">{keptWords(thread.retentionDays, copy)}{#if thread.retentionDays > 0}{" "}{copy.receiveWindow}{/if}</p>
      {/if}
      <ol class={["grid grid-cols-1 gap-2", listClass]} data-testid="session-notes-list">
        {#each days as { note, heading } (note.id)}
          {#if heading}
            <li class="text-muted-foreground after:border-line-soft flex items-center gap-2 pt-2 text-2xs leading-4 font-medium after:flex-1 after:border-t after:content-['']" data-pdmux-note-day>{heading}</li>
          {/if}
          <NoteCard {note} second={second(note)} {own} {now} {times} />
        {/each}
      </ol>
      {#if after}<div bind:this={tail} class={listClass}>{@render after()}</div>{/if}
    {/if}
  </div>
  <div class="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center" aria-live="polite">
    {#if thread.fresh > 0}
      <Button variant="outline" size="sm" class="tap-target bg-background dark:bg-background dark:hover:bg-muted pointer-events-auto rounded-full shadow-md" onclick={toEnd} data-testid="session-notes-fresh"><ArrowDownIcon class="size-3.5" aria-hidden="true" />{counted(thread.fresh, copy.freshOne, copy.fresh)}</Button>
    {/if}
  </div>
</div>
