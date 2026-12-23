<script lang="ts">
  import { ISSUE_STATE_LIMITS, type IssueStage, type WorkflowIssueRules } from "@pdmux/core";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import XIcon from "@lucide/svelte/icons/x";
  import ListChecksIcon from "@lucide/svelte/icons/list-checks";
  import BookmarkIcon from "@lucide/svelte/icons/bookmark";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { connectionsApi, type StageValues } from "../connections";
  import type { WorkflowEditor } from "../editor-state.svelte";
  import { lookedAt } from "../issue-project-form";
  import { issueText } from "../node-form";
  import IssueChoice from "./issue-choice.svelte";
  import IssueMapping from "./issue-mapping.svelte";

  let { editor, editable }: { editor: WorkflowEditor; editable: boolean } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.issueEditor);
  const rules = $derived(editor.draft.issues);
  const names = $derived(rules?.state ?? []);
  const stages = $derived(rules?.stages ?? []);
  const trackers = $derived((editor.connections ?? []).filter((row) => row.kind === "jira" || row.kind === "github"));
  const find = $derived(editor.draft.nodes.find((node) => node.type === "issue.find")?.config);
  let chosen = $state<string>();
  let project = $state<string>();
  let owner = $state<string>();
  let number = $state<string>();
  const tracker = $derived(chosen === undefined ? trackers.find((row) => row.name === find?.connection) ?? trackers[0] : trackers.find((row) => row.id === chosen));
  const scope = $derived(project ?? (tracker?.name === find?.connection ? (lookedAt(find)[0] ?? "") : ""));
  const board = $derived(stages.find((row) => row.github?.project)?.github?.project);
  const org = $derived(owner ?? board?.owner ?? "");
  const projectNumber = $derived(number ?? String(board?.number ?? ""));
  const wantsBoard = $derived(tracker?.kind === "github" && !!(org || projectNumber));
  const complete = $derived(!wantsBoard || (!!org.trim() && Number.isSafeInteger(Number(projectNumber)) && Number(projectNumber) > 0));
  const source = $derived(JSON.stringify([tracker?.id, scope, org, projectNumber]));
  let request = 0;
  let loading = $state(false);
  let failed = $state(false);
  let loaded = $state.raw<{ source: string; values: StageValues }>();
  const values = $derived(loaded?.source === source ? loaded.values : undefined);

  // Fetch only on request. Late responses may not replace the choices for a different project.
  async function load(): Promise<void> {
    if (!tracker || !editable || !scope.trim() || !complete) return;
    const current = ++request;
    const key = source;
    loading = true;
    failed = false;
    loaded = undefined;
    try {
      const result = await connectionsApi.stageValues(tracker.id, scope.trim(), wantsBoard ? { owner: org.trim(), number: Number(projectNumber) } : undefined);
      if (current === request && key === source) loaded = { source: key, values: result };
    } catch {
      if (current === request && key === source) failed = true;
    } finally {
      if (current === request) loading = false;
    }
  }

  function write(state: string[], stages: IssueStage[]): void {
    if (!editable) return;
    const next: WorkflowIssueRules = {};
    if (state.length) next.state = state;
    if (stages.length) next.stages = stages;
    const draft = { ...editor.draft };
    if (state.length || stages.length) draft.issues = next;
    else delete draft.issues;
    editor.apply(draft);
  }

  function change(index: number, stage: IssueStage): void {
    write(names, stages.map((row, at) => at === index ? stage : row));
  }
</script>

{#snippet errors(path: string)}
  {#each editor.issues.filter((problem) => problem.path === path) as problem, index (index)}
    <p class="text-status-danger text-xs" data-testid="workflow-settings-problem">{issueText(problem, i18n.t.workflows)}</p>
  {/each}
{/snippet}

<section class="grid min-w-0 gap-3 border-t pt-6" data-testid="workflow-state-names">
  <h2 class="flex items-center gap-2 text-sm font-medium"><LabelIcon icon={BookmarkIcon} size="section" />{copy.names}</h2>
  <p class="text-muted-foreground text-xs">{fmt(copy.nameFormat, { count: ISSUE_STATE_LIMITS.names })}</p>
  {#each names as name, index (index)}
    <div class="flex min-w-0 items-center gap-2">
      <Input class="tap-target min-w-0" aria-label={copy.name} value={name} disabled={!editable} autocapitalize="none" spellcheck={false}
        oninput={(event) => write(names.map((item, at) => at === index ? event.currentTarget.value : item), stages)} />
      <Button class="tap-target shrink-0" variant="ghost" size="icon" aria-label={copy.removeName} disabled={!editable}
        onclick={() => write(names.filter((_, at) => at !== index), stages)}><XIcon aria-hidden="true" /></Button>
    </div>
    {@render errors(`issues.state[${index}]`)}
  {/each}
  {@render errors("issues.state")}
  <Button class="tap-target w-fit" variant="outline" disabled={!editable || names.length >= ISSUE_STATE_LIMITS.names}
    onclick={() => write([...names, ""], stages)}><PlusIcon aria-hidden="true" />{copy.addName}</Button>
</section>

<section class="grid min-w-0 gap-3 border-t pt-6 [overflow-wrap:anywhere]" data-testid="workflow-stages">
  <h2 class="flex items-center gap-2 text-sm font-medium"><LabelIcon icon={ListChecksIcon} size="section" />{copy.stages}</h2>
  {#if editable && stages.length}
    {#if tracker}
      <div class="grid min-w-0 gap-2 rounded-md border bg-surface p-3">
        <div class="grid min-w-0 gap-2 sm:grid-cols-2">
          <IssueChoice id="tracker-id" label={i18n.t.workflows.fields.connection} value={tracker.id} {editable}
            options={trackers.map((row) => ({ value: row.id, label: row.name }))} onChange={(id) => { chosen = id; project = undefined; failed = false; }} />
          <div class="grid min-w-0 gap-1">
            <Label for="tracker-scope">{tracker.kind === "github" ? copy.repository : copy.project}</Label>
            <Input id="tracker-scope" class="tap-target" value={scope} autocapitalize="none" oninput={(event) => { project = event.currentTarget.value; failed = false; }} />
          </div>
          {#if tracker.kind === "github"}
            <div class="grid min-w-0 gap-1">
              <Label for="tracker-owner">{copy.owner}</Label>
              <Input id="tracker-owner" class="tap-target" value={org} autocapitalize="none" oninput={(event) => { owner = event.currentTarget.value; failed = false; }} />
            </div>
            <div class="grid min-w-0 gap-1">
              <Label for="tracker-number">{copy.number}</Label>
              <Input id="tracker-number" class="tap-target" type="number" min={1} value={projectNumber} oninput={(event) => { number = event.currentTarget.value; failed = false; }} />
            </div>
          {/if}
        </div>
        <Button class="tap-target w-fit" variant="outline" onclick={load} disabled={!scope.trim() || !complete}>{loading ? copy.loading : copy.load}</Button>
        {#if failed}<p class="text-status-danger text-xs" role="alert">{copy.failed}</p>{/if}
        {#if values && (values.kind === "jira" ? !values.statuses.length : !values.labels.length && !values.fields?.length)}
          <p class="text-muted-foreground text-xs" role="status">{copy.empty}</p>
        {/if}
      </div>
    {:else}
      <p class="text-muted-foreground text-xs">{editor.connections ? copy.needTracker : copy.failed}</p>
    {/if}
  {/if}
  {#each stages as stage, index (index)}
    {@const id = `stage-${index}`}
    <div class="grid min-w-0 gap-3 rounded-md border p-3" data-testid="workflow-stage">
      <div class="grid min-w-0 gap-2 sm:grid-cols-2">
        <div class="grid min-w-0 gap-1">
          <Label for={id}>{copy.id}</Label>
          <Input {id} class="tap-target" value={stage.id} disabled={!editable} autocapitalize="none" spellcheck={false}
            oninput={(event) => change(index, { ...stage, id: event.currentTarget.value })} />
          <p class="text-muted-foreground text-xs">{copy.stageFormat}</p>
        </div>
        <div class="flex min-w-0 flex-col gap-1">
          <Label for={id + "-label"}>{copy.label}</Label>
          <Input id={id + "-label"} class="tap-target" value={stage.label ?? ""} disabled={!editable}
            oninput={(event) => change(index, { ...stage, label: event.currentTarget.value || undefined })} />
        </div>
      </div>
      <div class="flex items-center gap-3">
        <Switch id={id + "-people"} class="tap-area" disabled={!editable} checked={!!stage.peopleOnly}
          onCheckedChange={(on) => change(index, { ...stage, peopleOnly: on || undefined })} />
        <Label for={id + "-people"}>{copy.peopleOnly}</Label>
      </div>
      <IssueMapping {stage} {values} {id} {editable} owner={org.trim()} number={Number(projectNumber)} onChange={(next) => change(index, next)} />
      {@render errors(`issues.stages[${index}]`)}
      <Button class="tap-target w-fit justify-self-end" variant="ghost" disabled={!editable}
        onclick={() => write(names, stages.filter((_, at) => at !== index))}><XIcon aria-hidden="true" />{copy.removeStage}</Button>
    </div>
  {/each}
  {@render errors("issues.stages")}
  <Button class="tap-target w-fit" variant="outline" disabled={!editable} onclick={() => write(names, [...stages, { id: "" }])}><PlusIcon aria-hidden="true" />{copy.addStage}</Button>
</section>
