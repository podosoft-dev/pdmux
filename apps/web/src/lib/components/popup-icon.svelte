<script lang="ts">
  import type { LucideIcon } from "@lucide/svelte";
  import { cn } from "#lib/utils.js";

  let { icon: Icon, class: className }: { icon: LucideIcon; class?: string } = $props();
</script>

<Icon aria-hidden="true" focusable="false" data-popup-icon="" class={cn("size-4 shrink-0", className)} />
