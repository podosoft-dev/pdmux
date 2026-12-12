<script lang="ts" module>
  // A status in a row, a header or a card: one of five kinds from the shared
  // status tokens (docs/DESIGN.md "Status"). The four coloured kinds mix
  // --status-soft of their colour into the page background; `idle` is neutral.
  // Use it for states (active, pending, failed); a role or a category that is
  // not a state is an `idle` chip. Do not colour a chip with a Tailwind palette class.
  export type StatusKind = "success" | "warning" | "danger" | "info" | "idle";
</script>

<script lang="ts">
  import type { LucideIcon } from "@lucide/svelte";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils.js";

  let {
    kind = "idle",
    icon: Icon,
    class: className,
    children,
  }: { kind?: StatusKind; icon?: LucideIcon; class?: string; children: Snippet } = $props();

  // Literal class strings, so Tailwind finds them when it scans this file.
  const kinds: Record<StatusKind, { chip: string; icon: string }> = {
    success: {
      chip: "text-status-success bg-[color-mix(in_oklab,var(--status-success)_var(--status-soft),var(--background))]",
      icon: "",
    },
    warning: {
      chip: "text-status-warning bg-[color-mix(in_oklab,var(--status-warning)_var(--status-soft),var(--background))]",
      icon: "",
    },
    danger: {
      chip: "text-status-danger bg-[color-mix(in_oklab,var(--status-danger)_var(--status-soft),var(--background))]",
      icon: "",
    },
    info: {
      chip: "text-status-info bg-[color-mix(in_oklab,var(--status-info)_var(--status-soft),var(--background))]",
      icon: "",
    },
    idle: { chip: "text-foreground bg-surface-recess", icon: "text-muted-foreground" },
  };
</script>

<span
  data-slot="status-chip"
  data-kind={kind}
  class={cn(
    "inline-flex h-5 w-fit shrink-0 items-center gap-1 rounded-md px-1.5 text-2xs font-medium whitespace-nowrap",
    kinds[kind].chip,
    className,
  )}
>
  {#if Icon}<Icon aria-hidden="true" focusable="false" class={cn("size-3 shrink-0", kinds[kind].icon)} />{/if}
  {@render children()}
</span>
