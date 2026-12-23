<script lang="ts">
  /**
   * One note. Every line starts where its first does, and the second voice (what this session sent,
   * or what the pair's second end sent) is a tint, not a side: a side costs a long note its width on
   * a phone.
   */
  import ArrowDownLeftIcon from "@lucide/svelte/icons/arrow-down-left";
  import ArrowUpRightIcon from "@lucide/svelte/icons/arrow-up-right";
  import CheckIcon from "@lucide/svelte/icons/check";
  import CheckCheckIcon from "@lucide/svelte/icons/check-check";
  import CircleSlashIcon from "@lucide/svelte/icons/circle-slash";
  import ClockIcon from "@lucide/svelte/icons/clock";
  import UserCheckIcon from "@lucide/svelte/icons/user-check";
  import type { Snippet } from "svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { endIcon } from "../note-icons";
  import type { NoteTimes } from "../note-times";
  import { noteFate, type NoteFate } from "../thread-model";
  import type { Note } from "../types";
  import NoteParty from "./note-party.svelte";

  let {
    note,
    second,
    own,
    now,
    times,
    parties,
  }: {
    note: Note;
    /** The second voice. */
    second: boolean;
    /** The thread is one session's: its notes say which way they went and who the other is. */
    own: boolean;
    now: number;
    times: NoteTimes;
    /** The chronological list names both ends instead of one voice. */
    parties?: Snippet;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.notes);
  const other = $derived(own && second ? note.to : note.from);
  const KindIcon = $derived(endIcon(other));
  const fate = $derived(noteFate(note, now));

  function readAt(at: string): string {
    return times.day(at) === times.day(note.createdAt) ? times.clock(at) : `${times.date(at)} ${times.clock(at)}`;
  }
  function fateWords(what: NoteFate): string {
    if (what.kind === "read") return fmt(copy.readAt, { time: readAt(what.at) });
    if (what.kind === "marked") return fmt(copy.markedAt, { time: readAt(what.at) });
    return { waiting: copy.notReadYet, ended: copy.endedUnread, expired: copy.expiredUnread, pushed: copy.pushedUnread, unread: copy.unread }[what.kind];
  }
  const FateIcon = $derived(
    fate.kind === "read" ? (note.readBy === "session" ? CheckCheckIcon : CheckIcon) : fate.kind === "marked" ? UserCheckIcon : fate.kind === "waiting" ? ClockIcon : CircleSlashIcon,
  );
</script>

<li
  class={[
    "grid grid-cols-1 gap-1 rounded-md border px-3 py-2",
    second ? "bg-surface-recess border-transparent [--muted-foreground:var(--muted-on-band)]" : "",
    note.kind === "overlap" ? "border-dashed" : "",
  ]}
  data-testid="session-note"
  data-pdmux-note={note.id}
  data-pdmux-note-kind={note.kind}
  data-pdmux-note-way={own ? (second ? "sent" : "received") : undefined}
  data-pdmux-note-fate={fate.kind}
>
  {#if parties}
    {@render parties()}
  {:else}
    <div class="flex items-start gap-2 text-xs leading-4">
      <span class="text-muted-foreground inline-flex min-h-4 shrink-0 items-center gap-1">
        {#if own}
          {#if second}<ArrowUpRightIcon class="size-3.5" aria-hidden="true" />{copy.sent}{:else}<ArrowDownLeftIcon class="size-3.5" aria-hidden="true" />{copy.received}{/if}
        {:else}
          <KindIcon class="size-3.5" aria-hidden="true" />
        {/if}
      </span>
      <NoteParty end={other} chipIcon={own} band={second} />
      <time class="text-muted-foreground shrink-0 tabular-nums" datetime={note.createdAt} title={times.full(note.createdAt)}>{times.clock(note.createdAt)}</time>
    </div>
  {/if}
  <!-- Plain text, as written: never markup, never a link. -->
  <p class="text-ui leading-5 wrap-anywhere whitespace-pre-wrap" data-pdmux-note-text>{note.text}</p>
  <p class={["flex items-center gap-1 text-xs leading-4 tabular-nums", fate.kind === "waiting" ? "font-medium" : "text-muted-foreground"]} data-pdmux-note-read>
    <FateIcon class="size-3 shrink-0" aria-hidden="true" /><span class="min-w-0">{fateWords(fate)}</span>
    {#if parties}
      <time class="text-muted-foreground ms-auto shrink-0 ps-2" datetime={note.createdAt} title={times.full(note.createdAt)}>{times.clock(note.createdAt)}</time>
    {/if}
  </p>
</li>
