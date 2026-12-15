<script lang="ts">
  /**
   * A command's outcomes: one bordered row each, in the order they are tried. A row has its name,
   * the exit codes, the pattern for the first line and the values it sets. The shapes, bounds and
   * checks are `@pdmux/core`'s; this draws them and files the parser's problems under the row and
   * the box they name (`outcomeIssues`). A row moves up and down with its two buttons, or with Alt
   * and the arrow keys in its name box; the focus follows the row. An outcome no line leaves says
   * so under its name: it is not refused, and a run that gets it takes the built-in branch.
   */
  import { EXEC_OUTCOMES_MAX, EXEC_VALUES_MAX, type WorkflowIssue } from "@pdmux/core";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import XIcon from "@lucide/svelte/icons/x";
  import { tick } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { issueText } from "../node-form";
  import OutcomeLabelsField from "./outcome-labels-field.svelte";
  import { canAddOutcome, exitFromText, exitText, moved, newOutcome, newValueName, outcomeIssues, outcomeRowsOf, valueEntries, withValues, withWhen, type OutcomeRow } from "../exec-outcomes";

  let {
    id,
    value,
    issues,
    editable,
    unconnected = [],
    onChange,
  }: {
    id: string;
    value: unknown;
    /** The node's problems; the ones under each outcome are shown on that outcome. */
    issues: readonly Pick<WorkflowIssue, "code" | "path">[];
    editable: boolean;
    /** The outcomes no line leaves (`execOutcomeWarnings`). */
    unconnected?: readonly string[];
    onChange: (rows: OutcomeRow[]) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.execOutcome);
  const rows = $derived(outcomeRowsOf(value));
  let root: HTMLElement | undefined = $state();

  function text(field: unknown): string {
    return typeof field === "string" ? field : "";
  }

  function when(row: OutcomeRow): Record<string, unknown> {
    return row.when !== null && typeof row.when === "object" ? (row.when as Record<string, unknown>) : {};
  }

  function replace(index: number, next: OutcomeRow): void {
    onChange(rows.map((row, at) => (at === index ? next : row)));
  }

  function problems(index: number, ...parts: Array<string | null>): string[] {
    const own = outcomeIssues(issues, index).filter((issue) => parts.includes(issue.part));
    return [...new Set(own.map((issue) => issueText(issue, copy)))];
  }

  /** Problems on a value's box: `set` itself, or `set.<name>`. */
  function valueProblems(index: number): string[] {
    const own = outcomeIssues(issues, index).filter((issue) => issue.part === "set" || (issue.part?.startsWith("set.") ?? false));
    return [...new Set(own.map((issue) => issueText(issue, copy)))];
  }

  async function move(index: number, delta: -1 | 1): Promise<void> {
    if (index + delta < 0 || index + delta >= rows.length) return;
    onChange(moved(rows, index, delta));
    await tick();
    root?.querySelectorAll<HTMLInputElement>('[data-testid="workflow-exec-outcome-name"]')[index + delta]?.focus();
  }

  function onNameKey(event: KeyboardEvent, index: number): void {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    void move(index, event.key === "ArrowUp" ? -1 : 1);
  }

  function setValue(index: number, row: OutcomeRow, at: number, part: 0 | 1, next: string): void {
    const entries = valueEntries(row).map(([key, body], position): [string, string] => (position === at ? (part === 0 ? [next, body] : [key, next]) : [key, body]));
    replace(index, withValues(row, entries));
  }

  function addValue(index: number, row: OutcomeRow): void {
    const entries = valueEntries(row);
    replace(index, withValues(row, [...entries, [newValueName(entries), ""]]));
  }

  function removeValue(index: number, row: OutcomeRow, at: number): void {
    replace(index, withValues(row, valueEntries(row).filter((_, position) => position !== at)));
  }

  const SAYING = "text-status-danger text-xs";
</script>

{#snippet said(messages: string[])}
  {#each messages as message, at (at)}<p class={SAYING} data-testid="workflow-exec-outcome-problem">{message}</p>{/each}
{/snippet}

<div class="grid gap-3" bind:this={root} data-testid="workflow-exec-outcomes">
  <p class="text-muted-foreground text-xs">{words.intro}</p>
  {#each rows as row, index (index)}
    {@const name = text(row.name)}
    {@const entries = valueEntries(row)}
    {@const loose = unconnected.includes(name)}
    <div class="grid gap-2 rounded-md border p-2" data-testid="workflow-exec-outcome" data-outcome={name} data-unconnected={loose ? "true" : undefined}>
      <div class="flex min-w-0 items-end gap-1">
        <div class="grid min-w-0 flex-1 basis-0 gap-1">
          <Label for={`${id}-${index}-name`} class="text-xs font-normal">{fmt(words.row, { n: index + 1 })}</Label>
          <Input class="tap-target font-mono text-xs" id={`${id}-${index}-name`} value={name} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false} aria-label={words.name}
            oninput={(event) => replace(index, { ...row, name: event.currentTarget.value })} onkeydown={(event) => onNameKey(event, index)} data-testid="workflow-exec-outcome-name" />
        </div>
        {#if editable}
          <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(words.moveUp, { name })} disabled={index === 0} onclick={() => move(index, -1)} data-testid="workflow-exec-outcome-up">
            <ArrowUpIcon class="size-4" aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(words.moveDown, { name })} disabled={index === rows.length - 1} onclick={() => move(index, 1)} data-testid="workflow-exec-outcome-down">
            <ArrowDownIcon class="size-4" aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(words.remove, { name })} onclick={() => onChange(rows.filter((_, at) => at !== index))} data-testid="workflow-exec-outcome-remove">
            <XIcon class="size-4" aria-hidden="true" />
          </Button>
        {/if}
      </div>
      {@render said([...problems(index, null, "name"), ...problems(index, "when")])}
      {#if loose}
        <p class="text-muted-foreground flex items-start gap-1.5 text-xs" data-testid="workflow-exec-outcome-unconnected">
          <TriangleAlertIcon class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{words.unconnected}</span>
        </p>
      {/if}
      <OutcomeLabelsField id={`${id}-${index}-label`} {row} siblings={rows} {editable} onChange={(next) => replace(index, next)} />
      <div class="grid gap-1">
        <Label for={`${id}-${index}-exit`} class="text-xs font-normal">{words.exit}</Label>
        <Input class="tap-target font-mono text-xs" id={`${id}-${index}-exit`} value={exitText(row)} disabled={!editable} inputmode="numeric" autocomplete="off" spellcheck={false}
          oninput={(event) => replace(index, withWhen(row, "exit", exitFromText(event.currentTarget.value)))} data-testid="workflow-exec-outcome-exit" />
        {@render said(problems(index, "exit"))}
        <p class="text-muted-foreground text-xs">{words.exitHint}</p>
      </div>
      <div class="grid gap-1">
        <Label for={`${id}-${index}-match`} class="text-xs font-normal">{words.match}</Label>
        <Input class="tap-target font-mono text-xs" id={`${id}-${index}-match`} value={text(when(row).match)} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
          oninput={(event) => replace(index, withWhen(row, "match", event.currentTarget.value))} data-testid="workflow-exec-outcome-match" />
        {@render said(problems(index, "match"))}
        <p class="text-muted-foreground text-xs">{words.matchHint}</p>
      </div>
      <div class="grid gap-1.5" data-testid="workflow-exec-outcome-values">
        {#if entries.length > 0}<span class="text-xs">{words.values}</span>{/if}
        {#each entries as [key, body], at (at)}
          <div class="flex min-w-0 items-center gap-1">
            <Input class="tap-target min-w-0 flex-1 basis-0 font-mono text-xs" value={key} disabled={!editable} aria-label={words.valueName} autocapitalize="none" autocomplete="off" spellcheck={false}
              oninput={(event) => setValue(index, row, at, 0, event.currentTarget.value)} data-testid="workflow-exec-outcome-value-name" />
            <Input class="tap-target min-w-0 flex-[2] basis-0 text-xs" value={body} disabled={!editable} aria-label={words.valueTemplate} autocomplete="off" spellcheck={false}
              oninput={(event) => setValue(index, row, at, 1, event.currentTarget.value)} data-testid="workflow-exec-outcome-value-text" />
            {#if editable}
              <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(words.removeValue, { name: key })} onclick={() => removeValue(index, row, at)} data-testid="workflow-exec-outcome-value-remove">
                <XIcon class="size-4" aria-hidden="true" />
              </Button>
            {/if}
          </div>
        {/each}
        {@render said(valueProblems(index))}
        {#if editable && entries.length < EXEC_VALUES_MAX}
          <Button variant="outline" size="sm" class="tap-target w-fit" onclick={() => addValue(index, row)} data-testid="workflow-exec-outcome-value-add">
            <PlusIcon class="size-4" aria-hidden="true" />{words.addValue}
          </Button>
        {/if}
      </div>
    </div>
  {/each}
  {#if editable}
    {#if canAddOutcome(rows)}
      <Button variant="outline" size="sm" class="tap-target w-fit" onclick={() => onChange([...rows, newOutcome(rows)])} data-testid="workflow-exec-outcome-add">
        <PlusIcon class="size-4" aria-hidden="true" />{words.add}
      </Button>
    {:else}
      <p class="text-muted-foreground text-xs" data-testid="workflow-exec-outcome-limit">{fmt(words.limit, { count: EXEC_OUTCOMES_MAX })}</p>
    {/if}
  {/if}
</div>
