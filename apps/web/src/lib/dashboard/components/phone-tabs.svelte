<script lang="ts">
  /**
   * The phone's bottom bar (2026-12 redesign, B): the product's places, the same ones the rail
   * holds at desktop widths — Home, Terminals, Workflows, Hosts. Git and Files are not places;
   * they are views of the terminal's host and live in the terminal header's toggles.
   *
   * Drawn by the app (it is a control, `ui-changes.md`); it keeps the package's `pdmux-tabs`
   * region so the shell grid places it in its last row, and the Back button keeps working
   * through the shell's view history.
   */
  import type { LucideIcon } from "@lucide/svelte";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import ServerIcon from "@lucide/svelte/icons/server";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import AttentionCount from "./attention-count.svelte";

  export type PhoneTab = "home" | "terminal" | "workflows" | "hosts";

  let {
    active,
    workflows,
    waiting,
    onSelect,
  }: {
    active: PhoneTab | null;
    /** False only where workflows are absent (the desktop's local API): three tabs then. Switched off, the tab stays. */
    workflows: boolean;
    /** What needs a person (`needsYouCount`), on the Home tab. */
    waiting: number;
    onSelect: (tab: PhoneTab) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav);
  const tabs = $derived.by((): { id: PhoneTab; label: string; icon: LucideIcon }[] => [
    { id: "home", label: copy.rail.home, icon: LayoutDashboardIcon },
    { id: "terminal", label: copy.terminals, icon: SquareTerminalIcon },
    ...(workflows ? [{ id: "workflows" as const, label: copy.workflows, icon: WorkflowIcon }] : []),
    { id: "hosts", label: copy.hosts, icon: ServerIcon },
  ]);
</script>

<nav class="pdmux pdmux-tabs" data-pdmux-region="tabs" data-testid="shell-tabs" aria-label={i18n.t.dash.tabs.label}>
  {#each tabs as tab (tab.id)}
    <button
      class="pdmux-tab"
      type="button"
      data-pdmux-tab={tab.id}
      data-testid={`shell-tab-${tab.id}`}
      aria-current={active === tab.id ? "page" : undefined}
      onclick={() => onSelect(tab.id)}
    >
      <span class="relative inline-flex">
        <tab.icon class="pdmux-tab-icon size-5" aria-hidden="true" />
        {#if tab.id === "home" && waiting > 0}
          <AttentionCount
            count={waiting}
            label={fmt(copy.needsYou, { count: waiting })}
            class="pdmux-tab-count pointer-events-none absolute -top-1.5 left-3 h-4 min-w-4 border-0 px-0.5"
            data-testid="shell-tab-count"
          />
        {/if}
      </span>
      <span class="pdmux-tab-label">{tab.label}</span>
    </button>
  {/each}
</nav>
