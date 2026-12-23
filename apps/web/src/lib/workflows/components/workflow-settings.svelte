<script lang="ts">
  /**
   * The workflow's own settings: name, inputs, which hosts it may use, limits and the
   * two safety switches. They are part of the draft (Save keeps them, the guard warns
   * about them) — except "on", which is not part of a definition and is saved at once,
   * and the webhook URL, which the server makes and shows once.
   *
   * Default branches are rows here, not lines on the canvas: where a step goes on a branch it
   * draws no line for. A row names every step or one kind, a branch and a target.
   */
  import { WORKFLOW_INPUT_TYPES, WORKFLOW_ON_CANCEL, type WorkflowDefinition, type WorkflowInput, type WorkflowInputType } from "@pdmux/core";
  import CopyIcon from "@lucide/svelte/icons/copy";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import XIcon from "@lucide/svelte/icons/x";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import BypassSetting from "./bypass-setting.svelte";
  import ConcurrencySettings from "./concurrency-settings.svelte";
  import IssueSettings from "./issue-settings.svelte";
  import PauseSettings from "./pause-settings.svelte";
  import { workflowsApi } from "../api";
  import type { WorkflowEditor } from "../editor-state.svelte";
  import { clearedDefault, offersEmptyDefault, withEmptyDefault, withRequired } from "../empty-input";
  import { ANY_SCOPE, defaultBranches, defaultBranchLabel, defaultRows, defaultScopes, defaultTargets, newDefaultRow, withDefaultRows, type DefaultRow } from "../defaults";
  import { issueText, nodeTitle, tagsOf, typeLabel, type ScopedHost } from "../node-form";
  import type { WebhookCredentials, WorkflowDetail } from "../types";
  import { setAutoLayout } from "../graph";
  import { workflowError } from "../wording";

  let {
    editor,
    detail,
    hosts,
    editable,
    canManage,
    withheld,
    onEnabledChange,
  }: {
    editor: WorkflowEditor;
    detail: WorkflowDetail;
    hosts: readonly ScopedHost[];
    editable: boolean;
    /** The reader is a pdmux administrator, who alone turns bypass on or a webhook's approval off. The server checks it on every save. */
    canManage: boolean;
    /** Fields the API leaves out for this reader (`share-access.ts`): a team's reader is not shown the owner's hosts as unticked. */
    withheld?: readonly string[];
    onEnabledChange: (enabled: boolean) => Promise<void>;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const draft = $derived(editor.draft);
  const webhookDraft = $derived(draft.nodes.some((node) => node.type === "trigger.webhook"));
  let credentials = $state<WebhookCredentials | null>(null);
  let rotating = $state(false);
  let toggling = $state(false);

  function set(patch: Partial<WorkflowDefinition>, remove: (keyof WorkflowDefinition)[] = []): void {
    if (!editable) return;
    const next: WorkflowDefinition = { ...draft, ...patch };
    for (const key of remove) delete next[key];
    editor.apply(next);
  }

  function problemsAt(prefix: string): string[] {
    return editor.issues.filter((issue) => issue.path === prefix || issue.path.startsWith(`${prefix}.`) || issue.path.startsWith(`${prefix}[`)).map((issue) => issueText(issue, copy));
  }

  function setInput(index: number, next: WorkflowInput): void {
    set({ inputs: draft.inputs.map((input, at) => (at === index ? next : input)) });
  }

  function patchInput(index: number, change: (input: WorkflowInput) => WorkflowInput): void {
    const input = draft.inputs[index];
    if (input) setInput(index, change({ ...input }));
  }

  function addInput(): void {
    const taken = new Set(draft.inputs.map((input) => input.key));
    let n = draft.inputs.length + 1;
    while (taken.has(`input${n}`)) n++;
    set({ inputs: [...draft.inputs, { key: `input${n}`, label: fmt(copy.settings.newInputLabel, { number: n }), type: "string" }] });
  }

  /** Inputs whose default was empty text before something was typed over it: clearing the field gives that back. */
  const wasEmptyText = new Set<string>();

  const booleanDefaults = $derived([
    { value: "unset", label: copy.settings.inputUnset },
    { value: "true", label: copy.run.yes },
    { value: "false", label: copy.run.no },
  ]);

  function setDefault(index: number, raw: string): void {
    patchInput(index, (input) => {
      if (input.default === "" && raw !== "") wasEmptyText.add(input.key);
      if (raw === "") return clearedDefault(input, wasEmptyText.has(input.key));
      if (input.type === "number") input.default = Number.isFinite(Number(raw)) ? Number(raw) : raw;
      else if (input.type === "boolean") input.default = raw === "true";
      else input.default = raw;
      return input;
    });
  }

  function setType(index: number, type: WorkflowInputType): void {
    patchInput(index, (input) => {
      const next: WorkflowInput = { key: input.key, label: input.label, type, ...(input.required ? { required: true } : {}) };
      if (type === "select") next.options = input.options ?? [];
      return next;
    });
  }

  function toggleHost(id: string, on: boolean): void {
    const current = draft.hostScope?.hostIds ?? [];
    const hostIds = on ? [...new Set([...current, id])] : current.filter((value) => value !== id);
    setScope({ ...draft.hostScope, hostIds });
  }

  function setScope(scope: NonNullable<WorkflowDefinition["hostScope"]>): void {
    const clean = { ...(scope.hostIds?.length ? { hostIds: scope.hostIds } : {}), ...(scope.tags?.length ? { tags: scope.tags } : {}) };
    if (Object.keys(clean).length === 0) set({}, ["hostScope"]);
    else set({ hostScope: clean });
  }

  const rows = $derived(defaultRows(draft.defaults));
  const scopes = $derived(defaultScopes(draft));
  const targets = $derived(defaultTargets(draft));
  const nextRow = $derived(newDefaultRow(draft));

  function scopeLabel(scope: string): string {
    return scope === ANY_SCOPE ? copy.settings.defaultScopeAny : typeLabel(scope, copy);
  }

  /** A branch in words: an outcome by its label, an approval's answer by its label when one step of the kind names it. */
  function branchLabel(scope: string, branch: string): string {
    return defaultBranchLabel(draft, scope, branch, copy, i18n.locale);
  }

  function targetLabel(id: string): string {
    const node = draft.nodes.find((candidate) => candidate.id === id);
    return node ? nodeTitle(node, copy) : id;
  }

  /** The branches a row may take: its own, and those no other row of its scope names yet. */
  function branchesFor(index: number, scope: string): string[] {
    const used = new Set(rows.filter((row, at) => at !== index && row.scope === scope).map((row) => row.branch));
    return defaultBranches(draft, scope).filter((branch) => !used.has(branch));
  }

  function setRow(index: number, patch: Partial<DefaultRow>): void {
    const next = rows.map((row, at) => (at === index ? { ...row, ...patch } : row));
    const changed = next[index];
    // A new scope may not offer the branch: take its first free one.
    if (changed && patch.scope !== undefined && !branchesFor(index, changed.scope).includes(changed.branch)) changed.branch = branchesFor(index, changed.scope)[0] ?? "failure";
    set(withDefaultRows(draft, next));
  }

  async function toggleEnabled(enabled: boolean): Promise<void> {
    toggling = true;
    try {
      await onEnabledChange(enabled);
    } finally {
      toggling = false;
    }
  }

  async function rotate(): Promise<void> {
    rotating = true;
    try {
      credentials = await workflowsApi.rotateWebhook(detail.id);
    } catch (cause) {
      toast.error(workflowError(cause, copy));
    } finally {
      rotating = false;
    }
  }

  async function copyText(value: string): Promise<void> {
    await navigator.clipboard?.writeText(value);
  }
</script>

{#snippet problemList(messages: string[])}
  {#each messages as message, index (index)}<p class="text-status-danger text-xs" data-testid="workflow-settings-problem">{message}</p>{/each}
{/snippet}

<div class="grid max-w-3xl gap-6 pb-6" data-testid="workflow-settings">
  <p class="text-muted-foreground text-sm">{copy.settings.draftHint}</p>

  <section class="grid gap-4">
    <h2 class="text-sm font-medium">{copy.settings.general}</h2>
    <div class="flex items-center justify-between gap-4 rounded-md border p-3">
      <div class="flex min-w-0 items-center gap-1">
        <Label for="workflow-enabled">{copy.settings.enabled}</Label>
        <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.settings.enabled} text={copy.settings.enabledHelp} descriptionId="workflow-enabled-help" /></span>
      </div>
      <Switch id="workflow-enabled" class="tap-area" aria-describedby="workflow-enabled-help" checked={detail.enabled} disabled={!editable || toggling} onCheckedChange={toggleEnabled} data-testid="workflow-settings-enabled" />
    </div>
    <div class="grid gap-1.5">
      <Label for="workflow-name">{copy.settings.name} *</Label>
      <Input id="workflow-name" value={draft.name} disabled={!editable} oninput={(event) => set({ name: event.currentTarget.value })} data-testid="workflow-settings-name" />
      {@render problemList(problemsAt("name"))}
    </div>
    <div class="grid gap-1.5">
      <Label for="workflow-description">{copy.settings.description}</Label>
      <Textarea id="workflow-description" rows={2} value={draft.description ?? ""} disabled={!editable} oninput={(event) => (event.currentTarget.value === "" ? set({}, ["description"]) : set({ description: event.currentTarget.value }))} />
      {@render problemList(problemsAt("description"))}
    </div>
  </section>

  <IssueSettings {editor} {editable} />

  <section class="grid gap-3 border-t pt-6" data-testid="workflow-settings-inputs">
    <div>
      <div class="flex min-w-0 items-center gap-1">
        <h2 class="min-w-0 truncate text-sm font-medium">{copy.settings.inputs}</h2>
        <InfoHint label={copy.settings.inputs} text={copy.settings.inputsHelp} />
      </div>
      <p class="text-muted-foreground text-xs">{copy.settings.inputsFormat}</p>
    </div>
    {#if draft.inputs.length === 0}<p class="text-muted-foreground text-sm">{copy.settings.noInputs}</p>{/if}
    {#each draft.inputs as input, index (index)}
      <div class="grid gap-2 rounded-md border p-3" data-testid="workflow-input-row">
        <div class="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)]">
          <div class="grid gap-1">
            <Label for={`input-key-${index}`}>{copy.settings.inputKey}</Label>
            <Input id={`input-key-${index}`} class="font-mono text-xs" value={input.key} disabled={!editable} oninput={(event) => patchInput(index, (current) => ({ ...current, key: event.currentTarget.value }))} />
          </div>
          <div class="grid gap-1">
            <Label for={`input-label-${index}`}>{copy.settings.inputLabel}</Label>
            <Input id={`input-label-${index}`} value={input.label} disabled={!editable} oninput={(event) => patchInput(index, (current) => ({ ...current, label: event.currentTarget.value }))} />
          </div>
          <div class="grid gap-1">
            <Label for={`input-type-${index}`}>{copy.settings.inputType}</Label>
            <Select.Root type="single" value={input.type} disabled={!editable} onValueChange={(type) => setType(index, type as WorkflowInputType)}>
              <Select.Trigger id={`input-type-${index}`} class="w-full">{copy.settings.inputTypes[input.type]}</Select.Trigger>
              <Select.Content>
                {#each WORKFLOW_INPUT_TYPES as type (type)}<Select.Item value={type}>{copy.settings.inputTypes[type]}</Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          </div>
        </div>
        <div class="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
          <div class="grid gap-1">
            <Label for={`input-default-${index}`}>{input.type === "select" ? copy.settings.inputOptions : copy.settings.inputDefault}</Label>
            {#if input.type === "select"}
              <Input id={`input-default-${index}`} value={(input.options ?? []).join(", ")} disabled={!editable} onchange={(event) => patchInput(index, (current) => ({ ...current, options: tagsOf(event.currentTarget.value) }))} />
            {:else if input.type === "boolean"}
              {@const selected = input.default === undefined ? "unset" : String(input.default)}
              {@const selectedLabel = booleanDefaults.find((option) => option.value === selected)?.label ?? copy.settings.inputUnset}
              <Select.Root type="single" value={selected} disabled={!editable} onValueChange={(value) => setDefault(index, value === "unset" ? "" : value)}>
                <Select.Trigger id={`input-default-${index}`} title={selectedLabel} class="tap-target min-w-0 w-full"><SelectName text={selectedLabel} /></Select.Trigger>
                <Select.Content>
                  {#each booleanDefaults as option (option.value)}<Select.Item value={option.value}><SelectName text={option.label} wrap /></Select.Item>{/each}
                </Select.Content>
              </Select.Root>
            {:else}
              <Input id={`input-default-${index}`} value={input.default === undefined ? "" : String(input.default)} disabled={!editable} oninput={(event) => setDefault(index, event.currentTarget.value)} />
            {/if}
            {#if offersEmptyDefault(input)}
              <Label class="flex min-h-8 w-fit items-center gap-2 font-normal">
                <Switch class="tap-area" checked={input.default === ""} disabled={!editable} onCheckedChange={(checked) => { wasEmptyText.delete(input.key); patchInput(index, (current) => withEmptyDefault(current, checked)); }} data-testid="workflow-input-empty" />
                {copy.settings.inputEmptyDefault}
              </Label>
            {/if}
          </div>
          <Label class="flex h-8 items-center gap-2 font-normal">
            <Switch class="tap-area" checked={input.required === true} disabled={!editable} onCheckedChange={(checked) => patchInput(index, (current) => withRequired(current, checked))} />
            {copy.settings.inputRequired}
          </Label>
          {#if editable}
            <Button variant="ghost" size="icon-sm" class="pointer-coarse:size-11" aria-label={fmt(copy.settings.removeInput, { key: input.key })} onclick={() => set({ inputs: draft.inputs.filter((_, at) => at !== index) })}>
              <XIcon class="size-4" aria-hidden="true" />
            </Button>
          {/if}
        </div>
        {@render problemList(problemsAt(`inputs[${index}]`))}
      </div>
    {/each}
    {#if editable}
      <Button variant="outline" size="sm" class="w-fit" onclick={addInput} data-testid="workflow-input-add"><PlusIcon class="size-4" aria-hidden="true" />{copy.settings.addInput}</Button>
    {/if}
    {@render problemList(editor.issues.filter((issue) => issue.path === "inputs").map((issue) => issueText(issue, copy)))}
  </section>

  <section class="grid gap-3 border-t pt-6">
    <div>
      <div class="flex min-w-0 items-center gap-1">
        <h2 class="min-w-0 truncate text-sm font-medium">{copy.settings.scope}</h2>
        <InfoHint label={copy.settings.scope} text={copy.settings.scopeHelp} />
      </div>
      <p class="text-muted-foreground text-xs">{copy.settings.scopeEmpty}</p>
    </div>
    {#if !withheld?.includes("hostIds")}
      <div class="grid max-h-48 gap-1 overflow-y-auto rounded-md border p-2" data-testid="workflow-settings-hosts">
        {#each hosts as host (host.id)}
          <Label class="flex items-center gap-2 font-normal">
            <Checkbox checked={draft.hostScope?.hostIds?.includes(host.id) ?? false} disabled={!editable} onCheckedChange={(checked) => toggleHost(host.id, checked === true)} />
            <span class="truncate">{host.label}</span>
          </Label>
        {/each}
      </div>
    {/if}
    <div class="grid gap-1.5">
      <Label for="workflow-scope-tags">{copy.settings.scopeTags}</Label>
      <Input id="workflow-scope-tags" value={(draft.hostScope?.tags ?? []).join(", ")} disabled={!editable} onchange={(event) => setScope({ ...draft.hostScope, tags: tagsOf(event.currentTarget.value) })} />
      <p class="text-muted-foreground text-xs">{copy.sheet.commaSeparated}</p>
    </div>
    {@render problemList(problemsAt("hostScope"))}
  </section>

  <section class="grid gap-3 border-t pt-6" data-testid="workflow-settings-defaults">
    <div class="flex min-w-0 items-center gap-1">
      <h2 class="min-w-0 truncate text-sm font-medium">{copy.settings.defaults}</h2>
      <InfoHint label={copy.settings.defaults} text={copy.settings.defaultsHelp} />
    </div>
    {#if rows.length === 0}<p class="text-muted-foreground text-sm">{copy.settings.defaultsNone}</p>{/if}
    {#each rows as row, index (`${row.scope}:${row.branch}:${index}`)}
      <div class="grid gap-2 rounded-md border p-3" data-testid="workflow-default-row" data-scope={row.scope} data-branch={row.branch} data-target={row.target}>
        <div class="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)_auto]">
          <div class="grid gap-1">
            <Label for={`default-scope-${index}`}>{copy.settings.defaultScope}</Label>
            <Select.Root type="single" value={row.scope} disabled={!editable} onValueChange={(scope) => setRow(index, { scope })}>
              <Select.Trigger id={`default-scope-${index}`} class="tap-target w-full" data-testid="workflow-default-scope">{scopeLabel(row.scope)}</Select.Trigger>
              <Select.Content>
                {#each scopes as scope (scope)}<Select.Item value={scope}>{scopeLabel(scope)}</Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          </div>
          <div class="grid gap-1">
            <Label for={`default-branch-${index}`}>{copy.settings.defaultBranch}</Label>
            <Select.Root type="single" value={row.branch} disabled={!editable} onValueChange={(branch) => setRow(index, { branch })}>
              <Select.Trigger id={`default-branch-${index}`} class="min-w-0 tap-target w-full" data-testid="workflow-default-branch" title={branchLabel(row.scope, row.branch)}><SelectName text={branchLabel(row.scope, row.branch)} /></Select.Trigger>
              <Select.Content>
                {#each branchesFor(index, row.scope) as branch (branch)}<Select.Item value={branch}><SelectName text={branchLabel(row.scope, branch)} wrap /></Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          </div>
          <div class="grid gap-1">
            <Label for={`default-target-${index}`}>{copy.settings.defaultTarget}</Label>
            <Select.Root type="single" value={row.target} disabled={!editable} onValueChange={(target) => setRow(index, { target })}>
              <Select.Trigger id={`default-target-${index}`} class="min-w-0 tap-target w-full" data-testid="workflow-default-target" title={row.target ? targetLabel(row.target) : copy.settings.defaultTargetChoose}><SelectName text={row.target ? targetLabel(row.target) : copy.settings.defaultTargetChoose} /></Select.Trigger>
              <Select.Content>
                {#each targets as node (node.id)}<Select.Item value={node.id}><SelectName text={nodeTitle(node, copy)} wrap /></Select.Item>{/each}
              </Select.Content>
            </Select.Root>
          </div>
          {#if editable}
            <Button
              variant="ghost"
              size="icon-sm"
              class="pointer-coarse:size-11"
              aria-label={fmt(copy.settings.removeDefault, { branch: branchLabel(row.scope, row.branch), scope: scopeLabel(row.scope) })}
              onclick={() => set(withDefaultRows(draft, rows.filter((_, at) => at !== index)))}
              data-testid="workflow-default-remove"
            >
              <XIcon class="size-4" aria-hidden="true" />
            </Button>
          {/if}
        </div>
        {@render problemList(problemsAt(row.scope === ANY_SCOPE ? `defaults.any.${row.branch}` : `defaults.kinds["${row.scope}"].${row.branch}`))}
      </div>
    {/each}
    {#if editable}
      <Button variant="outline" size="sm" class="w-fit" disabled={nextRow === null} onclick={() => { if (nextRow) set(withDefaultRows(draft, [...rows, nextRow])); }} data-testid="workflow-default-add"><PlusIcon class="size-4" aria-hidden="true" />{copy.settings.addDefault}</Button>
    {/if}
    {@render problemList(editor.issues.filter((issue) => issue.path === "defaults" || issue.path === "defaults.any" || issue.path === "defaults.kinds").map((issue) => issueText(issue, copy)))}
  </section>

  <section class="grid gap-4 border-t pt-6">
    <ConcurrencySettings
      value={draft.concurrency}
      workflowId={detail.id}
      {editable}
      problemsAt={(path) => editor.issues.filter((issue) => issue.path === path).map((issue) => issueText(issue, copy))}
      onChange={(concurrency) => (concurrency ? set({ concurrency }) : set({}, ["concurrency"]))}
    />
  </section>

  <section class="grid gap-4 border-t pt-6">
    <div class="grid gap-1.5">
      <div class="flex items-center gap-1"><Label for="workflow-on-cancel">{copy.settings.onCancel}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.settings.onCancel} text={copy.settings.onCancelHelp} descriptionId="workflow-on-cancel-help" /></span></div>
      <Select.Root
        type="single"
        value={draft.onCancel ?? "leave"}
        disabled={!editable}
        onValueChange={(value) => (value === "interrupt" ? set({ onCancel: "interrupt" }) : set({}, ["onCancel"]))}
      >
        <Select.Trigger id="workflow-on-cancel" class="tap-target w-full sm:w-80" aria-describedby={draft.onCancel === "interrupt" ? "workflow-on-cancel-interrupts workflow-on-cancel-help" : "workflow-on-cancel-help"} data-testid="workflow-settings-on-cancel">{copy.settings.onCancelValues[draft.onCancel ?? "leave"]}</Select.Trigger>
        <Select.Content>
          {#each WORKFLOW_ON_CANCEL as value (value)}<Select.Item {value}>{copy.settings.onCancelValues[value]}</Select.Item>{/each}
        </Select.Content>
      </Select.Root>
      {#if draft.onCancel === "interrupt"}<p id="workflow-on-cancel-interrupts" class="text-muted-foreground text-xs" data-testid="workflow-settings-on-cancel-interrupts">{copy.settings.onCancelInterrupts}</p>{/if}
      {@render problemList(problemsAt("onCancel"))}
    </div>
    <PauseSettings value={draft.pauseOn} {editable} problems={problemsAt("pauseOn")} onChange={(pauseOn) => (pauseOn ? set({ pauseOn }) : set({}, ["pauseOn"]))} />
    <div class="flex items-center justify-between gap-4 rounded-md border p-3">
      <div class="grid min-w-0 gap-0.5">
        <div class="flex min-w-0 items-center gap-1">
          <Label for="workflow-layout-auto">{copy.settings.layoutAuto}</Label>
          <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.settings.layoutAuto} text={copy.settings.layoutAutoHelp} descriptionId="workflow-layout-auto-help" /></span>
        </div>
        <p id="workflow-layout-auto-moves" class="text-muted-foreground text-xs">{copy.settings.layoutAutoMoves}</p>
      </div>
      <Switch id="workflow-layout-auto" class="tap-area" aria-describedby="workflow-layout-auto-moves workflow-layout-auto-help" checked={draft.layout === "auto"} disabled={!editable} onCheckedChange={(checked) => editor.apply(setAutoLayout(draft, checked))} data-testid="workflow-settings-layout-auto" />
    </div>
    <BypassSetting checked={draft.allowBypass === true} disabled={!editable} {canManage} onCheckedChange={(checked) => (checked ? set({ allowBypass: true }) : set({}, ["allowBypass"]))} />
    {#if webhookDraft}
      <div class="flex items-center justify-between gap-4 rounded-md border p-3">
        <div class="grid gap-0.5">
          <Label for="workflow-start-approval">{copy.settings.requireStartApproval}</Label>
          <p id="workflow-start-approval-who" class="text-muted-foreground text-xs">{copy.settings.requireStartApprovalWho}</p>
        </div>
        <Switch id="workflow-start-approval" class="tap-area" aria-describedby="workflow-start-approval-who" checked={draft.requireStartApproval !== false} disabled={!editable || (!canManage && draft.requireStartApproval !== false)} onCheckedChange={(checked) => (checked ? set({}, ["requireStartApproval"]) : set({ requireStartApproval: false }))} />
      </div>
    {/if}
  </section>

  {#if webhookDraft}
    <section class="grid gap-3 border-t pt-6" data-testid="workflow-settings-webhook">
      <div>
        <h2 class="text-sm font-medium">{copy.settings.webhook}</h2>
        <p class="text-muted-foreground text-xs">{copy.settings.webhookHelp}</p>
      </div>
      {#if !detail.webhook}
        <p class="text-muted-foreground text-sm">{copy.settings.webhookSaveFirst}</p>
      {:else}
        <p class="text-sm">{detail.webhook.configured ? copy.settings.webhookConfigured : copy.settings.webhookMissing}</p>
        {#if editable}
          <Button variant="outline" size="sm" class="w-fit" disabled={rotating} onclick={rotate} data-testid="workflow-webhook-rotate">{copy.settings.webhookRotate}</Button>
        {/if}
        {#if credentials}
          <div class="grid gap-2 rounded-md border p-3" data-testid="workflow-webhook-credentials">
            <p class="text-xs font-medium">{copy.settings.webhookShownOnce}</p>
            {#each [[copy.settings.webhookUrl, `${location.origin}${credentials.url}`], ...(credentials.secret ? [[copy.settings.webhookSecret, credentials.secret]] : [])] as [label, value] (label)}
              <div class="grid gap-1">
                <span class="text-muted-foreground text-xs">{label}</span>
                <div class="flex items-center gap-2">
                  <code class="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1 text-xs">{value}</code>
                  <Button variant="ghost" size="icon-sm" aria-label={label} onclick={() => copyText(value ?? "")}><CopyIcon class="size-4" aria-hidden="true" /></Button>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      {/if}
    </section>
  {/if}
</div>
