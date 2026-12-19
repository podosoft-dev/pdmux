<script lang="ts">
  /**
   * Who is at one end of a note: the whole name (it wraps, it is never cut), the host, and what the
   * end is when it is not a running session.
   */
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { endIcon } from "../note-icons";
  import { endWords } from "../thread-model";
  import type { NoteEnd } from "../types";

  let {
    end,
    chipIcon = false,
    band = false,
  }: {
    end: NoteEnd;
    /** The kind's icon goes in the chip, where nothing before the name draws it. */
    chipIcon?: boolean;
    /** On a tinted band the chip needs a tint of its own. */
    band?: boolean;
  } = $props();

  const i18n = getI18n();
  const words = $derived(endWords(end, i18n.t.notes));
</script>

<span class="min-w-0 flex-1 wrap-anywhere" data-pdmux-note-end={end.kind === "session" && end.hidden ? "hidden" : end.kind}>
  <bdi class="font-medium" data-pdmux-note-name>{words.name}</bdi>
  {#if words.host}<bdi class="text-muted-foreground text-xs" data-pdmux-note-host>{words.host}</bdi>{/if}
  {#if words.chip}<StatusChip icon={chipIcon && end.kind !== "session" ? endIcon(end) : undefined} class={["relative -top-px h-4 rounded-sm px-1 align-middle", band ? "bg-state-selected" : ""].join(" ")}><span data-pdmux-note-chip>{words.chip}</span></StatusChip>{/if}
</span>
