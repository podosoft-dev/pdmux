<script lang="ts">
  /**
   * Where an `issue.find` looks: in one repository (the box under this control is its own field), or in a list it goes round.
   * ⚠ OPENING A STEP CHANGES NOTHING: a step with one repository is written as it was until a person chooses several.
   */
  import { ISSUE_PROJECT_LIMITS, type HttpConnectionKind, type WorkflowIssue } from "@pdmux/core";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { tick } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as ToggleGroup from "#lib/components/ui/toggle-group/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { newProjectRow, PROJECTS_FILTER_FROM, projectRowsOf, rowProblems, rowsNamed, toOne, toSeveral, withProjectRows, type ProjectRow } from "../issue-project-form";
  import { lastErrorText, lastProjectErrors, type LastErrors } from "../issue-project-result";
  import IssueProjectRow from "./issue-project-row.svelte";

  let { id, nodeId, config, issues, kind, editable, workflowId, onChange }: {
    id: string;
    nodeId: string;
    config: Record<string, unknown>;
    /** The node's problems; the ones of a row are shown on it. */
    issues: readonly Pick<WorkflowIssue, "code" | "path">[];
    /** What the step's connection reaches, where the page knows it. */
    kind: HttpConnectionKind | undefined;
    editable: boolean;
    /** The workflow whose runs may say which repositories could not be read; left out where the panel edits something else. */
    workflowId?: string;
    onChange: (config: Record<string, unknown>) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.issueProjects);
  const several = $derived(config.projects !== undefined);
  const rows = $derived(projectRowsOf(config.projects));
  const on = $derived(rows.filter((row) => row.enabled !== false).length);
  const full = $derived(rows.length >= ISSUE_PROJECT_LIMITS.projects);
  let root = $state<HTMLElement | null>(null);

  /** The row that is open, and the name the list is narrowed to: of this step alone. */
  let view = $state<{ nodeId: string; open: number | null; name: string }>({ nodeId: "", open: null, name: "" });
  const open = $derived(view.nodeId === nodeId ? view.open : null);
  const name = $derived(view.nodeId === nodeId && rows.length > PROJECTS_FILTER_FROM ? view.name : "");
  const shown = $derived(rowsNamed(rows, name, open));

  /** The list a person changed over from, by step: given back when they choose several again while the panel is open. */
  let kept = $state.raw<Readonly<Record<string, readonly ProjectRow[]>>>({});
  const dropped = $derived(several ? 0 : (kept[nodeId]?.length ?? 0));

  function choose(next: string): void {
    // Pressing the one that is chosen gives "": it stays chosen.
    if (!editable || next === "" || (next === "several") === several) return;
    if (next === "several") onChange(toSeveral(config, kept[nodeId]));
    else {
      kept = { ...kept, [nodeId]: rows };
      onChange(toOne(config));
    }
  }

  function change(index: number, row: ProjectRow): void {
    onChange(withProjectRows(config, rows.map((one, at) => (at === index ? row : one))));
  }

  async function add(): Promise<void> {
    if (full) return;
    const index = rows.length;
    onChange(withProjectRows(config, [...rows, newProjectRow()]));
    view = { nodeId, open: index, name: "" };
    await tick();
    root?.querySelector<HTMLInputElement>(`#${CSS.escape(`${id}-${index}-project`)}`)?.focus();
  }

  async function remove(index: number): Promise<void> {
    onChange(withProjectRows(config, rows.filter((_, at) => at !== index)));
    view = { nodeId, open: null, name };
    // The button that had the focus is gone with its row.
    await tick();
    root?.querySelector<HTMLButtonElement>('[data-testid="workflow-project-add"]')?.focus();
  }

  let last = $state.raw<LastErrors | null>(null);
  $effect(() => {
    last = null;
    if (!several || !workflowId) return;
    let gone = false;
    // Not read, nothing is said of it: the list itself is whole without.
    lastProjectErrors(workflowsApi, workflowId, nodeId).then((read) => { if (!gone) last = read; }, () => undefined);
    return () => { gone = true; };
  });

  function failedOf(row: ProjectRow): string | null {
    const project = typeof row.project === "string" ? row.project.toLowerCase() : "";
    const error = last?.errors.find((one) => one.project.toLowerCase() === project);
    return last && error ? lastErrorText(error, last.at, new Date().toISOString(), copy, i18n.locale) : null;
  }
</script>

<div class="grid min-w-0 gap-3" bind:this={root} data-testid="workflow-projects">
  <ToggleGroup.Root {id} type="single" variant="outline" class="flex w-full" bind:value={() => (several ? "several" : "one"), choose} disabled={!editable} aria-labelledby={`${id}-label`}>
    <ToggleGroup.Item value="one" class="tap-target min-w-0 flex-1" data-testid="workflow-projects-one">{words.one}</ToggleGroup.Item>
    <ToggleGroup.Item value="several" class="tap-target min-w-0 flex-1" data-testid="workflow-projects-several">{words.several}</ToggleGroup.Item>
  </ToggleGroup.Root>
  {#if several}
    <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <div class="grid min-w-0 gap-0.5">
        <div class="flex min-h-4 items-center gap-1">
          <p class="text-sm leading-none font-medium">{words.list}</p>
          <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={words.list} text={words.about} descriptionId={`${id}-round`} /></span>
        </div>
        <p class="text-muted-foreground text-xs tabular-nums" role="status" data-testid="workflow-projects-count">{rows.length > 0 && on === 0 ? words.noneOn : fmt(words.counts, { on, total: rows.length })}</p>
      </div>
      {#if editable}
        <Button variant="outline" size="sm" class="tap-target shrink-0" disabled={full} aria-describedby={full ? `${id}-full` : undefined} onclick={add} data-testid="workflow-project-add"><PlusIcon class="size-4" aria-hidden="true" />{words.add}</Button>
      {/if}
    </div>
    {#if editable && full}<p id={`${id}-full`} class="text-muted-foreground text-xs" data-testid="workflow-projects-full">{fmt(words.full, { max: ISSUE_PROJECT_LIMITS.projects })}</p>{/if}
    {#if rows.length > PROJECTS_FILTER_FROM}
      <Input class="tap-target" type="search" value={name} placeholder={words.filter} aria-label={words.filter} autocapitalize="none" autocomplete="off" spellcheck={false}
        oninput={(event) => (view = { nodeId, open, name: event.currentTarget.value })} data-testid="workflow-projects-filter" />
    {/if}
    {#if rows.length > 0}
      <ul class="grid min-w-0 gap-1.5" aria-describedby={`${id}-round`}>
        {#each shown as index (index)}
          {@const row = rows[index] ?? {}}
          <IssueProjectRow id={`${id}-${index}`} {row} problems={rowProblems(issues, index, row, kind, copy)} failed={failedOf(row)} {kind} open={open === index} {editable}
            onOpen={() => (view = { nodeId, open: open === index ? null : index, name })} onChange={(next) => change(index, next)} onRemove={() => remove(index)} />
        {/each}
      </ul>
      {#if shown.length === 0}<p class="text-muted-foreground text-xs" role="status" data-testid="workflow-projects-no-match">{words.noMatch}</p>{/if}
      <p class="text-muted-foreground text-xs" data-testid="workflow-projects-off-rule">{words.offRule}</p>
    {/if}
  {:else if dropped > 1}
    <p class="text-muted-foreground text-xs" role="status" data-testid="workflow-projects-dropped">{fmt(words.dropped, { count: dropped - 1 })}</p>
  {/if}
</div>
