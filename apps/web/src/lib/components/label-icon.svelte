<script lang="ts">
  import type { LucideIcon } from "@lucide/svelte";
  import { cn } from "#lib/utils.js";

  // A decorative Lucide icon placed before the translated text that names it. The
  // text stays the accessible name, so the icon is hidden from assistive technology.
  // - page: before a page title, 24 px and muted
  // - section: before a card or section title, 16 px and muted
  // - inline: inside a tab, button, badge, or alert, sized and coloured by it
  let {
    icon: Icon,
    size = "inline",
    class: className,
  }: { icon: LucideIcon; size?: "page" | "section" | "inline"; class?: string } = $props();

  const sizes = { page: "text-muted-foreground size-6", section: "text-muted-foreground size-4", inline: "" };
</script>

<Icon aria-hidden="true" focusable="false" data-label-icon={size} class={cn("shrink-0", sizes[size], className)} />
