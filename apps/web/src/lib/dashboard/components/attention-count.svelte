<script lang="ts">
  /**
   * A count that asks the person to act: approvals waiting, sessions that need an answer.
   * One look everywhere (TC-PDWEB-068): the attention hue, a 20px circle for one digit (16px
   * where it sits on an icon, the main menu's), a pill for two, `99+` past that. A neutral count (how many hosts) is not this.
   *
   * `label` is the count in words for a screen reader, and the figure is then hidden from
   * it. Without one the figure is the text, for a control whose own name already says it.
   */
  import type { HTMLAttributes } from "svelte/elements";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { figure } from "#lib/chat/model.js";
  import { cn } from "#lib/utils.js";
  import { ATTENTION_FILL } from "../attention";

  let { count, label, class: className, ...rest }: { count: number; label?: string; class?: string } & HTMLAttributes<HTMLSpanElement> = $props();
  const drawn = $derived(figure(count));
</script>

<!-- px-1, not the Badge's px-2: one 11px digit plus padding stays inside min-w-5, so it is a
     circle, not an egg. -->
<Badge class={cn("h-5 min-w-5 gap-0 px-1 text-2xs leading-none font-semibold tabular-nums", ATTENTION_FILL, className)} data-attention-count={count} {...rest}>
  {#if label}<span aria-hidden="true">{drawn}</span><span class="sr-only">{label}</span>{:else}{drawn}{/if}
</Badge>
