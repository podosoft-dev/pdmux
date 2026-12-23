<script lang="ts">
  /**
   * One repository of an `issue.find`'s list. Closed it says whether it is on, its name, how a change goes in and what is wrong with
   * it; open, its boxes stand under that. The switch is beside the button that opens the row, never inside it.
   */
  import { issueProjectLand, type HttpConnectionKind } from "@pdmux/core";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { hasCheck, landWords, withRowPart, type ProjectPart, type ProjectRow, type RowProblem } from "../issue-project-form";

  let { id, row, problems, failed, kind, open, editable, onOpen, onChange, onRemove }: {
    id: string;
    row: ProjectRow;
    problems: readonly RowProblem[];
    /** Why the last run could not read it, and when that was. */
    failed: string | null;
    kind: HttpConnectionKind | undefined;
    open: boolean;
    editable: boolean;
    onOpen: () => void;
    onChange: (row: ProjectRow) => void;
    onRemove: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.issueProjects);
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const name = $derived(text(row.project) || words.untitled);
  const on = $derived(row.enabled !== false);
  const checked = $derived(hasCheck(row));
  const land = $derived(issueProjectLand(row));
  /** Under its box while the row is open; on the row itself while it is closed, or when no box is its own. */
  const above = $derived([...new Set(problems.filter((problem) => !open || problem.part === null).map((problem) => problem.text))]);

  /** What a box whose value is refused tells a screen reader. */
  function wrong(part: ProjectPart): { "aria-invalid"?: true; "aria-describedby"?: string } {
    return problems.some((problem) => problem.part === part) ? { "aria-invalid": true, "aria-describedby": `${id}-${part}-problem` } : {};
  }

  function set(part: ProjectPart, value: string | boolean): void {
    onChange(withRowPart(row, part, value));
  }
</script>

{#snippet said(part: ProjectPart)}
  {@const texts = problems.filter((problem) => problem.part === part).map((problem) => problem.text)}
  {#if texts.length > 0}<p id={`${id}-${part}-problem`} class="text-status-danger text-xs wrap-anywhere" data-testid="workflow-project-problem" data-part={part}>{texts.join(" ")}</p>{/if}
{/snippet}

<li class="min-w-0 rounded-md border" data-testid="workflow-project-row" data-project={text(row.project)} data-on={on}>
  <div class="flex min-w-0 items-center gap-3 px-3">
    <Switch class="tap-area" checked={on} disabled={!editable} aria-label={fmt(words.switchOn, { name })} onCheckedChange={(next) => set("enabled", next)} data-testid="workflow-project-on" />
    <button type="button" class="focus-visible:ring-ring/50 flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-left outline-none focus-visible:ring-3" aria-expanded={open} aria-controls={open ? `${id}-boxes` : undefined} onclick={onOpen} data-testid="workflow-project-open">
      <span class="grid min-w-0 flex-1 gap-0.5">
        <span class={["text-sm font-medium wrap-anywhere", !on && "text-muted-foreground"]} data-testid="workflow-project-name">{name}</span>
        <span class="text-muted-foreground text-xs wrap-anywhere" data-testid="workflow-project-lands">{landWords(row, copy)}</span>
        {#if failed}<span class="text-status-danger text-xs wrap-anywhere" data-testid="workflow-project-failed">{failed}</span>{/if}
        {#each above as problem (problem)}<span class="text-status-danger text-xs wrap-anywhere" data-testid="workflow-project-problem">{problem}</span>{/each}
      </span>
      <ChevronDownIcon class={["text-muted-foreground size-4 shrink-0 transition-transform", open && "rotate-180"]} aria-hidden="true" />
    </button>
  </div>
  {#if open}
    <div id={`${id}-boxes`} class="@container border-t p-3" data-testid="workflow-project-boxes">
      <div class="grid min-w-0 gap-3">
        <div class="grid min-w-0 items-start gap-3 @sm:grid-cols-2">
          <div class="grid min-w-0 gap-1.5">
            <Label for={`${id}-project`}>{kind === "jira" ? words.key : words.project}</Label>
            <Input class="tap-target" id={`${id}-project`} value={text(row.project)} placeholder={kind === "jira" ? "OPS" : words.projectPlaceholder} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
              {...wrong("project")} oninput={(event) => set("project", event.currentTarget.value)} data-testid="workflow-project-name-box" />
            {@render said("project")}
          </div>
          <div class="grid min-w-0 gap-1.5">
            <Label for={`${id}-base`}>{words.base}</Label>
            <Input class="tap-target" id={`${id}-base`} value={text(row.base)} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
              {...wrong("base")} oninput={(event) => set("base", event.currentTarget.value)} data-testid="workflow-project-base" />
            {@render said("base")}
          </div>
        </div>
        <div class="grid min-w-0 gap-1.5">
          <Label for={`${id}-check`}>{words.check}</Label>
          <!-- One line until it is given more: a check may be several, and a one-line box would join them. -->
          <Textarea class="min-h-8 py-1.5 wrap-anywhere pointer-coarse:min-h-11" rows={1} id={`${id}-check`} value={text(row.check)} placeholder={words.checkPlaceholder} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
            {...wrong("check")} oninput={(event) => set("check", event.currentTarget.value)} data-testid="workflow-project-check" />
          {@render said("check")}
        </div>
        <div class="grid min-w-0 gap-1.5">
          <Label for={`${id}-land`}>{words.land}</Label>
          <Select.Root type="single" value={land} disabled={!editable} onValueChange={(next) => set("land", next)}>
            <Select.Trigger id={`${id}-land`} class="tap-target w-full min-w-0 text-left whitespace-normal data-[size=default]:h-auto data-[size=default]:min-h-8 pointer-coarse:data-[size=default]:min-h-11" aria-describedby={checked ? undefined : `${id}-land-why`} data-testid="workflow-project-land">
              <span class="min-w-0">{land === "base" ? words.landBase : words.landPr}</span>
            </Select.Trigger>
            <Select.Content>
              <Select.Item class="pointer-coarse:min-h-11" value="base" label={words.landBase} disabled={!checked}>{words.landBase}</Select.Item>
              <Select.Item class="pointer-coarse:min-h-11" value="pr" label={words.landPr}>{words.landPr}</Select.Item>
            </Select.Content>
          </Select.Root>
          {#if !checked}<p id={`${id}-land-why`} class="text-muted-foreground text-xs" data-testid="workflow-project-land-why">{row.land === undefined ? words.checkFollows : words.checkNeeded}</p>{/if}
          {@render said("land")}
        </div>
        {@render said("enabled")}
        {#if editable}
          <Button variant="outline" size="sm" class="tap-target text-status-danger hover:text-status-danger w-fit" onclick={onRemove} data-testid="workflow-project-remove">{words.remove}</Button>
        {/if}
      </div>
    </div>
  {/if}
</li>
