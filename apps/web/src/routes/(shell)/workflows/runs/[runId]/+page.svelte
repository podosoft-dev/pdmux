<script lang="ts">
  /**
   * One run: its graph with each node's step, the questions it waits on, its timeline,
   * and a way to stop it.
   *
   * The graph is the editor's own canvas, read-only, coloured by `statuses` — and never
   * by colour alone: every reached node says its status in words and its time.
   *
   * LIVE WITHOUT POLLING. The shell's fleet stream says `workflows.changed` whenever a run
   * of this organization moves; the page then re-reads this run over REST (the stream
   * carries no detail, docs/WORKFLOWS.md §8). A clock ticks only to advance the elapsed
   * times of steps still under way.
   */
  import { onDestroy, onMount, untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import CircleStopIcon from "@lucide/svelte/icons/circle-stop";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import type { NodeRunMark } from "#lib/workflows/canvas-model.js";
  import ApprovalCard from "#lib/workflows/components/approval-card.svelte";
  import RunStatus from "#lib/workflows/components/run-status.svelte";
  import RunStepDetail from "#lib/workflows/components/run-step-detail.svelte";
  import RunTimeline from "#lib/workflows/components/run-timeline.svelte";
  import WorkflowCanvas from "#lib/workflows/components/workflow-canvas.svelte";
  import { indexIssues } from "#lib/workflows/graph.js";
  import { approvalOfStep, currentSteps, formatElapsed, isRunActive, latestSteps, nodeStates, runElapsedMs, sessionOfNode } from "#lib/workflows/run-model.js";
  import type { WorkflowRunDetail } from "#lib/workflows/types.js";
  import { workflowError } from "#lib/workflows/wording.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const shell = useShellState();

  let run = $state<WorkflowRunDetail>(untrack(() => data.run));
  $effect(() => {
    const loaded = data.run;
    untrack(() => {
      if (loaded.id !== run.id) {
        run = loaded;
        selected = null;
      }
    });
  });
  const definition = $derived(data.definition);
  const noIssues = indexIssues([]);
  let now = $state(Date.now());
  let stale = $state(false);
  let selected = $state<string | null>(null);
  let cancelOpen = $state(false);

  const active = $derived(isRunActive(run.status));
  const current = $derived(currentSteps(run.steps));
  // Until a person picks a node, the panel follows the run: the step it is on, or its last.
  const focusNode = $derived(selected ?? current[0]?.nodeId ?? run.steps.at(-1)?.nodeId ?? null);
  const latest = $derived(latestSteps(run.steps));
  const focusStep = $derived(focusNode ? (latest.get(focusNode) ?? null) : null);
  const focusDef = $derived(focusNode ? (definition?.nodes.find((node) => node.id === focusNode) ?? null) : null);
  const focusSession = $derived(definition && focusNode ? sessionOfNode(definition, run.steps, focusNode) : null);
  const waiting = $derived(run.steps.flatMap((step) => approvalOfStep(step, run) ?? []));
  const marks = $derived(
    new Map<string, NodeRunMark>(
      [...nodeStates(run.steps, now)].map(([nodeId, state]) => [nodeId, { status: state.status, elapsed: state.elapsedMs === null ? null : formatElapsed(state.elapsedMs, copy.elapsed) }]),
    ),
  );
  /** The API's rule (owner or fleet administrator), mirrored to hide a cancel that would 403. */
  const mayCancel = $derived(data.canManage || run.ownerId === data.user.id);

  let reading = false;
  let again = false;
  async function reload(): Promise<void> {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        try {
          run = await workflowsApi.getRun(run.id);
          stale = false;
        } catch {
          stale = true;
        }
      } while (again);
    } finally {
      reading = false;
    }
  }

  async function cancel(): Promise<boolean> {
    try {
      await workflowsApi.cancelRun(run.id);
      toast.success(copy.runView.cancelled);
      await reload();
      return true;
    } catch (cause) {
      toast.error(workflowError(cause, copy));
      return false;
    }
  }

  let stopListening: (() => void) | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  onMount(() => {
    stopListening = shell.feed.onWorkflowsChanged(() => void reload());
    ticker = setInterval(() => {
      if (isRunActive(run.status)) now = Date.now();
    }, 1_000);
  });
  onDestroy(() => {
    stopListening?.();
    if (ticker) clearInterval(ticker);
  });
</script>

<svelte:head><title>{run.workflowName ?? copy.runView.title} · {copy.runView.title} · PDMux</title></svelte:head>

<div class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3 sm:p-4" data-testid="workflow-run-page" data-pdmux-region="page" data-run-id={run.id} data-status={run.status}>
  <div class="flex shrink-0 flex-wrap items-center gap-2">
    <div class="flex min-w-0 basis-full items-center gap-2 sm:max-w-[60%] sm:basis-auto">
      <Button href={`/workflows/${run.workflowId}?tab=runs`} variant="outline" size="sm" class="size-11 shrink-0 p-0 sm:h-7 sm:w-auto sm:px-2.5 pointer-coarse:h-11" aria-label={copy.runView.back} data-testid="workflow-run-back">
        <ArrowLeftIcon class="size-4" aria-hidden="true" /><span class="hidden sm:inline">{copy.runView.back}</span>
      </Button>
      <h1 class="min-w-0 truncate text-lg font-semibold sm:text-xl" data-testid="workflow-run-title">{run.workflowName ?? copy.runView.title}</h1>
    </div>
    <div class="flex min-w-0 flex-wrap items-center gap-2 text-xs">
      <RunStatus status={run.status} />
      <Badge variant="secondary">{fmt(copy.runView.version, { version: run.version })}</Badge>
      <span class="text-muted-foreground tabular-nums" data-testid="workflow-run-elapsed">
        {fmt(active ? copy.runView.running : copy.runView.took, { time: formatElapsed(runElapsedMs(run, now), copy.elapsed) })}
      </span>
      <span class="text-muted-foreground hidden md:inline">{fmt(copy.runView.started, { time: formatDateTime(run.createdAt) })}</span>
    </div>
    {#if active && mayCancel}
      <Button variant="outline" size="sm" class="text-destructive ms-auto pointer-coarse:h-11" onclick={() => (cancelOpen = true)} data-testid="workflow-run-cancel">
        <CircleStopIcon class="size-4" aria-hidden="true" />{copy.runView.cancel}
      </Button>
    {/if}
  </div>

  {#if stale}
    <Alert.Root variant="destructive" class="shrink-0" data-testid="workflow-run-stale"><Alert.Description>{copy.runView.loadFailed}</Alert.Description></Alert.Root>
  {/if}
  {#if run.message && !active}
    <p class={["shrink-0 text-sm", run.status === "failed" ? "text-destructive" : "text-muted-foreground"]} data-testid="workflow-run-message">
      {#if run.code}<span class="font-mono text-xs">{run.code}</span> · {/if}{run.message}
    </p>
  {/if}

  {#if waiting.length > 0}
    <section class="grid shrink-0 gap-2" aria-label={copy.runView.approvals} data-testid="workflow-run-approvals">
      {#each waiting as approval (approval.stepId)}
        <ApprovalCard {approval} onAnswered={() => void reload()} />
      {/each}
    </section>
  {/if}

  <!--
    Below `lg` the graph, the step and the timeline stack and the page scrolls; beside
    each other on a wide screen, the side column scrolls on its own so the graph stays put.
  -->
  <div class="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
    <div class="bg-background h-80 shrink-0 overflow-hidden rounded-md border lg:h-auto lg:min-h-80 lg:flex-1" data-testid="workflow-run-canvas">
      {#if definition}
        <WorkflowCanvas {definition} issues={noIssues} statuses={marks} onNodeClick={(id) => (selected = id)} />
      {:else}
        <p class="text-muted-foreground p-4 text-sm">{copy.loadFailed}</p>
      {/if}
    </div>
    <aside class="grid min-w-0 shrink-0 content-start gap-4 lg:w-96 lg:overflow-y-auto" data-testid="workflow-run-side">
      <div class="bg-card rounded-md border p-3">
        <RunStepDetail step={focusStep} node={focusDef} session={focusSession} {now} />
      </div>
      <section class="grid min-w-0 gap-1">
        <h2 class="text-muted-foreground text-xs font-medium uppercase">{copy.runView.timeline}</h2>
        <RunTimeline steps={run.steps} {definition} selected={focusNode} {now} onSelect={(nodeId) => (selected = nodeId)} />
      </section>
    </aside>
  </div>
</div>

<ConfirmDialog
  bind:open={cancelOpen}
  title={copy.runView.cancelTitle}
  warning={copy.runView.cancelWarning}
  confirmLabel={copy.runView.cancel}
  testId="workflow-run-cancel-confirm"
  onConfirm={cancel}
/>
