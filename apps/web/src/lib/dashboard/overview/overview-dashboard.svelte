<script lang="ts">
  /**
   * Home (`/`, 2026-12 redesign, phase 5). Read top to bottom it answers three questions in the
   * order they cost to leave: what is waiting for me (`needsYou`: approvals with their answers
   * inline, programs waiting for input), what is running (`sessionGroups`: working, done, idle),
   * and are my hosts and runs healthy (`hostIssues` and the recent runs). The four number cards
   * it used to open with are one quiet line under the title: no number is louder than the first
   * thing waiting.
   *
   * A phone gets the same lists as rows (`phone-home.svelte`); the lists are the same components.
   * Everything here is something the shell already holds — the host rows, the pending approvals,
   * the feed's clock — plus one read of the recent runs that the event stream refreshes.
   */
  import { onMount, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import { SHELL_STACKED_QUERY, type TerminalSlot } from "@pdmux/core";
  import PageHeader from "#lib/components/page-header.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import { claimsApi } from "#lib/claims/api.js";
  import HomeClaims from "#lib/claims/components/home-claims.svelte";
  import HomeSeen from "#lib/claims/components/home-seen.svelte";
  import InfoHint from "../components/info-hint.svelte";
  import { NO_SEEN, type ClaimListItem, type SeenOverlapsView } from "#lib/claims/types.js";
  import { useWorkflowApprovals } from "#lib/workflows/approvals.svelte.js";
  import type { WorkflowRunView } from "#lib/workflows/types.js";
  import type { SessionUser } from "../../../app.d.ts";
  import type { DesktopStatusView } from "#lib/desktop.js";
  import AttentionCount from "../components/attention-count.svelte";
  import { useHostRows } from "../host-rows.svelte";
  import { revealSession } from "../reveal-session";
  import { useShellState } from "../shell-state.svelte";
  import { goto } from "$app/navigation";
  import { TERMINALS_PATH } from "../shell-paths";
  import HomeHosts from "./home-hosts.svelte";
  import HomeNeeds from "./home-needs.svelte";
  import HomeSessions from "./home-sessions.svelte";
  import HomeState from "./home-state.svelte";
  import PhoneHome from "./phone-home.svelte";
  import { hostIssues, hostKpi, needsYou, overviewSessions, recentRuns, runKpi, sessionGroups } from "./overview-model";
  import WorkflowsCard from "./workflows-card.svelte";

  /**
   * `absent`: this shell has no workflows at all (the desktop's local API) — no runs, no inbox.
   * `off`: the server has them and they are switched off — the same, said by their absence.
   */
  let {
    workflows,
    user,
    canManage,
    desktopStatus,
  }: { workflows: "on" | "off" | "absent"; user: SessionUser; canManage: boolean; desktopStatus?: DesktopStatusView } = $props();

  const RUN_LIMIT = 100;
  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.home);
  const shell = useShellState();
  const hostRows = useHostRows();
  const approvals = useWorkflowApprovals();
  const stacked = new MediaQuery(SHELL_STACKED_QUERY);

  let runs = $state<WorkflowRunView[]>([]);
  /**
   * Runs that only checked are left out of every number and of the card, and the card says how many (a schedule that finds
   * nothing makes hundreds a day). Asking for them changes the card only: the numbers above it stay what they were.
   */
  let quietHidden = $state(0);
  let showQuiet = $state(false);
  let allRuns = $state<WorkflowRunView[]>([]);
  /** The organization's work claims; the section is drawn only when there is one. */
  let claims = $state<ClaimListItem[]>([]);
  /** What pdmux found in the hosts' Git reports, apart from the claims (docs/CLAIMS.md §9). */
  let seen = $state<SeenOverlapsView>(NO_SEEN);
  let runState = $state<"loading" | "ok" | "failed">("loading");

  const rows = $derived(hostRows());
  const now = $derived(shell.feed.now);
  const allSessions = $derived(overviewSessions(rows, "", now));
  const pending = $derived(workflows === "on" ? (approvals?.items ?? []) : []);
  const items = $derived(needsYou(pending, allSessions));
  const groups = $derived(sessionGroups(allSessions));
  const issues = $derived(hostIssues(rows));
  const hosts = $derived(hostKpi(rows));
  const runSummary = $derived(runKpi(runs, now, RUN_LIMIT));

  /**
   * What the page may say about the waiting list. "Nothing is waiting" is a claim: it needs the
   * hosts read and, with workflows on, the approvals read too. A failed read keeps what is on
   * screen and says it may be incomplete; a first read still going is placeholder bars.
   */
  const hostsRead = $derived(shell.feed.error === null);
  const approvalsState = $derived(workflows === "on" ? (approvals?.state ?? "ok") : "ok");
  const needsState = $derived.by((): "loading" | "failed" | "ok" => {
    if (approvalsState === "loading" && items.length === 0) return "loading";
    if (!hostsRead || approvalsState === "failed") return "failed";
    return "ok";
  });

  let reading = false;
  async function readRuns(): Promise<void> {
    if (reading) return;
    reading = true;
    try {
      const page = await workflowsApi.recent(RUN_LIMIT);
      runs = page.runs;
      quietHidden = page.quietHidden;
      if (untrack(() => showQuiet)) allRuns = (await workflowsApi.recent(RUN_LIMIT, true)).runs;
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

  /** One minute: well inside the five minutes a report stays fresh, and one light read for the page. */
  const SEEN_READ_MS = 60_000;
  let readingClaims = false;
  let claimsAgain = false;
  /** Reads the claims; a change that arrives during a read reads once more after it. */
  async function readClaims(): Promise<void> {
    if (readingClaims) {
      claimsAgain = true;
      return;
    }
    readingClaims = true;
    try {
      const answer = await claimsApi.read();
      claims = answer.claims;
      seen = answer.seen;
    } catch {
      // A failed read keeps what is on screen; with nothing on screen the quiet section stays away.
    } finally {
      readingClaims = false;
      if (claimsAgain) {
        claimsAgain = false;
        void readClaims();
      }
    }
  }

  onMount(() => {
    void readClaims();
    // A host's Git report sends no `claims.changed`, so the seen overlaps are read again while the page is shown.
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void readClaims();
    }, SEEN_READ_MS);
    const stop = shell.feed.onClaimsChanged(() => void readClaims());
    return () => {
      clearInterval(timer);
      stop();
    };
  });

  function open(slot: TerminalSlot): void {
    void revealSession(shell, slot, stacked.current);
  }
  const answered = (stepId: string): void => approvals?.answered(stepId);
  const retry = (): void => {
    void shell.feed.refresh();
    void approvals?.load();
  };
  const summary = $derived(
    fmt(copy.summary, { hosts: hosts.total, sessions: allSessions.length, running: workflows === "on" ? runSummary.active : 0 }),
  );
</script>

{#snippet needsBody(variant: "cards" | "rows")}
  <HomeState state={needsState} empty={items.length === 0} emptyText={copy.needsEmpty} failedText={copy.needsUnknown} onRetry={retry} rows={variant === "rows" ? 2 : 1}>
    <HomeNeeds {items} {variant} {now} onOpenSession={open} onAnswered={answered} />
  </HomeState>
{/snippet}

{#if stacked.current}
  <PhoneHome
    {items}
    {groups}
    {rows}
    {issues}
    {now}
    {user}
    {canManage}
    {desktopStatus}
    workflows={workflows === "on"}
    hostsRead={hostsRead}
    {claims}
    {seen}
    onClaimsReleased={() => void readClaims()}
    {needsBody}
    onOpenSession={open}
    onOpenTerminals={() => void goto(TERMINALS_PATH)}
  />
{:else}
  <div class="flex min-h-0 flex-col gap-6 overflow-y-auto p-4 sm:p-6" data-testid="overview-dashboard" data-pdmux-region="page">
    <PageHeader title={i18n.t.shellNav.rail.home} description={summary} />

    <section class="grid gap-3" aria-labelledby="home-needs-title" data-testid="overview-needs" data-pdmux-home-group="needs">
      <h2 id="home-needs-title" class="flex items-center gap-2 text-sm font-medium">
        {copy.needsTitle}
        {#if items.length}<AttentionCount count={items.length} aria-label={fmt(i18n.t.overview.needs.count, { n: items.length })} data-testid="overview-needs-count" />{/if}
      </h2>
      {@render needsBody("cards")}
    </section>

    <div class="grid min-w-0 items-start gap-4 lg:grid-cols-2" data-testid="overview-grid">
      <Card.Root class="gap-0 py-0" data-testid="overview-terminals">
        <Card.Header class="border-line-soft items-center border-b px-4 py-3 [.border-b]:pb-3">
          <Card.Title class="text-sm font-medium">{copy.sessions}</Card.Title>
          <Card.Action>
            <Button href={TERMINALS_PATH} variant="ghost" size="sm" class="text-muted-foreground h-7 gap-1 pointer-coarse:h-11">{copy.openTerminals}<ChevronRightIcon class="size-3.5" aria-hidden="true" /></Button>
          </Card.Action>
        </Card.Header>
        <Card.Content class="px-2 py-2">
          <HomeState state={hostsRead ? "ok" : "failed"} empty={allSessions.length === 0} emptyText={copy.sessionsEmpty} emptyIcon={SquareTerminalIcon} failedText={copy.needsUnknown} onRetry={retry}>
            <HomeSessions {groups} variant="card" onOpenSession={open} onOpenTerminals={() => void goto(TERMINALS_PATH)} />
          </HomeState>
        </Card.Content>
      </Card.Root>

      <div class="grid min-w-0 gap-4">
        <Card.Root class="gap-0 py-0" data-testid="overview-hosts">
          <Card.Header class="border-line-soft items-center border-b px-4 py-3 [.border-b]:pb-3">
            <Card.Title class="flex items-baseline gap-2 text-sm font-medium">
              {copy.hosts}
              <span class="text-muted-foreground text-xs font-normal tabular-nums" data-testid="overview-hosts-count">{fmt(copy.hostsSummary, { online: hosts.online, total: hosts.total })}</span>
            </Card.Title>
            <Card.Action>
              <Button href="/hosts" variant="ghost" size="sm" class="text-muted-foreground h-7 gap-1 pointer-coarse:h-11">{copy.viewHosts}<ChevronRightIcon class="size-3.5" aria-hidden="true" /></Button>
            </Card.Action>
          </Card.Header>
          <Card.Content class="px-2 py-2">
            <HomeState state={hostsRead || rows.length ? "ok" : "failed"} empty={rows.length === 0} emptyText={i18n.t.overview.hosts.empty} failedText={copy.needsUnknown} onRetry={retry}>
              <HomeHosts {rows} {issues} {now} variant="card" />
            </HomeState>
          </Card.Content>
        </Card.Root>

        {#if workflows === "on"}
          <WorkflowsCard runs={recentRuns(showQuiet ? allRuns : runs, 5)} state={runState} {now} {quietHidden} {showQuiet} onShowQuiet={(value) => { showQuiet = value; if (value) void readRuns(); }} />
        {/if}
      </div>
    </div>

    {#if claims.length > 0 || seen.overlaps.length > 0}
      <!-- Quiet: no count in any badge, and gone when nothing is claimed and nothing is found (docs/CLAIMS.md). -->
      <Card.Root class="gap-0 py-0" data-testid="overview-claims">
        <Card.Header class="border-line-soft items-center border-b px-4 py-3 [.border-b]:pb-3">
          <Card.Title class="flex items-center gap-2 text-sm font-medium">
            {i18n.t.claims.title}
            {#if claims.length > 0}<span class="text-muted-foreground text-xs font-normal tabular-nums" data-testid="overview-claims-count">{fmt(i18n.t.claims.count, { n: claims.length })}</span>{/if}
            <InfoHint label={i18n.t.claims.title} text={i18n.t.claims.hint} />
          </Card.Title>
        </Card.Header>
        <Card.Content class="px-2 py-2">
          {#if claims.length > 0}<HomeClaims {claims} {now} {canManage} variant="card" onReleased={() => void readClaims()} />{/if}
          {#if seen.overlaps.length > 0}<HomeSeen {seen} variant="card" />{/if}
        </Card.Content>
      </Card.Root>
    {/if}
  </div>
{/if}
