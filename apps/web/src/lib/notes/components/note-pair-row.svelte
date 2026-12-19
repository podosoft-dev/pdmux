<script lang="ts">
  /** One pair in the list: the last note's sender and receiver, when, and the start of what it says. */
  import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
  import { agoWords } from "#lib/dashboard/disconnected.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { endIcon } from "../note-icons";
  import { notePreview, type NotePair } from "../thread-model";
  import NoteParty from "./note-party.svelte";

  let {
    pair,
    words,
    current,
    now,
    onclick,
  }: {
    pair: NotePair;
    /** What the list was searched for, or "". */
    words: string;
    current: boolean;
    now: number;
    onclick: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.notes);
  const ago = $derived({ ago: i18n.t.overview.home.approvalAge, justNow: i18n.t.overview.terminals.justNow, days: i18n.t.shellNav.list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes });
  const FromIcon = $derived(endIcon(pair.last.from));
  const preview = $derived(notePreview(pair.last.text, words));
</script>

<button
  type="button"
  class={["focus-visible:ring-ring/50 grid min-h-11 w-full grid-cols-1 gap-0.5 rounded-md p-2 text-start outline-none focus-visible:ring-2", current ? "bg-state-selected [--muted-foreground:var(--muted-on-band)]" : "hover:bg-state-hover"]}
  aria-current={current ? "true" : undefined}
  {onclick}
  data-testid="notes-pair"
  data-pdmux-pair={pair.key}
>
  <span class="text-ui flex items-start gap-2 leading-5">
    <FromIcon class="text-muted-foreground mt-[3px] size-3.5 shrink-0" aria-hidden="true" />
    <NoteParty end={pair.last.from} band={current} />
    <time class="text-muted-foreground shrink-0 text-xs leading-5 tabular-nums" datetime={pair.last.createdAt}>{agoWords(pair.last.createdAt, now, ago)}</time>
  </span>
  <span class="text-ui flex items-start gap-2 leading-5">
    <ArrowRightIcon class="text-muted-foreground mt-[3px] size-3.5 shrink-0" aria-hidden="true" />
    <span class="sr-only">{copy.toWhom}</span>
    <NoteParty end={pair.last.to} band={current} />
  </span>
  <span class="text-muted-foreground flex gap-2 ps-5.5 text-xs leading-4">
    <span class="min-w-0 flex-1 truncate" data-pdmux-pair-preview>{preview.before}{#if preview.found}<mark class="bg-state-selected text-foreground rounded-xs">{preview.found}</mark>{/if}{preview.after}</span>
    {#if pair.unread > 0}<span class="text-foreground shrink-0 font-medium tabular-nums" data-pdmux-pair-unread={pair.unread}>{fmt(copy.unreadCount, { n: pair.unread })}</span>{/if}
  </span>
  {#if words && !pair.foundInLast}
    <!-- The search looks through every note; the row shows the last one. -->
    <span class="text-muted-foreground ps-5.5 text-xs leading-4" data-pdmux-pair-older>{copy.foundOlder}</span>
  {/if}
</button>
