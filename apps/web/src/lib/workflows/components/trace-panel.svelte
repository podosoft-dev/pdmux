<script lang="ts">
  /**
   * The trace beside the graph: pick a past run (or none), give outputs by hand if wanted, and read where the
   * workflow would go and what each step would send.
   *
   * ⚠ NOTHING IS SENT. The trace and any saved history of the issue are reads. The banner says so first, in plain words,
   * and what could not be filled in comes before the path, because that is what a person came to fix.
   *
   * Docked beside the canvas at wide widths and a sheet over its lower part on a phone, as the node panel is: a
   * list that long does not belong in a popup.
   */
  import { onMount } from "svelte";
  import { RUN_SUBJECT_KEY_MAX, RUN_SUBJECT_URL_MAX, TRACE_LIMITS, type WorkflowDefinition } from "@pdmux/core";
  import ShieldCheckIcon from "@lucide/svelte/icons/shield-check";
  import RouteIcon from "@lucide/svelte/icons/route";
  import XIcon from "@lucide/svelte/icons/x";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import StatusChip from "#lib/components/status-chip.svelte";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { runStatusLabel, workflowError } from "../wording";
  import type { TraceView, WorkflowRunView } from "../types";
  import { pauseAtEnd } from "../self-pause";
  import { formatFlowDateTime } from "../time";
  import { branchChoices, endSentence, failureSentence, hasPremise, nodeNameOf, noteSentence, placeholderSentence, refusedInputs, traceFieldLabel, unfilledFirst, traceRequestFrom, unfilledNotes, unfilledSentence, visitBranchText, visitInputs, visitTitle, type GivenRow } from "../trace-view";
  import StepStatus from "./step-status.svelte";
  import TraceIssue from "./trace-issue.svelte";

  let {
    workflowId,
    definition,
    source,
    dirty,
    placement,
    onClose,
    onResult,
  }: {
    workflowId: string;
    definition: WorkflowDefinition;
    /** Keep calls intact in the request. The picker and trace read the expanded steps. */
    source?: WorkflowDefinition;
    dirty: boolean;
    placement: "side" | "bottom";
    onClose: () => void;
    /** The answer, for the canvas to draw the path with; null when there is none (a new trace, or closed). */
    onResult: (result: TraceView | null) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.trace);

  let runs = $state<WorkflowRunView[] | null>(null);
  let runId = $state("none");
  /** The option that means "no branch given": a select item has no empty value. */
  const ORDINARY = "~ordinary";
  let rows = $state<GivenRow[]>([]);
  let triggerText = $state("");
  let inputsText = $state("");
  let subject = $state("");
  let tracedIssue = $state.raw<{ key: string; workflowId: string } | null>(null);
  let subjectRevision = 0;
  let subjectUrl = $state("");
  let patterns = $state(false);
  let nextKey = 0;
  let busy = $state(false);
  let failure = $state<string | null>(null);
  let result = $state<TraceView | null>(null);
  const pauses = $derived(result ? pauseAtEnd(definition, result.end.kind, copy) : null);
  let open = $state(new Set<string>());

  const requestParsed = $derived(traceRequestFrom({ definition: source ?? definition, runId, rows, triggerText, inputsText, subject, subjectUrl, patterns }));
  const badWhy = $derived(requestParsed.ok ? null : requestParsed.why);
  const nameOf = (id: string | null): string => nodeNameOf(definition, id, copy);
  /** The steps a person can give an output for: every step of the draft except a clean-up's entry, which has none to give. */
  const steps = $derived(definition.nodes.map((node) => ({ id: node.id, name: nodeNameOf(definition, node.id, copy) })));

  function addRow(): void {
    rows = [...rows, { key: nextKey++, nodeId: "", branch: "", outputText: "" }];
  }
  function removeRow(key: number): void {
    rows = rows.filter((row) => row.key !== key);
  }
  function setRow(key: number, change: Partial<GivenRow>): void {
    rows = rows.map((row) => (row.key === key ? { ...row, ...change } : row));
  }
  const unfilled = $derived(result ? unfilledFirst(result) : []);
  const unfilledSaid = $derived(unfilledNotes(unfilled, copy));

  onMount(() => {
    // The run list's default: runs that only checked are left out here as on the runs page.
    void workflowsApi.runs(workflowId, 30).then((page) => (runs = page.runs), () => (runs = []));
  });

  function subjectChanged(): void {
    subjectRevision++;
    tracedIssue = null;
    failure = null;
    if (result) {
      result = null;
      onResult(null);
    }
  }

  async function trace(): Promise<void> {
    if (busy || !requestParsed.ok) return;
    busy = true;
    failure = null;
    const revision = subjectRevision;
    const { request } = requestParsed;
    const id = workflowId;
    tracedIssue = request.subject ? { key: request.subject, workflowId: id } : null;
    try {
      const answer = await workflowsApi.trace(id, request);
      if (revision !== subjectRevision || id !== workflowId) return;
      result = answer;
      open = new Set();
      onResult(result);
    } catch (error) {
      if (revision !== subjectRevision || id !== workflowId) return;
      failure = refusedInputs(error, copy) ?? (workflowError(error, copy) || words.failed);
      result = null;
      onResult(null);
    } finally {
      busy = false;
    }
  }

  function runLabel(run: WorkflowRunView): string {
    return `${formatFlowDateTime(run.createdAt, i18n.locale)} · v${run.version} · ${runStatusLabel(run.status, copy)}`;
  }

  function toggle(key: string): void {
    const next = new Set(open);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    open = next;
  }

  const chosenLabel = $derived.by(() => {
    if (runId === "none") return words.pickNone;
    const run = runs?.find((candidate) => candidate.id === runId);
    return run ? runLabel(run) : runId;
  });
</script>

<aside
  class={["bg-background flex min-h-0 shrink-0 flex-col", placement === "side" ? "w-[420px] max-w-[60%] border-l" : "h-[62dvh] max-h-[calc(100%-8rem)] w-full border-t"]}
  aria-labelledby="workflow-trace-title"
  data-testid="workflow-trace-panel"
  data-placement={placement}
>
  <header class="border-line-soft flex h-11 shrink-0 items-center gap-2 border-b pr-1 pl-4 pointer-coarse:h-12">
    <RouteIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    <h2 id="workflow-trace-title" class="min-w-0 flex-1 truncate text-sm font-medium">{words.title}</h2>
    <Button variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={words.close} title={words.close} onclick={onClose} data-testid="workflow-trace-close">
      <XIcon class="size-4" aria-hidden="true" />
    </Button>
  </header>
  <div class="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4" data-testid="workflow-trace-body">
    <p class="bg-surface text-foreground flex items-start gap-2 rounded-md border p-3 text-xs" role="note" data-testid="workflow-trace-banner">
      <ShieldCheckIcon class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span>{words.banner}</span>
    </p>
    {#if definition.concurrency?.group && definition.concurrency.mode}
      <p class="text-muted-foreground text-xs break-words" data-testid="workflow-trace-group">{fmt(words.lockGroup[definition.concurrency.mode], { group: definition.concurrency.group })}</p>
    {/if}

    <div class="grid gap-1">
      <div class="flex items-center gap-1"><Label for="workflow-trace-run" class="text-xs font-normal">{words.pickLabel}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words.pickLabel} text={words.pickHint} descriptionId="workflow-trace-run-help" /></span></div>
      <Select.Root type="single" value={runId} onValueChange={(next) => (runId = next)}>
        <Select.Trigger id="workflow-trace-run" class="tap-target w-full" aria-describedby="workflow-trace-run-help" data-testid="workflow-trace-run">
          <span class="truncate">{chosenLabel}</span>
        </Select.Trigger>
        <Select.Content>
          <Select.Item value="none">{words.pickNone}</Select.Item>
          {#each runs ?? [] as run (run.id)}<Select.Item value={run.id}>{runLabel(run)}</Select.Item>{/each}
        </Select.Content>
      </Select.Root>
      {#if runs && runs.length === 0}<p class="text-muted-foreground text-xs">{words.pickEmpty}</p>{/if}
    </div>

    <div class="grid gap-2" role="group" aria-labelledby="workflow-trace-outputs-label" aria-describedby="workflow-trace-outputs-help" data-testid="workflow-trace-outputs">
      <div class="flex items-center gap-1">
        <span class="text-xs font-normal" id="workflow-trace-outputs-label">{words.outputsLabel}</span>
        <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words.outputsLabel} text={words.outputsHint} descriptionId="workflow-trace-outputs-help" /></span>
      </div>
      {#if badWhy === "outputs"}<p class="text-status-danger text-xs" data-testid="workflow-trace-outputs-note">{words.outputsBad}</p>{/if}
      {#each rows as row, index (row.key)}
        {@const choices = row.nodeId === "" ? [] : branchChoices(definition, row.nodeId, copy, i18n.locale)}
        <div class="grid gap-1.5 rounded-md border p-2" role="group" aria-labelledby="workflow-trace-outputs-label" data-testid="workflow-trace-output-row" data-node-id={row.nodeId}>
          <div class="grid gap-1">
            <Label for={`workflow-trace-node-${row.key}`} class="text-xs font-normal">{words.outputNode}</Label>
            <Select.Root type="single" value={row.nodeId} onValueChange={(next) => setRow(row.key, { nodeId: next, branch: "" })}>
              <Select.Trigger id={`workflow-trace-node-${row.key}`} class="tap-target w-full" data-testid="workflow-trace-output-node">
                <span class="truncate">{row.nodeId === "" ? words.outputNodePick : nameOf(row.nodeId)}</span>
              </Select.Trigger>
              <Select.Content>
                {#each steps as step (step.id)}<Select.Item value={step.id}>{step.name}</Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          </div>
          <div class="grid gap-1">
            <Label for={`workflow-trace-branch-${row.key}`} class="text-xs font-normal">{words.outputBranch}</Label>
            <Select.Root type="single" value={row.branch === "" ? ORDINARY : row.branch} onValueChange={(next) => setRow(row.key, { branch: next === ORDINARY ? "" : next })} disabled={row.nodeId === ""}>
              <Select.Trigger id={`workflow-trace-branch-${row.key}`} class="tap-target w-full" data-testid="workflow-trace-output-branch">
                <span class="truncate">{row.branch === "" ? words.outputBranchNone : (choices.find((choice) => choice.value === row.branch)?.label ?? row.branch)}</span>
              </Select.Trigger>
              <Select.Content>
                <Select.Item value={ORDINARY}>{words.outputBranchNone}</Select.Item>
                {#each choices as choice (choice.value)}<Select.Item value={choice.value}>{choice.label}</Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          </div>
          <div class="grid gap-1">
            <Label for={`workflow-trace-json-${row.key}`} class="text-xs font-normal">{words.outputJson}</Label>
            <Textarea
              id={`workflow-trace-json-${row.key}`}
              class="min-h-16 font-mono text-xs"
              rows={2}
              spellcheck={false}
              autocapitalize="none"
              autocomplete="off"
              placeholder={'{"exitCode": 2}'}
              value={row.outputText}
              oninput={(event) => setRow(row.key, { outputText: event.currentTarget.value })}
              data-testid="workflow-trace-output-json"
            />
          </div>
          <Button variant="ghost" size="sm" class="tap-area justify-self-start pointer-coarse:h-11" onclick={() => removeRow(row.key)} data-testid="workflow-trace-output-remove" aria-label={`${words.outputsRemove} (${index + 1})`}>
            <XIcon class="size-4" aria-hidden="true" />
            {words.outputsRemove}
          </Button>
        </div>
      {/each}
      <Button variant="outline" size="sm" class="tap-area justify-self-start pointer-coarse:h-11" onclick={addRow} data-testid="workflow-trace-output-add">
        <PlusIcon class="size-4" aria-hidden="true" />
        {words.outputsAdd}
      </Button>
    </div>

    <div class="grid gap-1" data-testid="workflow-trace-trigger">
      <div class="flex items-center gap-1"><Label for="workflow-trace-trigger-json" class="text-xs font-normal">{words.triggerLabel}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words.triggerLabel} text={words.triggerHint} descriptionId="workflow-trace-trigger-json-help" /></span></div>
      <Textarea id="workflow-trace-trigger-json" class="min-h-16 font-mono text-xs" rows={2} spellcheck={false} autocapitalize="none" autocomplete="off" placeholder={'{"body": {"ref": "main"}}'} value={triggerText} oninput={(event) => (triggerText = event.currentTarget.value)} aria-invalid={badWhy === "trigger"} aria-describedby={["workflow-trace-trigger-json-help", badWhy === "trigger" && "workflow-trace-trigger-note"].filter(Boolean).join(" ")} data-testid="workflow-trace-trigger-json" />
      {#if badWhy === "trigger"}<p id="workflow-trace-trigger-note" class="text-status-danger text-xs" data-testid="workflow-trace-trigger-note">{words.triggerBad}</p>{/if}
    </div>

    <div class="grid gap-1" data-testid="workflow-trace-inputs">
      <Label for="workflow-trace-inputs-json" class="text-xs font-normal">{words.inputsLabel}</Label>
      <Textarea id="workflow-trace-inputs-json" class="min-h-16 font-mono text-xs" rows={2} spellcheck={false} autocapitalize="none" autocomplete="off" placeholder={'{"target": "web"}'} value={inputsText} oninput={(event) => (inputsText = event.currentTarget.value)} aria-invalid={badWhy === "inputs"} aria-describedby="workflow-trace-inputs-note" data-testid="workflow-trace-inputs-json" />
      <p class={["text-xs", badWhy === "inputs" ? "text-status-danger" : "text-muted-foreground"]} id="workflow-trace-inputs-note" data-testid="workflow-trace-inputs-note">{badWhy === "inputs" ? words.inputsBad : words.inputsHint}</p>
    </div>
    <div class="grid gap-3" role="group" aria-describedby="workflow-trace-subject-empty" aria-label={words.subjectGroup} data-testid="workflow-trace-subject">
      <div class="grid gap-1">
        <Label for="workflow-trace-subject-text" class="text-xs font-normal">{words.subjectLabel}</Label>
        <Input id="workflow-trace-subject-text" class="tap-target" autocapitalize="none" autocomplete="off" placeholder="OPS-123" bind:value={subject} oninput={subjectChanged} aria-invalid={badWhy === "subject" || undefined} aria-describedby="workflow-trace-subject-rule" data-testid="workflow-trace-subject-text" />
        <p id="workflow-trace-subject-rule" class={["text-xs", badWhy === "subject" ? "text-status-danger" : "text-muted-foreground"]} data-testid="workflow-trace-subject-rule">{fmt(copy.sheet.constraintText, { max: RUN_SUBJECT_KEY_MAX })}</p>
      </div>
      <div class="grid gap-1">
        <Label for="workflow-trace-subject-url" class="text-xs font-normal">{words.subjectUrlLabel}</Label>
        <Input id="workflow-trace-subject-url" class="tap-target" type="url" inputmode="url" autocapitalize="none" autocomplete="off" spellcheck={false} placeholder="https://tracker.example/OPS-123" bind:value={subjectUrl} aria-invalid={badWhy === "subjectUrl" || undefined} aria-describedby="workflow-trace-subject-url-rule" data-testid="workflow-trace-subject-url" />
        <p id="workflow-trace-subject-url-rule" class={["text-xs", badWhy === "subjectUrl" ? "text-status-danger" : "text-muted-foreground"]} data-testid="workflow-trace-subject-url-rule">{fmt(words.subjectUrlRule, { max: RUN_SUBJECT_URL_MAX.toLocaleString(i18n.locale) })}</p>
      </div>
      <p id="workflow-trace-subject-empty" class="text-muted-foreground text-xs">{words.subjectEmpty}</p>
    </div>
    <div class="grid gap-1" data-testid="workflow-trace-patterns">
      <Label class="flex min-h-8 w-fit items-center gap-2 text-xs font-normal">
        <Switch class="tap-area" checked={patterns} onCheckedChange={(checked) => (patterns = checked)} data-testid="workflow-trace-patterns-switch" />
        {words.patternsLabel}
      </Label>
      <p class="text-muted-foreground text-xs">{words.patternsHint}</p>
    </div>
    {#if badWhy === "size"}<p class="text-status-danger text-xs" role="alert" data-testid="workflow-trace-size-bad">{words.sizeBad}</p>{/if}

    <div class="flex flex-wrap items-center gap-2">
      <Button variant="default" class="tap-area pointer-coarse:h-11" disabled={busy || !requestParsed.ok} onclick={trace} data-testid="workflow-trace-run-button">
        {busy ? words.running : result ? words.again : words.run}
      </Button>
      {#if dirty}<span class="text-muted-foreground text-xs" data-testid="workflow-trace-dirty">{words.dirtyNote}</span>{/if}
    </div>

    {#if failure}<p class="text-status-danger text-xs" role="alert" data-testid="workflow-trace-failure">{failure}</p>{/if}
    {#if tracedIssue && tracedIssue.workflowId === workflowId}
      {#key tracedIssue}
        <TraceIssue {workflowId} issueKey={tracedIssue.key} {definition} />
      {/key}
    {/if}

    {#if result}
      <section class="grid gap-2" aria-labelledby="workflow-trace-unfilled-title" data-testid="workflow-trace-unfilled" data-count={unfilled.length}>
        <div class="flex min-w-0 items-center gap-1">
          <h3 id="workflow-trace-unfilled-title" class="text-sm font-medium">{words.unfilledTitle}</h3>
          {#if unfilledSaid.help}<span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words.unfilledTitle} text={unfilledSaid.help} /></span>{/if}
        </div>
        {#if unfilled.length === 0}
          <p class="text-muted-foreground text-xs">{words.unfilledNone}</p>
        {:else}
          {#if unfilledSaid.fails}<p class="text-muted-foreground text-xs" data-testid="workflow-trace-unfilled-note">{unfilledSaid.fails}</p>{/if}
          <ul class="grid gap-1.5">
            {#each unfilled as item, index (index)}
              <li class={["grid gap-0.5 rounded-md border p-2", item.fails ? "border-status-danger/40" : ""]} data-testid="workflow-trace-unfilled-item" data-node-id={item.nodeId} data-field={item.field} data-fails={item.fails}>
                <span class="text-xs font-medium" data-testid="workflow-trace-unfilled-name">{nameOf(item.nodeId)}{item.pass > 0 ? ` · ${fmt(words.pass, { pass: item.pass })}` : ""} · <span title={item.field}>{traceFieldLabel(definition.nodes.find((node) => node.id === item.nodeId)?.type ?? "", item.field, copy)}</span></span>
                <code class={["font-mono text-xs break-all", item.fails ? "text-status-danger" : "text-muted-foreground"]}>{item.expression}</code>
                <span class="text-muted-foreground text-xs">{item.fails ? fmt(words.failsHere, { why: unfilledSentence(item, copy) }) : unfilledSentence(item, copy)}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="grid gap-2" aria-labelledby="workflow-trace-path-title" data-testid="workflow-trace-path">
        <div class="flex items-center justify-between gap-2">
          <div class="flex min-w-0 items-center gap-1">
            <h3 id="workflow-trace-path-title" class="text-sm font-medium">{words.visitsTitle}</h3>
            <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words.visitsTitle} text={hasPremise(result) ? [words.premise, words.cannot] : words.cannot} /></span>
          </div>
          <span class="text-muted-foreground text-xs">{fmt(words.visitsCount, { count: result.visits.length })}</span>
        </div>
        <p class="text-xs" data-testid="workflow-trace-end" data-kind={result.end.kind}>{endSentence(result, copy, nameOf)}</p>
        {#if pauses}<p class="text-muted-foreground text-xs break-words" data-testid="workflow-trace-pauses">{pauses}</p>{/if}
        {#if result.end.kind === "too-large"}<p class="text-muted-foreground text-xs">{words.tooLargeHint}</p>{/if}
        {#if result.cleanup === "ran"}<p class="text-muted-foreground text-xs" data-testid="workflow-trace-cleanup">{result.end.kind === "handed-over" ? words.cleanupHandedOver : words.cleanupRan}</p>{/if}
        <ol class="grid gap-2" aria-label={words.pathLabel}>
          {#each result.visits as visit (visit.index)}
            <li class="grid gap-1.5 rounded-md border p-2" data-testid="workflow-trace-visit" data-node-id={visit.nodeId} data-pass={visit.pass} data-source={visit.source}>
              <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                <span class="text-muted-foreground text-xs tabular-nums">{visit.index + 1}</span>
                <span class="min-w-0 flex-1 truncate text-xs font-medium" title={visitTitle(visit, copy)}>{visitTitle(visit, copy)}</span>
                {#if visit.pass > 0}<span class="text-muted-foreground text-xs">{fmt(words.pass, { pass: visit.pass })}</span>{/if}
                {#if visit.cleanup}<span class="text-muted-foreground text-xs">{words.cleanup}</span>{/if}
                <StepStatus status={visit.status} compact />
                <StatusChip kind={visit.source === "assumed" ? "warning" : "idle"}>{words.source[visit.source]}</StatusChip>
              </div>
              <p class="text-muted-foreground text-xs">{visitBranchText(definition, visit, copy, i18n.locale)}</p>
              {#if visit.code}<p class="text-status-danger text-xs break-words">{fmt(words.failsHere, { why: failureSentence(visit, copy) })}</p>{/if}
              {#each visitInputs(visit, copy) as input, index (index)}
                {@const key = `${visit.index}:${input.field}:${index}`}
                <div class="grid min-w-0 gap-0.5" data-testid="workflow-trace-input" data-field={input.field}>
                  <span class="text-muted-foreground text-2xs wrap-anywhere" title={input.field}>{traceFieldLabel(visit.type, input.field, copy)}</span>
                  <pre class="bg-surface-recess m-0 max-h-60 overflow-auto rounded px-2 py-1 font-mono text-xs wrap-anywhere whitespace-pre-wrap" data-kind={input.kind}>{input.kind === "placeholder" ? placeholderSentence(input, copy, nameOf) : open.has(key) || !input.cut ? input.value : `${input.shown}…`}</pre>
                  {#if input.cut}
                    <Button variant="link" size="xs" class="h-auto justify-start p-0 text-xs pointer-coarse:min-h-11" onclick={() => toggle(key)} data-testid="workflow-trace-fold">
                      {open.has(key) ? words.fold : fmt(words.showAll, { count: input.total })}
                    </Button>
                  {/if}
                  {#if input.truncated}<span class="text-muted-foreground text-2xs">{fmt(words.cut, { count: TRACE_LIMITS.fieldChars })}</span>{/if}
                </div>
              {/each}
            </li>
          {/each}
        </ol>
      </section>

      {#if result.notes.length > 0}
        <section class="grid gap-1" data-testid="workflow-trace-notes">
          <h3 class="text-sm font-medium">{words.notes}</h3>
          <ul class="text-muted-foreground grid gap-1 text-xs">
            {#each result.notes as note, index (index)}<li>{noteSentence(note, copy, nameOf)}</li>{/each}
          </ul>
        </section>
      {/if}
      <p class="text-muted-foreground text-xs">{fmt(words.limits, { count: result.limits.visits })}</p>
    {/if}
  </div>
</aside>
