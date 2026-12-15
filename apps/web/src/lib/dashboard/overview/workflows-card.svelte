<script lang="ts">
  /** The recent runs on the home page: the ones still going, then the latest, each linking to its run page. */
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { statusIcon } from "#lib/workflows/status-icons.js";
  import { runStatusLabel } from "#lib/workflows/wording.js";
  import { agoWords } from "../disconnected";
  import type { WorkflowRunView } from "#lib/workflows/types.js";

  let {
    runs,
    state,
    now,
    quietHidden = 0,
    showQuiet = false,
    onShowQuiet,
  }: { runs: WorkflowRunView[]; state: "loading" | "ok" | "failed"; now: number; quietHidden?: number; showQuiet?: boolean; onShowQuiet?: (value: boolean) => void } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.workflows);
  const home = $derived(i18n.t.overview.home);
  const ago = $derived({ ago: home.approvalAge, justNow: i18n.t.overview.terminals.justNow, days: i18n.t.shellNav.list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes });
  const TONE: Record<string, string> = {
    succeeded: "text-status-success",
    failed: "text-status-danger",
    "needs-attention": "text-status-warning",
    paused: "text-status-warning",
    "handed-over": "text-status-warning",
    running: "text-status-info",
  };
</script>

<Card.Root class="gap-0 py-0" data-testid="overview-workflows">
  <Card.Header class="border-line-soft items-center border-b px-4 py-3 [.border-b]:pb-3">
    <Card.Title class="text-sm font-medium">{home.runs}</Card.Title>
    <Card.Action>
      <Button href="/workflows" variant="ghost" size="sm" class="text-muted-foreground h-7 gap-1 pointer-coarse:h-11">{home.viewWorkflows}<ChevronRightIcon class="size-3.5" aria-hidden="true" /></Button>
    </Card.Action>
  </Card.Header>
  <Card.Content class="px-4 py-2">
    {#if state === "failed"}
      <p class="text-status-danger py-4 text-ui" role="alert">{copy.loadFailed}</p>
    {:else if state === "ok" && runs.length === 0}
      <p class="text-muted-foreground flex items-center gap-2 py-6 text-sm" data-testid="overview-workflows-empty"><WorkflowIcon class="size-4" aria-hidden="true" />{quietHidden > 0 ? fmt(i18n.t.workflows.runs.emptyQuiet, { count: quietHidden }) : copy.empty}</p>
    {:else}
      <ul>
        {#each runs as run (run.id)}
          {@const Icon = statusIcon(run.status)}
          {@const word = runStatusLabel(run.status, i18n.t.workflows)}
          <li data-testid="overview-run" data-status={run.status}>
            <!-- One line a run: its state as an icon (the word for a screen reader and a pointer), the
                 workflow, and how long ago it started. The run's page has the rest. -->
            <a href={`/workflows/runs/${encodeURIComponent(run.id)}`} class="hover:bg-state-hover focus-visible:ring-ring/50 -mx-2 flex h-8 items-center gap-2 rounded-md px-2 outline-none focus-visible:ring-3 pointer-coarse:h-11" title={word}>
              <Icon class={["size-3.5 shrink-0", TONE[run.status] ?? "text-muted-foreground", run.status === "running" && "motion-safe:animate-spin"]} aria-hidden="true" />
              <span class="sr-only">{word}</span>
              <span class="text-ui min-w-0 flex-1 truncate font-medium">{run.workflowName ?? copy.untitled}</span>
              <span class="text-muted-foreground shrink-0 text-xs tabular-nums">{agoWords(run.startedAt ?? run.createdAt, now, ago)}</span>
            </a>
          </li>
        {/each}
      </ul>
    {/if}
    <!-- The card never says there is nothing while runs that only checked are hidden, and one control brings them back. -->
    {#if state === "ok" && (quietHidden > 0 || showQuiet) && onShowQuiet}
      <div class="border-line-soft -mx-4 mt-1 flex items-center gap-2 border-t px-4 pt-2 pb-2 pointer-coarse:pb-3" data-testid="overview-workflows-quiet">
        <Switch id="overview-runs-quiet" checked={showQuiet} onCheckedChange={onShowQuiet} class="tap-area" data-testid="overview-workflows-quiet-switch" />
        <Label for="overview-runs-quiet" class="text-muted-foreground text-xs font-normal">{i18n.t.workflows.runs.quietShow}</Label>
        {#if quietHidden > 0}<span class="text-muted-foreground ml-auto text-xs tabular-nums" data-testid="overview-workflows-quiet-count">{fmt(i18n.t.workflows.runs.quietCount, { count: quietHidden })}</span>{/if}
      </div>
    {/if}
  </Card.Content>
</Card.Root>
