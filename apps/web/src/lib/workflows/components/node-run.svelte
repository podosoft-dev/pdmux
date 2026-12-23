<script lang="ts">
  /**
   * 「Run only this node」 in a judge's settings: the values its prompt reads, from a past run and changed by hand, one real
   * question to the AI, and its answer, while the prompt beside it is being written.
   *
   * ⚠ IT ASKS FOR REAL and costs what a judge step costs, so the note says that before the button that sends. Everything else
   * of the workflow stays still. It opens inside the panel, not in a popup: the prompt it tries is the field above it.
   */
  import { hostInWorkflowScope, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
  import PlayIcon from "@lucide/svelte/icons/play";
  import CircleStopIcon from "@lucide/svelte/icons/circle-stop";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { nodeTitle, type ScopedHost } from "../node-form";
  import { filesGone, nodeRunNeedsHost, nodeRunProblem, nodeRunRequest, nodeRunRows, type NodeRunRow, type OpenWorkflow } from "../node-run-view";
  import { asksSeveral } from "../judge-votes";
  import { judgeCostText } from "../outcome-period";
  import { formatElapsed, isRunActive, stepElapsedMs } from "../run-model";
  import { outputName } from "../step-output";
  import { formatFlowDateTime } from "../time";
  import { failureWords } from "../error-words";
  import type { WorkflowRunDetail, WorkflowRunView, WorkflowStepView } from "../types";
  import { runStatusLabel, workflowError } from "../wording";
  import { judgeHostView } from "../judge-host";
  import JudgeAttempts from "./judge-attempts.svelte";
  import JudgeHost from "./judge-host.svelte";
  import RunStatus from "./run-status.svelte";

  let {
    workflow,
    definition,
    dirty,
    node,
    hosts,
    editable,
  }: {
    workflow: OpenWorkflow;
    /** The editor's draft: what runs, saved or not. */
    definition: WorkflowDefinition;
    dirty: boolean;
    node: WorkflowNode;
    hosts: readonly ScopedHost[];
    editable: boolean;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.nodeRun);

  const NONE = "~none";

  let open = $state(false);
  let runs = $state<WorkflowRunView[] | null>(null);
  let past = $state<WorkflowRunDetail | null>(null);
  let pastId = $state(NONE);
  let typed = $state<Record<string, string>>({});
  let hostId = $state("");
  let busy = $state(false);
  let failure = $state<string | null>(null);
  let made = $state<(WorkflowRunView & { steps: WorkflowStepView[] }) | null>(null);
  let now = $state(Date.now());

  const blocked = $derived(nodeRunProblem(node) === "command" ? words.hasCommand : editable ? null : words.notYours);
  const rows = $derived(nodeRunRows(definition, node, past));
  const needsHost = $derived(nodeRunNeedsHost(node));
  const allowed = $derived(hosts.filter((host) => hostInWorkflowScope(host, definition.hostScope)));
  const step = $derived(made?.steps.find((one) => one.nodeId === made?.onlyNodeId) ?? null);
  const running = $derived(made !== null && isRunActive(made.status));
  // The step says why; a run that ended before it had one (its owner may no longer run it) says so itself.
  const failed = $derived(made?.status === "failed" ? failureWords(step ?? made, copy.runView.noReason, copy.runView.cleanup.codes, copy.runView.codes) : null);
  const took = $derived(step ? stepElapsedMs(step, now, made?.finishedAt ?? null) : null);
  const cost = $derived(judgeCostText(typeof step?.output?.costUsd === "number" ? step.output.costUsd : null, i18n.locale));
  const judged = $derived(step?.status === "succeeded" ? judgeHostView(step, i18n.t) : null);
  const choice = $derived.by(() => {
    const id = step?.status === "succeeded" && typeof step.output?.choice === "string" ? step.output.choice : null;
    if (id === null) return null;
    const known = (Array.isArray(node.config.choices) ? node.config.choices : []).find((one: { id?: unknown }) => one.id === id) as { label?: unknown } | undefined;
    return typeof known?.label === "string" && known.label ? `${known.label} (${id})` : id;
  });

  function titleOf(nodeId: string): string {
    const found = definition.nodes.find((one) => one.id === nodeId);
    return found ? nodeTitle(found, copy) : nodeId;
  }
  function rowLabel(row: NodeRunRow): string {
    if (row.nodeId !== null) {
      const [field, ...tail] = row.path.slice(3);
      const name = field ? [outputName(field, copy), ...tail].join(".") : copy.runView.output;
      return `${titleOf(row.nodeId)} · ${name}`;
    }
    if (row.key === "subject.key") return copy.trace.subjectLabel;
    if (row.key === "subject.url") return copy.trace.subjectUrlLabel;
    if (row.path[0] === "trigger") return [outputName("trigger", copy), ...row.path.slice(1)].join(".");
    if (row.path[0] === "inputs") return definition.inputs.find((input) => input.key === row.path[1])?.label || row.key;
    return row.key;
  }
  function runLabel(run: WorkflowRunView): string {
    return `${formatFlowDateTime(run.createdAt, i18n.locale)} · v${run.version} · ${runStatusLabel(run.status, copy)}`;
  }
  const chosenLabel = $derived.by(() => {
    const run = runs?.find((one) => one.id === pastId);
    return run ? runLabel(run) : words.pastNone;
  });

  async function show(): Promise<void> {
    open = !open;
    if (!open || runs) return;
    try {
      runs = (await workflowsApi.runs(workflow.id, 30)).runs.filter((run) => !run.onlyNodeId);
    } catch {
      runs = [];
    }
  }

  async function choose(next: string): Promise<void> {
    pastId = next;
    // A value typed over the last run's would hide the new one's.
    typed = {};
    past = null;
    failure = null;
    if (next === NONE) return;
    try {
      const read = await workflowsApi.getRun(next);
      if (pastId === next) past = read;
    } catch (error) {
      if (pastId === next) failure = workflowError(error, copy);
    }
  }

  let reading = false;
  let again = false;
  /** Reads the run again, once more when something moved meanwhile. */
  async function read(): Promise<void> {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    do {
      again = false;
      const asked = made?.id;
      if (asked === undefined) break;
      try {
        const next = await workflowsApi.getRun(asked);
        if (made?.id === asked) made = next;
        now = Date.now();
      } catch {
        // The next notice, or the stream's return, reads it again; the link to the run stays.
      }
    } while (again);
    reading = false;
  }
  $effect(() => workflow.onChanged(() => {
    if (running) void read();
  }));
  // A clock for the time it has taken, and nothing else.
  $effect(() => {
    if (!running) return;
    const tick = setInterval(() => (now = Date.now()), 1_000);
    return () => clearInterval(tick);
  });

  async function ask(): Promise<void> {
    if (busy || running) return;
    busy = true;
    failure = null;
    try {
      const run = await workflowsApi.runNode(workflow.id, nodeRunRequest({ definition, dirty, node, past, typed, hostId: needsHost ? hostId : "" }));
      made = { ...run, steps: [] };
      await read();
    } catch (error) {
      failure = workflowError(error, copy, i18n.locale, definition);
    } finally {
      busy = false;
    }
  }

  async function cancel(): Promise<void> {
    if (!made) return;
    try {
      await workflowsApi.cancelRun(made.id);
      await read();
    } catch (error) {
      failure = workflowError(error, copy);
    }
  }
</script>

<section class="grid min-w-0 gap-3 border-t pt-4" aria-labelledby="node-run-title" data-testid="workflow-node-run">
  <h3 id="node-run-title" class="text-muted-foreground text-xs font-medium uppercase">{words.title}</h3>
  <div class="grid min-w-0 gap-1.5">
    <Button variant="outline" size="sm" class="tap-target w-fit" disabled={blocked !== null} aria-expanded={open} onclick={() => void show()} data-testid="workflow-node-run-open">
      <PlayIcon class="size-4" aria-hidden="true" />{words.open}
    </Button>
    {#if blocked !== null}<p class="text-muted-foreground text-xs break-words" data-testid="workflow-node-run-why">{blocked}</p>{/if}
  </div>
  {#if open && blocked === null}
    <div class="grid min-w-0 gap-1">
      <Label for="node-run-past" class="text-xs font-normal">{words.past}</Label>
      <Select.Root type="single" value={pastId} onValueChange={(next) => void choose(next)}>
        <Select.Trigger id="node-run-past" class="tap-target w-full min-w-0" data-testid="workflow-node-run-past"><span class="truncate">{chosenLabel}</span></Select.Trigger>
        <Select.Content>
          <Select.Item value={NONE}>{words.pastNone}</Select.Item>
          {#each runs ?? [] as run (run.id)}<Select.Item value={run.id}>{runLabel(run)}</Select.Item>{/each}
        </Select.Content>
      </Select.Root>
      {#if filesGone(past)}<p class="text-muted-foreground text-xs break-words" data-testid="workflow-node-run-files-gone">{words.filesGone}</p>{/if}
    </div>
    {#if needsHost}
      <div class="grid min-w-0 gap-1">
        <Label for="node-run-host" class="text-xs font-normal">{words.host}</Label>
        <Select.Root type="single" value={hostId} onValueChange={(next) => (hostId = next)}>
          <Select.Trigger id="node-run-host" class="tap-target w-full min-w-0" data-testid="workflow-node-run-host"><SelectName text={allowed.find((host) => host.id === hostId)?.label ?? words.hostPick} /></Select.Trigger>
          <Select.Content>
            {#each allowed as host (host.id)}<Select.Item value={host.id}><SelectName text={host.label} wrap /></Select.Item>{/each}
          </Select.Content>
        </Select.Root>
      </div>
    {/if}
    <div class="grid min-w-0 gap-3" data-testid="workflow-node-run-values">
      {#if rows.length === 0}<p class="text-muted-foreground text-xs">{words.noValues}</p>{/if}
      {#each rows as row (row.key)}
        <div class="grid min-w-0 gap-1" data-testid="workflow-node-run-value" data-key={row.key}>
          <Label for={`node-run-${row.key}`} class="min-w-0 text-xs font-normal"><span class="min-w-0 wrap-anywhere" title={row.key}>{rowLabel(row)}</span></Label>
          <!-- Two lines, then it scrolls inside: an issue's body must not push the button out of reach. -->
          <Textarea id={`node-run-${row.key}`} class="max-h-32 min-h-16 text-xs" rows={2} spellcheck={false} value={typed[row.key] ?? row.from} placeholder={row.hidden ? words.hiddenValue : words.emptyValue}
            oninput={(event) => (typed = { ...typed, [row.key]: event.currentTarget.value })} data-testid="workflow-node-run-input" />
        </div>
      {/each}
    </div>
    <p class="text-xs break-words" data-testid="workflow-node-run-real">{words.real}{#if asksSeveral(node.config)}{" "}{fmt(words.realVotes, { count: Number(node.config.votes) })}{/if}</p>
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" class="tap-target" disabled={busy || running || (needsHost && hostId === "")} onclick={() => void ask()} data-testid="workflow-node-run-submit">{words.submit}</Button>
      {#if running}
        <Button variant="ghost" size="sm" class="tap-target" onclick={() => void cancel()} data-testid="workflow-node-run-cancel"><CircleStopIcon class="size-4" aria-hidden="true" />{words.cancel}</Button>
      {/if}
    </div>
    {#if failure}<p class="text-status-danger text-xs break-words" role="alert" data-testid="workflow-node-run-failure">{failure}</p>{/if}
    {#if made}
      <div class="bg-surface grid min-w-0 gap-2 rounded-md border p-3 text-xs" aria-live="polite" data-testid="workflow-node-run-result" data-status={made.status}>
        <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <RunStatus status={made.status} />
          {#if took !== null}<span class="text-muted-foreground tabular-nums">{formatElapsed(took, copy.elapsed)}</span>{/if}
          {#if cost}<span class="text-muted-foreground tabular-nums" data-testid="workflow-node-run-cost">{fmt(copy.runView.judgeCost, { cost })}</span>{/if}
          <a class="pointer-coarse:min-h-11 inline-flex items-center underline-offset-4 hover:underline" href={`/workflows/runs/${encodeURIComponent(made.id)}`} data-testid="workflow-node-run-link">{words.link}</a>
        </div>
        {#if choice !== null}
          <p class="text-sm font-medium wrap-anywhere" data-testid="workflow-node-run-choice">{choice}</p>
          <!-- A model wrote it, after reading what may be an issue's text: text, never markup. Of several answers each has its reason below. -->
          {#if typeof step?.output?.reason === "string" && step.output.reason && !Array.isArray(step.output.votes)}<p class="whitespace-pre-wrap wrap-anywhere select-text" dir="auto" data-testid="workflow-node-run-reason">{step.output.reason}</p>{/if}
        {/if}
        {#if judged}<JudgeHost view={judged} />{/if}
        {#if failed}<p class="text-status-danger wrap-anywhere" data-testid="workflow-node-run-failed">{failed.text}{#if failed.detail}<span class="text-muted-foreground ms-1.5 font-mono text-2xs select-text">{failed.detail}</span>{/if}</p>{/if}
        {#if step}<JudgeAttempts {step} config={node.config} />{/if}
      </div>
    {/if}
  {/if}
</section>
