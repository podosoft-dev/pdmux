<script lang="ts">
  import type { IssueStage } from "@pdmux/core";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { StageValues } from "../connections";
  import IssueChoice from "./issue-choice.svelte";

  let { stage, id, values, editable, owner, number, onChange }: {
    stage: IssueStage;
    id: string;
    values?: StageValues;
    editable: boolean;
    owner: string;
    number: number;
    onChange: (stage: IssueStage) => void;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.issueEditor);
  const jira = $derived(values?.kind === "jira" ? values.statuses : []);
  const selected = $derived(stage.jira?.statuses ?? []);
  const remaining = $derived(jira.filter((item) => !selected.includes(item.id)));
  const github = $derived(stage.github);
  const project = $derived(github?.project);
  // Compare the full identity of a project field. A different board may reuse an option id.
  const options = $derived((values?.kind === "github" ? values.fields ?? [] : []).flatMap((field) =>
    field.options.map((option) => ({
      value: field.id + "/" + option.id,
      label: field.name + " · " + option.name,
      project: { owner, number, fieldId: field.id, optionId: option.id },
    }))));
  const option = $derived(project && project.owner === owner && project.number === number
    ? options.find(({ project: entry }) => entry.fieldId === project.fieldId && entry.optionId === project.optionId)
    : undefined);

  function statuses(next: string[]): void {
    onChange({ ...stage, jira: next.length ? { statuses: next } : undefined });
  }

  function changeState(value: string): void {
    const state = value === "open" || value === "closed" ? value : undefined;
    onChange({ ...stage, github: state ? { ...github, state } : undefined });
  }
</script>

{#if remaining.length}
  <IssueChoice id={id + "-jira"} label={copy.jira} value="" placeholder={copy.addStatus}
    options={remaining.map((item) => ({ value: item.id, label: [item.name, ...item.issueTypes].join(" · ") }))}
    {editable} onChange={(value) => { if (value) statuses([...selected, value]); }} />
{/if}
{#each selected as status, index (index)}
  {@const name = jira.find((item) => item.id === status)?.name ?? status}
  <div class="flex min-w-0 items-center justify-between gap-2 rounded-md bg-surface px-2">
    <span class="min-w-0 text-ui">{copy.jira} · {name}</span>
    <Button class="tap-target shrink-0" size="icon" variant="ghost" disabled={!editable} aria-label={fmt(copy.removeStatus, { name })}
      onclick={() => statuses(selected.filter((_, at) => at !== index))}><XIcon aria-hidden="true" /></Button>
  </div>
{/each}

<IssueChoice id={id + "-github"} label={copy.github} value={github?.state ?? ""} {editable} clearable placeholder={copy.unmapped}
  options={[{ value: "open", label: copy.open }, { value: "closed", label: copy.closed }]} onChange={changeState} />
{#if github}
  {#if !project && (github.label || (values?.kind === "github" && values.labels.length))}
    <IssueChoice id={id + "-tag"} label={copy.tag} value={github.label ?? ""} {editable} clearable placeholder={copy.noTag}
      options={(values?.kind === "github" ? values.labels : []).map((name) => ({ value: name, label: name }))}
      onChange={(label) => onChange({ ...stage, github: { state: github.state, label: label || undefined } })} />
  {/if}
  {#if !github.label && (project || options.length)}
    <IssueChoice id={id + "-option"} label={copy.option} value={option?.value ?? (project ? project.fieldId + "/" + project.optionId : "")}
      {editable} clearable placeholder={copy.unmapped} {options}
      onChange={(value) => onChange({ ...stage, github: { state: github.state, project: options.find((item) => item.value === value)?.project } })} />
    {#if project}<span class="text-muted-foreground text-xs">{project.owner} #{project.number}</span>{/if}
  {/if}
{/if}
{#if !selected.length && !github}
  <p class="text-muted-foreground text-xs">{copy.mappingRequired}</p>
{/if}
