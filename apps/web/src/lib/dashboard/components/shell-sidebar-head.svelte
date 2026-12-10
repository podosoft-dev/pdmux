<script lang="ts">
  /**
   * The top of the host column: the product, its primary menu, and the label of the host list.
   *
   * ⚠ THE WAYS IN ARE VISIBLE. Workflows, sessions and settings used to be reachable only from
   * the avatar menu, and a reviewer could not find the workflow list at all (2026-12-10). The
   * avatar menu keeps its entries; this is a second, visible way to the same places, in the
   * shape shadcn's Sidebar, Coolify and Notion use: an icon and a word per entry.
   *
   * Drawn by the app, not by `@pdmux/ui`: these are controls (shadcn `Button`), and the
   * package cannot import shadcn ([TC-PDUI-030]). `HostSidebar` hands this snippet its slot.
   *
   * ⚠ NOT shadcn's `Sidebar.Menu*`. Those read a `Sidebar.Provider` context this shell does
   * not have (see `shell-user-menu.svelte`), so the entries are ghost buttons with the same
   * geometry: 32px rows, a 16px icon, the accent surface for the current page.
   */
  import type { LucideIcon } from "@lucide/svelte";
  import { page } from "$app/state";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import ServerIcon from "@lucide/svelte/icons/server";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { useWorkflowApprovals } from "#lib/workflows/approvals.svelte.js";
  import ApprovalInbox from "#lib/workflows/components/approval-inbox.svelte";
  import { useShellState } from "../shell-state.svelte.js";
  import { DASHBOARD_PATH, TERMINALS_PATH } from "../shell-paths.js";

  let {
    workflows,
    hostCount,
    onAddHost,
  }: {
    /**
     * Whether this shell has a workflow list at all: false in the desktop shell, whose local API
     * does not load the module — the avatar menu's rule (`shell-navigation-menu.svelte`).
     * A server with workflows switched off still has the list (they can be built and edited
     * there), so the entry stays and only the approval count goes.
     */
    workflows: boolean;
    hostCount: number;
    /** Absent = no `+` beside the host label (a viewer who cannot change the fleet). */
    onAddHost?: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav);
  const settings = useSettings();
  const shell = useShellState();
  const approvals = useWorkflowApprovals();
  const waiting = $derived(approvals?.items.length ?? 0);
  const path = $derived(page.url.pathname);

  type Entry = {
    id: "dashboard" | "terminals" | "workflows" | "sessions" | "hosts" | "settings";
    label: string;
    icon: LucideIcon;
    href?: string;
    current?: boolean;
    count?: number;
    onSelect?: () => void;
  };

  const entries = $derived.by((): Entry[] => [
    { id: "dashboard", label: copy.dashboard, icon: LayoutDashboardIcon, href: DASHBOARD_PATH, current: path === DASHBOARD_PATH },
    { id: "terminals", label: copy.terminals, icon: SquareTerminalIcon, href: TERMINALS_PATH, current: path === TERMINALS_PATH },
    ...(workflows
      ? [{ id: "workflows" as const, label: copy.workflows, icon: WorkflowIcon, href: "/workflows", current: path === "/workflows" || path.startsWith("/workflows/"), count: waiting }]
      : []),
    { id: "sessions", label: copy.sessions, icon: TerminalIcon, onSelect: () => (shell.sessionsOpen = true) },
    // A link, so it can be opened in a new tab; the shell turns it into the settings dialog's
    // hosts tab (`settingsLocation`) instead of navigating away from the terminals.
    { id: "hosts", label: copy.hosts, icon: ServerIcon, href: "/hosts" },
    { id: "settings", label: copy.settings, icon: SettingsIcon, onSelect: () => settings?.show() },
  ]);

  const entryClass =
    "h-8 w-full justify-start gap-2 px-2 font-normal text-foreground/90 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium aria-[current=page]:text-sidebar-accent-foreground pointer-coarse:h-10";
</script>

<div class="flex flex-col gap-2 pb-1" data-testid="shell-sidebar-head">
  <div class="flex h-9 items-center gap-2" data-testid="shell-brand">
    <a
      href="/"
      class="focus-visible:ring-ring/50 flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-sm font-semibold outline-none focus-visible:ring-3"
      aria-label={copy.home}
      data-testid="shell-brand-home"
    >
      <!-- The favicon IS the product mark; a decorative copy, since the link names itself. -->
      <img src="/favicon.svg" alt="" width="24" height="24" class="dark:ring-sidebar-border size-6 shrink-0 rounded-md dark:ring-1" />
      <!-- A proper noun, like the version line in the avatar menu: nothing to translate. -->
      <span class="truncate">PDMux</span>
    </a>
    <div class="ms-auto flex items-center"><ApprovalInbox align="start" /></div>
  </div>

  <nav aria-label={copy.label} data-testid="shell-nav">
    <ul class="flex flex-col gap-0.5">
      {#each entries as entry (entry.id)}
        <li>
          {#if entry.href}
            <Button
              href={entry.href}
              variant="ghost"
              class={entryClass}
              aria-current={entry.current ? "page" : undefined}
              data-testid={`shell-nav-${entry.id}`}
            >
              {@render body(entry)}
            </Button>
          {:else}
            <Button variant="ghost" class={entryClass} onclick={entry.onSelect} data-testid={`shell-nav-${entry.id}`}>
              {@render body(entry)}
            </Button>
          {/if}
        </li>
      {/each}
    </ul>
  </nav>

  <div class="flex h-7 items-center gap-1.5 ps-2" data-testid="shell-hosts-label">
    <h2 class="text-muted-foreground text-xs font-medium">{copy.hosts}</h2>
    <span class="text-muted-foreground text-xs tabular-nums" aria-hidden="true" data-testid="shell-hosts-count">{hostCount}</span>
    <span class="sr-only">{fmt(copy.hostCount, { count: hostCount })}</span>
    {#if onAddHost}
      <Button
        variant="ghost"
        size="icon-sm"
        class="text-muted-foreground ms-auto pointer-coarse:size-10"
        aria-label={copy.addHost}
        title={copy.addHost}
        onclick={onAddHost}
        data-testid="shell-hosts-add"
      >
        <PlusIcon class="size-4" aria-hidden="true" />
      </Button>
    {/if}
  </div>
</div>

{#snippet body(entry: Entry)}
  <entry.icon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
  <span class="min-w-0 truncate">{entry.label}</span>
  {#if entry.count}
    <!-- The same number the inbox badge shows, from the same list. The words are for a screen
         reader; the figure is for a glance. -->
    <span
      class="bg-primary text-primary-foreground ms-auto grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-[0.6875rem] leading-none font-medium tabular-nums"
      aria-hidden="true"
      data-testid="shell-nav-count"
    >{entry.count > 99 ? "99+" : entry.count}</span>
    <span class="sr-only">{fmt(i18n.t.workflows.approval.inboxCount, { count: entry.count })}</span>
  {/if}
{/snippet}
