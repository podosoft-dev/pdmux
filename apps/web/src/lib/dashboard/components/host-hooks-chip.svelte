<script lang="ts">
  /**
   * The one quiet chip a table row or a home row shows for a connected host where a person has
   * something to do about its hooks (`hostHookChip` decides, and says nothing for any other host).
   * It is a link to the hooks card on the host screen, which has the sentence and the command:
   * that is where "not installed" leads, so the way to the answer is one tap. It is placed beside
   * a row's own link, never inside it (a link inside a link is not allowed). The sentence is its
   * accessible name and its tooltip text.
   *
   * ⚠ `relative`: on touch a row's link is stretched over its whole row (`after:absolute`), and a
   * chip that is not positioned is drawn under it, so a finger on the chip opened the host instead
   * of its hooks card. Positioned and later in the row, the chip is on top.
   */
  import StatusChip from "#lib/components/status-chip.svelte";
  import type { HookChip } from "#lib/hosts/hook-words.js";

  let { chip, testId }: { chip: HookChip; testId?: string } = $props();
</script>

<a
  href={chip.href}
  class="focus-visible:ring-ring/50 relative inline-flex shrink-0 rounded-md outline-none focus-visible:ring-2 pointer-coarse:min-h-11 pointer-coarse:items-center"
  title={chip.sentence}
  aria-label={`${chip.word}. ${chip.sentence}`}
  onclick={(event) => event.stopPropagation()}
  data-testid={testId}
  data-pdmux-hook-chip
>
  <StatusChip kind="warning"><span class="whitespace-nowrap">{chip.word}</span></StatusChip>
</a>
