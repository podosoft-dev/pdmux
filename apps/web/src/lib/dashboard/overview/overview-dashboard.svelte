<script lang="ts">
  /**
   * The overview dashboard (`/`, 2026-12-10): the fleet in numbers, what is waiting for a
   * person, every session, the workflow runs and each host's machine. The terminal grid that
   * used to be `/` is `/terminals`, one entry below this one in the column.
   *
   * Everything here is something the shell already holds — the host rows the column draws,
   * the pending approvals, the fleet feed's clock — plus one read of the recent runs that the
   * fleet event stream refreshes (`onWorkflowsChanged`). No polling loop of its own.
   */
  import { onMount, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import HistoryIcon from "@lucide/svelte/icons/history";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import ServerIcon from "@lucide/svelte/icons/server";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { SHELL_STACK_MAX_WIDTH, type TerminalSlot } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import { useWorkflowApprovals } from "#lib/workflows/approvals.svelte.js";
  import type { WorkflowRunView } from "#lib/workflows/types.js";
  import { useHostRows } from "../host-rows.svelte";
  import { revealSession } from "../reveal-session";
  import type { SessionStatusFilter } from "../session-manager";
  import { useShellState } from "../shell-state.svelte";
  import HostsCard from "./hosts-card.svelte";
  import KpiCard from "./kpi-card.svelte";
  import NeedsYouCard from "./needs-you-card.svelte";
  import PhoneHome from "./phone-home.svelte";
  import { goto } from "$app/navigation";
  import { TERMINALS_PATH } from "../shell-paths";
  import { selectView } from "../mobile-view.svelte";
  import { sessionPhase } from "../session-phase";
  import { hostKpi, needsYou, overviewSessions, recentRuns, runKpi, terminalKpi } from "./overview-model";
  import TerminalsCard from "./terminals-card.svelte";
  import WorkflowsCard from "./workflows-card.svelte";

  /**
   * `absent`: this shell has no workflows at all (the desktop's local API) — no card, no
   * number. `off`: the server has them and an administrator switched them off — say so.
   */
  let { workflows }: { workflows: "on" | "off" | "absent" } = $props();

  const RUN_LIMIT = 100;
  const i18n = getI18n();
  const copy = $derived(i18n.t.overview);
  const shell = useShellState();
  const hostRows = useHostRows();
  const approvals = useWorkflowApprovals();
  const stacked = new MediaQuery(`max-width: ${SHELL_STACK_MAX_WIDTH - 1}px`);

  let status = $state<SessionStatusFilter>("");
  let runs = $state<WorkflowRunView[]>([]);
  let runState = $state<"loading" | "ok" | "failed">("loading");

  const rows = $derived(hostRows());
  const now = $derived(shell.feed.now);
  const allSessions = $derived(overviewSessions(rows, "", now));
  const shown = $derived(status ? allSessions.filter((session) => session.activity?.tone === status) : allSessions);
  const hosts = $derived(hostKpi(rows));
  const terminals = $derived(terminalKpi(allSessions));
  const pending = $derived(approvals?.items ?? []);
  const items = $derived(needsYou(rows, pending, allSessions));
  const runSummary = $derived(runKpi(runs, now, RUN_LIMIT));
  const atLeast = (n: number, truncated: boolean): string => (truncated ? fmt(copy.kpi.atLeast, { n }) : String(n));

  let reading = false;
  async function readRuns(): Promise<void> {
    if (reading) return;
    reading = true;
    try {
      runs = await workflowsApi.recent(RUN_LIMIT);
      runState = "ok";
    } catch {
      // Keep the last list on a failed refresh; only a first read that fails says so.
      if (untrack(() => runState) === "loading") runState = "failed";
    } finally {
      reading = false;
    }
  }

  onMount(() => {
    if (workflows !== "on") return;
    void readRuns();
    return shell.feed.onWorkflowsChanged(() => void readRuns());
  });

  function open(slot: TerminalSlot): void {
    void revealSession(shell, slot, stacked.current);
  }
</script>

{#if stacked.current}
  <PhoneHome
    {items}
    sessions={allSessions.filter((session) => sessionPhase(session.activity) !== "needs")}
    hosts={{ online: hosts.online, total: hosts.total }}
    {now}
    onOpenSession={open}
    onOpenTerminals={() => void goto(TERMINALS_PATH)}
    onOpenHosts={async () => { await goto(TERMINALS_PATH); selectView(shell, "hosts"); }}
  />
{:else}
<div class="flex min-h-0 flex-col gap-4 overflow-y-auto p-4 sm:p-6" data-testid="overview-dashboard" data-pdmux-region="page">
  <h1 class="flex min-w-0 items-center gap-2 text-2xl font-semibold" data-testid="overview-title">
    <LayoutDashboardIcon class="text-muted-foreground size-6 shrink-0" aria-hidden="true" />{copy.title}
  </h1>

  <section aria-label={copy.kpi.label} class="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="overview-kpis">
    <KpiCard
      id="hosts"
      icon={ServerIcon}
      label={copy.kpi.hosts}
      value={`${hosts.online}/${hosts.total}`}
      parts={[{ text: fmt(copy.kpi.hostsOnline, { n: hosts.online }) }, ...(hosts.offline ? [{ text: fmt(copy.kpi.hostsOffline, { n: hosts.offline }), tone: "bad" as const }] : [])]}
    />
    <KpiCard
      id="terminals"
      icon={SquareTerminalIcon}
      label={copy.kpi.terminals}
      value={String(terminals.total)}
      parts={[
        { text: fmt(copy.kpi.working, { n: terminals.working }) },
        { text: fmt(copy.kpi.attention, { n: terminals.attention }), ...(terminals.attention ? { tone: "attention" as const } : {}) },
        { text: fmt(copy.kpi.free, { n: terminals.free }) },
      ]}
    />
    {#if workflows !== "absent"}
      <KpiCard
        id="workflows"
        icon={WorkflowIcon}
        label={copy.kpi.workflows}
        href="/workflows"
        value={workflows === "on" ? String(runSummary.active) : "—"}
        parts={workflows === "on"
          ? [{ text: fmt(copy.kpi.running, { n: runSummary.active }) }, { text: fmt(copy.kpi.approvals, { n: pending.length }), ...(pending.length ? { tone: "attention" as const } : {}) }]
          : []}
        note={workflows === "off" ? copy.kpi.off : ""}
      />
      <KpiCard
        id="runs"
        icon={HistoryIcon}
        label={copy.kpi.runs}
        value={workflows === "on" ? atLeast(runSummary.day.total, runSummary.truncated) : "—"}
        parts={workflows === "on"
          ? [
              { text: fmt(copy.kpi.succeeded, { n: runSummary.day.succeeded }), tone: "good" as const },
              { text: fmt(copy.kpi.failed, { n: runSummary.day.failed }), ...(runSummary.day.failed ? { tone: "bad" as const } : {}) },
            ]
          : []}
        note={workflows === "off" ? copy.kpi.off : ""}
      />
    {/if}
  </section>

  <!--
    Two columns from 1280px: the two short lists side by side, then the two wide ones across
    both. The session table has five columns and the host tiles their own grid; at half of a
    1280px main area the table clipped its last column.
  -->
  <div class="grid min-w-0 items-start gap-4 xl:grid-cols-2" data-testid="overview-grid">
    <div class="min-w-0 {workflows === 'on' ? '' : 'xl:col-span-2'}"><NeedsYouCard {items} onOpenSession={open} /></div>
    {#if workflows === "on"}<div class="min-w-0"><WorkflowsCard runs={recentRuns(runs, 6)} state={runState} {now} /></div>{/if}
    <div class="min-w-0 xl:col-span-2"><TerminalsCard sessions={shown} bind:status onOpen={open} /></div>
    <div class="min-w-0 xl:col-span-2"><HostsCard {rows} {now} windowSec={shell.feed.windowSec} /></div>
  </div>
</div>
{/if}
