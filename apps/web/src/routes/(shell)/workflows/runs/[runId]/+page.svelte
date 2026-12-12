<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  /**
   * One run: its graph with each node's step, the questions it waits on, its timeline,
   * and a way to stop it.
   *
   * The graph is the editor's own canvas, read-only, coloured by `statuses` — and never
   * by colour alone: every reached node says its status in words and its time.
   *
   * A PERSON CHANGES WHAT IS STILL AHEAD. Owner or fleet administrator, on a step the run
   * has not taken: edit its settings (the editor's own sheet), take it out, or put a manual
   * step before or after it; pause and resume; try again or skip the step that stopped the
   * run. Every request names the revision this page read, and a refusal because the run
   * moved on reads it again. The graph and the timeline mark what a person changed.
   *
   * LIVE WITHOUT POLLING. The shell's fleet stream says `workflows.changed` whenever a run
   * of this organization moves; the page then re-reads this run over REST (the stream
   * carries no detail, docs/WORKFLOWS.md §8). A clock ticks only to advance the elapsed
   * times of steps still under way.
   */
  import { onDestroy, onMount, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { SHELL_STACK_MAX_WIDTH } from "@pdmux/core";
  import { toast } from "svelte-sonner";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import HistoryIcon from "@lucide/svelte/icons/history";
  import CircleStopIcon from "@lucide/svelte/icons/circle-stop";
  import PauseIcon from "@lucide/svelte/icons/pause";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import PlayIcon from "@lucide/svelte/icons/play";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import SkipForwardIcon from "@lucide/svelte/icons/skip-forward";
  import TrashIcon from "@lucide/svelte/icons/trash-2";
  import ArrowUpToLineIcon from "@lucide/svelte/icons/arrow-up-to-line";
  import ArrowDownToLineIcon from "@lucide/svelte/icons/arrow-down-to-line";
  import type { WorkflowDefinition } from "@pdmux/core";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import WorkflowListColumn from "#lib/workflows/components/workflow-list-column.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import { errorCode } from "#lib/dashboard/api.js";
  import { workflowsApi } from "#lib/workflows/api.js";
  import { WorkflowEditor } from "#lib/workflows/editor-state.svelte.js";
  import NodePanel from "#lib/workflows/components/node-panel.svelte";
  import { nodeTitle } from "#lib/workflows/node-form.js";
  import { changedNodes, editableNodes, recoverableStep } from "#lib/workflows/run-changes.js";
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
  /** The shell's phone layout: one column, and the node panel docks under the page. */
  const phone = new MediaQuery(`max-width: ${SHELL_STACK_MAX_WIDTH - 1}px`, untrack(() => data.phoneHint));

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
  // The run's own definition once a person changed it, else the version it started from.
  const definition = $derived<WorkflowDefinition | null>(run.definition ?? data.definition);
  const noIssues = indexIssues([]);
  let now = $state(Date.now());
  let stale = $state(false);
  let selected = $state<string | null>(null);
  let cancelOpen = $state(false);
  let deleteOpen = $state(false);
  let skipOpen = $state(false);
  let retryOpen = $state(false);
  let sheetOpen = $state(false);
  let editing = $state<{ editor: WorkflowEditor; nodeId: string } | null>(null);
  let busy = $state(false);

  const active = $derived(isRunActive(run.status));
  const current = $derived(currentSteps(run.steps));
  // Until a person picks a node, the panel follows the run: the step it is on, or its last.
  const focusNode = $derived(selected ?? current[0]?.nodeId ?? run.steps.at(-1)?.nodeId ?? null);
  const latest = $derived(latestSteps(run.steps));
  const focusStep = $derived(focusNode ? (latest.get(focusNode) ?? null) : null);
  const focusDef = $derived(focusNode ? (definition?.nodes.find((node) => node.id === focusNode) ?? null) : null);
  const focusSession = $derived(definition && focusNode ? sessionOfNode(definition, run.steps, focusNode) : null);
  const waiting = $derived(run.steps.flatMap((step) => approvalOfStep(step, run) ?? []));
  const changed = $derived(changedNodes(run.changes ?? []));
  const marks = $derived.by(() => {
    const states = nodeStates(run.steps, now);
    const out = new Map<string, NodeRunMark>();
    for (const node of definition?.nodes ?? []) {
      const state = states.get(node.id);
      if (!state && !changed.has(node.id)) continue;
      out.set(node.id, {
        status: state?.status ?? null,
        elapsed: state?.elapsedMs == null ? null : formatElapsed(state.elapsedMs, copy.elapsed),
        changed: changed.has(node.id),
      });
    }
    return out;
  });
  /** The API's rule (owner or fleet administrator), mirrored to hide changes that would 403. */
  const mayCancel = $derived(data.canManage || run.ownerId === data.user.id);
  const editable = $derived(mayCancel ? editableNodes(run, definition, run.steps) : new Set<string>());
  const recoverable = $derived(mayCancel ? recoverableStep(run, definition, run.steps) : null);
  const focusEditable = $derived(focusNode !== null && editable.has(focusNode));
  const focusRecoverable = $derived(recoverable !== null && recoverable.nodeId === focusNode ? recoverable : null);
  const focusTitle = $derived(focusDef ? nodeTitle(focusDef, copy) : (focusNode ?? ""));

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

  /**
   * One change a person asked for. A refusal because the run moved on says so and reads
   * the run again, so the next try names the revision that is there now.
   */
  async function change(action: () => Promise<unknown>, done: string): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      await action();
      toast.success(done);
      await reload();
      return true;
    } catch (cause) {
      toast.error(workflowError(cause, copy));
      if (errorCode(cause) === "RUN_REVISION_CHANGED" || errorCode(cause) === "STEP_STARTED") await reload();
      return false;
    } finally {
      busy = false;
    }
  }

  /**
   * ⚠ PIN THE NODE BEFORE ASKING. Until a person picks one, the panel follows the run, and
   * a run that moves on while a dialog is open would move the question to another step.
   */
  function pin(): void {
    selected = focusNode;
  }

  function openEditor(): void {
    if (!definition || !focusNode) return;
    pin();
    editing = { editor: new WorkflowEditor(definition, data.programs, data.connections), nodeId: focusNode };
    sheetOpen = true;
  }

  async function applyEdit(): Promise<void> {
    const node = editing?.editor.node(editing.nodeId);
    if (!editing || !node) return;
    const { id: _id, position: _position, ...settings } = node;
    if (await change(() => workflowsApi.editRun(run.id, run.revision, { action: "update", nodeId: node.id, node: settings }), copy.runView.edited)) sheetOpen = false;
  }

  async function insert(position: "before" | "after"): Promise<void> {
    if (!focusNode) return;
    const nodeId = focusNode;
    let made: string | null = null;
    const node = { type: "approval", name: copy.runView.manualTitle, config: { title: copy.runView.manualTitle, options: [{ id: "done", label: copy.runView.manualDone }] } };
    const ok = await change(async () => {
      made = (await workflowsApi.editRun(run.id, run.revision, { action: "insert", nodeId, position, node })).nodeId;
    }, copy.runView.inserted);
    if (ok && made) selected = made;
  }

  async function removeStep(): Promise<boolean> {
    if (!focusNode) return false;
    const nodeId = focusNode;
    const ok = await change(() => workflowsApi.editRun(run.id, run.revision, { action: "delete", nodeId }), copy.runView.deleted);
    if (ok) {
      selected = null;
      sheetOpen = false;
    }
    return ok;
  }

  async function retry(): Promise<boolean> {
    const step = focusRecoverable;
    if (!step) return false;
    let outcome = "retried" as "retried" | "continued";
    const ok = await change(async () => {
      outcome = (await workflowsApi.retryStep(run.id, step.id, run.revision)).outcome;
    }, copy.runView.retried);
    if (ok && outcome === "continued") toast.success(copy.runView.continued);
    return ok;
  }

  async function cancel(): Promise<boolean> {
    try {
      await workflowsApi.cancelRun(run.id, run.revision);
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

<div class="flex h-full min-h-0" data-pdmux-region="page">
<WorkflowListColumn current={run.workflowId} />
<div class={["flex h-full min-h-0 min-w-0 flex-1", phone.current ? "flex-col" : "flex-row"]} data-testid="workflow-run-page" data-run-id={run.id} data-status={run.status}>
<div class="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-4">
  <div class="flex shrink-0 flex-wrap items-center gap-2">
    <div class="flex min-w-0 basis-full items-center gap-2 sm:max-w-[60%] sm:basis-auto">
      <Button href={`/workflows/${run.workflowId}?tab=runs`} variant="outline" size="sm" class="size-11 shrink-0 p-0 sm:h-7 sm:w-auto sm:px-2.5 pointer-coarse:h-11" aria-label={copy.runView.back} data-testid="workflow-run-back">
        <ArrowLeftIcon class="size-4" aria-hidden="true" /><span class="hidden sm:inline">{copy.runView.back}</span>
      </Button>
      <h1 class="flex min-w-0 items-center gap-2 text-lg font-semibold sm:text-xl" data-testid="workflow-run-title"><LabelIcon icon={HistoryIcon} size="page" class="size-5" /><span class="min-w-0 truncate">{run.workflowName ?? copy.runView.title}</span></h1>
    </div>
    <div class="flex min-w-0 flex-wrap items-center gap-2 text-xs">
      <RunStatus status={run.status} />
      <Badge variant="secondary">{fmt(copy.runView.version, { version: run.version })}</Badge>
      <span class="text-muted-foreground tabular-nums" data-testid="workflow-run-elapsed">
        {fmt(active ? copy.runView.running : copy.runView.took, { time: formatElapsed(runElapsedMs(run, now), copy.elapsed) })}
      </span>
      <span class="text-muted-foreground hidden md:inline">{fmt(copy.runView.started, { time: formatFlowDateTime(run.createdAt, i18n.locale) })}</span>
    </div>
    {#if active && mayCancel}
      <div class="ms-auto flex flex-wrap items-center gap-2">
        {#if run.status === "running"}
          <Button variant="outline" size="sm" class="pointer-coarse:h-11" disabled={busy} onclick={() => void change(() => workflowsApi.pauseRun(run.id, run.revision), copy.runView.paused)} data-testid="workflow-run-pause">
            <PauseIcon class="size-4" aria-hidden="true" />{copy.runView.pause}
          </Button>
        {:else if run.status === "paused"}
          <Button variant="outline" size="sm" class="pointer-coarse:h-11" disabled={busy} onclick={() => void change(() => workflowsApi.resumeRun(run.id, run.revision), copy.runView.resumed)} data-testid="workflow-run-resume">
            <PlayIcon class="size-4" aria-hidden="true" />{copy.runView.resume}
          </Button>
        {/if}
        <Button variant="outline" size="sm" class="text-destructive pointer-coarse:h-11" onclick={() => (cancelOpen = true)} data-testid="workflow-run-cancel">
          <CircleStopIcon class="size-4" aria-hidden="true" />{copy.runView.cancel}
        </Button>
      </div>
    {/if}
  </div>

  {#if stale}
    <Alert.Root variant="destructive" class="shrink-0" data-testid="workflow-run-stale"><Alert.Description>{copy.runView.loadFailed}</Alert.Description></Alert.Root>
  {/if}
  {#if run.status === "paused"}
    <p class="text-muted-foreground shrink-0 text-sm" data-testid="workflow-run-paused">{copy.runView.pausedNotice}</p>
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
      <div class="bg-card grid gap-3 rounded-md border p-3">
        <RunStepDetail step={focusStep} node={focusDef} session={focusSession} {now} />
        {#if focusEditable || focusRecoverable}
          <div class="flex min-w-0 flex-wrap gap-2 border-t pt-3" role="group" aria-label={copy.runView.changeActions} data-testid="workflow-step-actions">
            {#if focusRecoverable}
              <Button size="sm" variant="outline" class="pointer-coarse:h-11" disabled={busy} onclick={() => { pin(); retryOpen = true; }} data-testid="workflow-step-retry">
                <RotateCwIcon class="size-4" aria-hidden="true" />{copy.runView.retry}
              </Button>
              <Button size="sm" variant="outline" class="pointer-coarse:h-11" disabled={busy} onclick={() => { pin(); skipOpen = true; }} data-testid="workflow-step-skip">
                <SkipForwardIcon class="size-4" aria-hidden="true" />{copy.runView.skip}
              </Button>
            {/if}
            {#if focusEditable}
              <Button size="sm" variant="outline" class="pointer-coarse:h-11" disabled={busy} onclick={openEditor} data-testid="workflow-step-edit">
                <PencilIcon class="size-4" aria-hidden="true" />{copy.runView.edit}
              </Button>
              <Button size="sm" variant="outline" class="pointer-coarse:h-11" disabled={busy} onclick={() => void insert("before")} data-testid="workflow-step-insert-before">
                <ArrowUpToLineIcon class="size-4" aria-hidden="true" />{copy.runView.insertBefore}
              </Button>
              <Button size="sm" variant="outline" class="pointer-coarse:h-11" disabled={busy} onclick={() => void insert("after")} data-testid="workflow-step-insert-after">
                <ArrowDownToLineIcon class="size-4" aria-hidden="true" />{copy.runView.insertAfter}
              </Button>
              <Button size="sm" variant="outline" class="text-destructive pointer-coarse:h-11" disabled={busy} onclick={() => { pin(); deleteOpen = true; }} data-testid="workflow-step-delete">
                <TrashIcon class="size-4" aria-hidden="true" />{copy.runView.deleteStep}
              </Button>
            {/if}
          </div>
        {/if}
      </div>
      <section class="grid min-w-0 gap-1">
        <h2 class="text-muted-foreground text-xs font-medium uppercase">{copy.runView.timeline}</h2>
        <RunTimeline steps={run.steps} changes={run.changes ?? []} {definition} original={data.definition} selected={focusNode} {now} onSelect={(nodeId) => (selected = nodeId)} />
      </section>
    </aside>
  </div>
</div>
{#if editing && sheetOpen}
  <NodePanel
    editor={editing.editor}
    nodeId={editing.nodeId}
    hosts={data.hosts}
    editable={true}
    canManage={data.canManage}
    placement={phone.current ? "bottom" : "side"}
    notice={copy.runView.editNotice}
    onDeleteNode={() => (deleteOpen = true)}
    onCancel={() => (sheetOpen = false)}
    onApply={() => void applyEdit()}
    apply={{ label: copy.runView.applyEdit, busy }}
  />
{/if}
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

<ConfirmDialog
  bind:open={deleteOpen}
  title={copy.runView.deleteTitle}
  warning={fmt(copy.runView.deleteWarning, { node: focusTitle })}
  confirmLabel={copy.runView.deleteStep}
  testId="workflow-step-delete-confirm"
  onConfirm={removeStep}
/>

<ConfirmDialog
  bind:open={skipOpen}
  title={copy.runView.skipTitle}
  warning={fmt(copy.runView.skipWarning, { node: focusTitle })}
  confirmLabel={copy.runView.skip}
  testId="workflow-step-skip-confirm"
  onConfirm={() => {
    const step = focusRecoverable;
    return step ? change(() => workflowsApi.skipStep(run.id, step.id, run.revision), copy.runView.skipped) : false;
  }}
/>

<ConfirmDialog
  bind:open={retryOpen}
  title={copy.runView.retryTitle}
  warning={run.status === "failed" ? copy.runView.retryFailedWarning : copy.runView.retryWarning}
  confirmLabel={copy.runView.retry}
  testId="workflow-step-retry-confirm"
  onConfirm={retry}
/>

