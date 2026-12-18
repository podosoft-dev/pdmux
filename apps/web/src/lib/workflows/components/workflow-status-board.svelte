<script lang="ts">
  /**
   * Runs in progress as cards: which workflow, on which session or host, at which node,
   * in which state, for how long, and the questions it is waiting on — answerable here.
   *
   * Read from REST: the unfinished runs by status, newest first and capped at
   * `STATUS_BOARD_LIMIT`, then each run's steps. Re-read when the fleet stream says workflows
   * moved; a clock only advances the elapsed times. The count is reported as soon as the
   * lists are in — it does not depend on the steps, and the tab's badge waits on it.
   */
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import { onDestroy, onMount } from "svelte";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { typeLabel } from "../node-form";
  import { ACTIVE_RUN_STATUSES, STATUS_BOARD_LIMIT, approvalOfStep, currentSteps, formatElapsed, runElapsedMs, runSession, stepElapsedMs } from "../run-model";
  import type { WorkflowRunDetail } from "../types";
  import ApprovalCard from "./approval-card.svelte";
  import RunGroupWait from "./run-group-wait.svelte";
  import RunQueueReason from "./run-queue-reason.svelte";
  import RunKindWord from "./run-kind-word.svelte";
  import RunStatus from "./run-status.svelte";
  import StepStatus from "./step-status.svelte";

  let { onCount }: { onCount?: (count: number) => void } = $props();

  const shell = useShellState();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let runs = $state<WorkflowRunDetail[]>([]);
  let total = $state(0);
  let phase = $state<"loading" | "ok" | "failed">("loading");
  let now = $state(Date.now());
  const hostLabels = $derived(new Map(shell.feed.hosts.map((host) => [host.id, host.label] as const)));

  let reading = false;
  let again = false;
  async function load(): Promise<void> {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        try {
          const lists = await Promise.all(ACTIVE_RUN_STATUSES.map((status) => workflowsApi.runsWith(status, STATUS_BOARD_LIMIT)));
          const newest = lists.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          total = newest.length;
          onCount?.(total);
          // A run that finished between the two reads is a 404 now, and simply drops out.
          const details = await Promise.all(newest.slice(0, STATUS_BOARD_LIMIT).map((run) => workflowsApi.getRun(run.id).catch(() => null)));
          runs = details.filter((run): run is WorkflowRunDetail => run !== null);
          phase = "ok";
        } catch {
          phase = "failed";
        }
      } while (again);
    } finally {
      reading = false;
    }
  }

  let stopListening: (() => void) | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  onMount(() => {
    void load();
    stopListening = shell.feed.onWorkflowsChanged(() => void load());
    ticker = setInterval(() => (now = Date.now()), 1_000);
  });
  onDestroy(() => {
    stopListening?.();
    if (ticker) clearInterval(ticker);
  });
</script>

<div class="grid w-full max-w-6xl gap-3" data-testid="workflow-board">
  <p class="text-muted-foreground text-sm">{copy.board.help}</p>
  {#if phase === "failed"}
    <Alert.Root variant="destructive" data-testid="workflow-board-failed"><Alert.Description>{copy.board.loadFailed}</Alert.Description></Alert.Root>
  {/if}
  {#if phase === "ok" && runs.length === 0}
    <div class="text-muted-foreground flex flex-col items-center gap-2 rounded-md border border-dashed p-6 text-center text-sm" data-testid="workflow-board-empty">
      <ActivityIcon class="size-6" aria-hidden="true" />
      <p>{copy.board.empty}</p>
    </div>
  {/if}
  {#if total > STATUS_BOARD_LIMIT}
    <p class="text-muted-foreground text-xs">{fmt(copy.board.limited, { count: STATUS_BOARD_LIMIT })}</p>
  {/if}
  <ul class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
    {#each runs as run (run.id)}
      {@const session = runSession(run.steps)}
      {@const steps = currentSteps(run.steps)}
      {@const approvals = run.steps.flatMap((step) => approvalOfStep(step, run) ?? [])}
      {@const hostId = run.steps.findLast((step) => step.hostId !== null)?.hostId ?? null}
      <li class="bg-card grid min-w-0 content-start gap-2 rounded-md border p-3" data-testid="workflow-board-card" data-run-id={run.id} data-status={run.status}>
        <div class="flex min-w-0 items-center gap-2">
          <a class="min-w-0 flex-1 truncate text-sm font-medium hover:underline" href={`/workflows/runs/${run.id}`} data-testid="workflow-board-name">{run.workflowName ?? copy.runView.title}</a>
          <RunKindWord {run} at="workflow-board" class="text-xs" />
          <RunStatus status={run.status} />
        </div>
        <dl class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
          <!-- The session it holds; else the host its last host step ran on; else that it has none yet. -->
          <dt class="text-muted-foreground">{!session && hostId ? copy.board.host : copy.board.session}</dt>
          <dd class="min-w-0 truncate" data-testid="workflow-board-session">
            {#if session}{fmt(copy.session.label, { session: session.sessionName, host: hostLabels.get(session.hostId) ?? session.hostLabel })}
            {:else if hostId}{hostLabels.get(hostId) ?? hostId}
            {:else}<span class="text-muted-foreground">{copy.board.noSession}</span>{/if}
          </dd>
          {#each steps as step (step.id)}
            {@const elapsed = stepElapsedMs(step, now)}
            <dt class="text-muted-foreground">{copy.board.step}</dt>
            <dd class="flex min-w-0 items-center gap-1.5" data-testid="workflow-board-step" data-node-id={step.nodeId}>
              <span class="min-w-0 truncate">{typeLabel(step.nodeType, copy)} · <span class="font-mono">{step.nodeId}</span></span>
              <StepStatus status={step.status} />
              {#if elapsed !== null}<span class="text-muted-foreground shrink-0 tabular-nums">{formatElapsed(elapsed, copy.elapsed)}</span>{/if}
            </dd>
          {/each}
        </dl>
        <p class="text-muted-foreground text-xs tabular-nums" data-testid="workflow-board-elapsed">{fmt(copy.board.elapsed, { time: formatElapsed(runElapsedMs(run, now), copy.elapsed) })}</p>
        <RunGroupWait {run} {now} />
        <RunQueueReason {run} compact />
        {#if approvals.length > 0}
          <p class="text-xs font-medium" data-testid="workflow-board-waiting">{fmt(copy.board.waitingApprovals, { count: approvals.length })}</p>
          {#each approvals as approval (approval.stepId)}
            <ApprovalCard {approval} compact onAnswered={() => void load()} />
          {/each}
        {/if}
        <div class="flex justify-end">
          <Button size="sm" variant="ghost" class="pointer-coarse:h-11" href={`/workflows/runs/${run.id}`} data-testid="workflow-board-open">{copy.board.openRun}</Button>
        </div>
      </li>
    {/each}
  </ul>
</div>
