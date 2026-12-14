<script lang="ts">
  /**
   * The one quiet chip a table row or a home row shows for a connected host whose hooks are
   * partial or absent (`hostHookChip` decides, and says nothing for any other host). It is
   * not a control: the row already leads to the host screen, which has the command and its
   * copy button, so there is no second tap target to size. The sentence is the chip's
   * accessible name and its tooltip text.
   */
  import StatusChip from "#lib/components/status-chip.svelte";
  import type { HookChip } from "#lib/hosts/hook-words.js";

  let { chip, testId }: { chip: HookChip; testId?: string } = $props();
</script>

<span class="inline-flex shrink-0" title={chip.sentence} data-testid={testId} data-pdmux-hook-chip>
  <StatusChip kind="warning"><span class="whitespace-nowrap">{chip.word}</span></StatusChip>
  <span class="sr-only">{chip.sentence}</span>
</span>
