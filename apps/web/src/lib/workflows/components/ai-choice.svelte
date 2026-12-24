<script lang="ts">
  /**
   * Which AI a step uses: one of the scope's AIs or lists by name, or a program chosen in the step itself (`own`). A name
   * that is gone, off or could not be checked stays chosen and is said under the control: a step never changes by itself.
   */
  import SelectName from "#lib/components/select-name.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { canChoose, type AiRow } from "#lib/ais/ais.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { aiProblem } from "../ai-fields";

  let {
    id,
    value,
    rows,
    own,
    label,
    answers = [],
    editable,
    describedBy,
    testid = "workflow-field-ai",
    onChange,
  }: {
    id: string;
    value: string;
    /** Null when they could not be read. */
    rows: readonly AiRow[] | null;
    /** What the choice of no name is called. */
    own: string;
    /** Its name for a screen reader, where no label stands at it. */
    label?: string;
    /** Earlier steps whose answer can be the name. */
    answers?: ReadonlyArray<{ value: string; name: string }>;
    editable: boolean;
    describedBy?: string;
    testid?: string;
    onChange: (name: string | undefined) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.sheet);
  const settings = useSettings();
  const UNSET = "__unset__";
  const usable = $derived((rows ?? []).filter((row) => canChoose(row, rows ?? []) || row.key === value));
  const groups = $derived([
    { label: copy.aiGroup, rows: usable.filter(({ kind }) => kind === "ai") },
    { label: copy.aiListGroup, rows: usable.filter(({ kind }) => kind === "list") },
  ].filter((group) => group.rows.length > 0));
  const shown = $derived(value === "" ? own : (answers.find((one) => one.value === value)?.name ?? rows?.find(({ key }) => key === value)?.label ?? value));
  const problem = $derived(aiProblem(value, rows));
</script>

{#snippet link()}<Button variant="link" size="xs" class="tap-area h-auto p-0 align-baseline text-xs underline" onclick={() => settings?.show("aiPrograms")} data-testid="workflow-ai-settings">{copy.aiSettings}</Button>{/snippet}

<Select.Root type="single" value={value || UNSET} disabled={!editable} onValueChange={(next) => onChange(next === UNSET ? undefined : next)}>
  <Select.Trigger {id} aria-label={label ? `${label}: ${shown}` : undefined} aria-describedby={[describedBy, problem ? `${id}-ai-problem` : ""].filter(Boolean).join(" ") || undefined} class="tap-target w-full min-w-0" title={shown} data-testid={testid}><SelectName text={shown} /></Select.Trigger>
  <Select.Content>
    <Select.Item class="pointer-coarse:min-h-11" value={UNSET} label={own}>{own}</Select.Item>
    {#each groups as group (group.label)}
      <Select.Group>
        <Select.GroupHeading>{group.label}</Select.GroupHeading>
        {#each group.rows as row (row.key)}<Select.Item class="pointer-coarse:min-h-11" value={row.key} label={row.label} data-ai={row.key}><SelectName text={row.label} wrap /></Select.Item>{/each}
      </Select.Group>
    {/each}
    {#if answers.length > 0}
      <Select.Group>
        <Select.GroupHeading>{copy.aiAnswerGroup}</Select.GroupHeading>
        {#each answers as answer (answer.value)}<Select.Item class="pointer-coarse:min-h-11" value={answer.value} label={answer.name} data-answer><SelectName text={answer.name} wrap /></Select.Item>{/each}
      </Select.Group>
    {/if}
    {#if value.includes("{{") && !answers.some((one) => one.value === value)}<Select.Item class="pointer-coarse:min-h-11" {value} label={value}><SelectName text={value} wrap /></Select.Item>{/if}
    {#if problem === "unknown" || problem === "unread"}<Select.Item class="pointer-coarse:min-h-11" {value} label={value}><SelectName text={value} wrap /></Select.Item>{/if}
  </Select.Content>
</Select.Root>
{#if problem}
  <p id={`${id}-ai-problem`} class={["text-xs wrap-anywhere", problem === "unread" ? "text-muted-foreground" : "text-status-warning"]} data-testid="workflow-ai-problem" data-problem={problem}>{problem === "unread" ? copy.aiUnread : fmt(problem === "unknown" ? copy.aiUnknown : copy.aiOff, { name: shown })}{#if settings && editable}{" "}{@render link()}{/if}</p>
{:else if rows !== null && usable.length === 0}
  <p class="text-muted-foreground text-xs" data-testid="workflow-ai-none">{copy.aiNone}{#if settings && editable}{" "}{@render link()}{/if}</p>
{/if}
