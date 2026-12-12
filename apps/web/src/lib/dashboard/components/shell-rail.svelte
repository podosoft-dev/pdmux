<script lang="ts">
  /**
   * The rail: the four places the product has, and the person, at the left edge of every page.
   *
   * ⚠ IT REPLACES THE COLUMN'S MENU (2026-12 redesign, B). The column used to open with six menu
   * rows, the inbox and the account row, and a host tree under them, all at one weight; moving
   * between places and reading the fleet competed for the same 300px. The rail is 56px and only
   * navigates; the column beside it lists what the current place is about (sessions on the
   * terminal page), and the places with nothing to list (home, hosts) have no column at all.
   *
   * ⚠ DESKTOP ONLY. A phone navigates with the bottom tabs, so the layout does not render this
   * below the stack breakpoint: drawn and hidden it would double every test id and tab stop.
   *
   * The count on Home is everything that waits for a person: sessions that need an answer and
   * approvals. Home is where they are listed, so that is where the number leads.
   */
  import type { LucideIcon } from "@lucide/svelte";
  import { page } from "$app/state";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import ServerIcon from "@lucide/svelte/icons/server";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import LanguageSwitch from "#lib/components/language-switch.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { useWorkflowApprovals } from "#lib/workflows/approvals.svelte.js";
  import type { DesktopStatusView } from "#lib/desktop.js";
  import type { SessionUser } from "../../../app.d.ts";
  import { useHostRows } from "../host-rows.svelte.js";
  import { needsYouCount } from "../overview/overview-model.js";
  import { useShellState } from "../shell-state.svelte.js";
  import { DASHBOARD_PATH, TERMINALS_PATH } from "../shell-paths.js";
  import AttentionCount from "./attention-count.svelte";
  import ShellUserMenu from "./shell-user-menu.svelte";

  let {
    user,
    canManage,
    desktopStatus,
    workflows,
  }: {
    user: SessionUser;
    canManage: boolean;
    desktopStatus: DesktopStatusView;
    /** False in the desktop shell, whose local API has no workflow list, and when the server switched workflows off. */
    workflows: boolean;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav);
  const settings = useSettings();
  const approvals = useWorkflowApprovals();
  const rows = useHostRows();
  const shell = useShellState();
  const path = $derived(page.url.pathname);

  /** What needs a person, counted as the home page counts it. */
  const waiting = $derived(needsYouCount(rows(), approvals?.items ?? [], shell.feed.now));

  type Entry = { id: "dashboard" | "terminals" | "workflows" | "hosts"; label: string; icon: LucideIcon; href: string; current: boolean; count?: number };
  const entries = $derived.by((): Entry[] => [
    { id: "dashboard", label: copy.rail.home, icon: LayoutDashboardIcon, href: DASHBOARD_PATH, current: path === DASHBOARD_PATH, count: waiting },
    { id: "terminals", label: copy.terminals, icon: SquareTerminalIcon, href: TERMINALS_PATH, current: path === TERMINALS_PATH },
    ...(workflows
      ? [{ id: "workflows" as const, label: copy.workflows, icon: WorkflowIcon, href: "/workflows", current: path === "/workflows" || path.startsWith("/workflows/") }]
      : []),
    // A link, so it opens in a tab; until hosts are a page the shell turns it into the settings tab.
    { id: "hosts", label: copy.hosts, icon: ServerIcon, href: "/hosts", current: path === "/hosts" || path.startsWith("/hosts/") },
  ]);
  const countWords = (count: number): string => fmt(copy.needsYou, { count });
</script>

<nav
  class="bg-sidebar text-sidebar-foreground border-line-soft flex min-h-0 w-14 flex-col items-center border-e"
  aria-label={copy.label}
  data-pdmux-rail
  data-testid="shell-rail"
>
  <div class="flex h-10 shrink-0 items-center justify-center">
    <a
      href={DASHBOARD_PATH}
      class="focus-visible:ring-ring/50 flex size-8 items-center justify-center rounded-md outline-none focus-visible:ring-3"
      aria-label={copy.home}
      data-testid="shell-brand-home"
    >
      <!-- The favicon IS the product mark; decorative, since the link names itself. -->
      <img src="/favicon.svg" alt="" width="24" height="24" class="dark:ring-line-soft size-6 rounded-md dark:ring-1" />
    </a>
  </div>
  <ul class="flex flex-col items-center gap-1 pt-1.5" data-testid="shell-nav">
    {#each entries as entry (entry.id)}
      <li>
        <a
          href={entry.href}
          class="text-muted-foreground hover:bg-state-hover hover:text-foreground aria-[current=page]:bg-state-selected aria-[current=page]:text-foreground focus-visible:ring-ring/50 flex size-12 flex-col items-center justify-center gap-1 rounded-lg outline-none focus-visible:ring-3"
          aria-current={entry.current ? "page" : undefined}
          aria-label={entry.count ? `${entry.label} · ${countWords(entry.count)}` : undefined}
          data-testid={`shell-nav-${entry.id}`}
          data-pdmux-item="nav"
        >
          <span class="relative flex">
            <entry.icon class="size-[18px]" aria-hidden="true" />
            {#if entry.count}
              <!-- Over the icon's top-right corner: it takes no width from the 11px word. -->
              <AttentionCount
                count={entry.count}
                label={countWords(entry.count)}
                class="pointer-events-none absolute -top-1.5 left-2.5 h-4 min-w-4 border-0 px-0.5"
                data-testid="shell-nav-count"
              />
            {/if}
          </span>
          <span class="text-2xs leading-none font-medium whitespace-nowrap" data-pdmux-nav-label>{entry.label}</span>
        </a>
      </li>
    {/each}
  </ul>
  <div class="mt-auto flex flex-col items-center gap-1 pb-3" data-testid="shell-rail-foot">
    <LanguageSwitch />
    <Button
      variant="ghost"
      size="icon"
      title={copy.settings}
      aria-label={copy.settings}
      onclick={() => settings?.show()}
      data-testid="shell-rail-settings"
    >
      <SettingsIcon class="size-4" aria-hidden="true" />
    </Button>
    <div class="pt-1.5"><ShellUserMenu {user} {canManage} {desktopStatus} variant="rail" /></div>
  </div>
</nav>
