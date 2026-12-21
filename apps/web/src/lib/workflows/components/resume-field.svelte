<script lang="ts">
  /**
   * Which earlier step's conversation an `agent.run` goes on with. A step it cannot go on with stands in the list with
   * the reason, so that nobody looks for it in vain; one that a run may pass by says what happens then, here and once chosen.
   */
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { SELECT_NAME_CONTENT } from "#lib/select-name-content.js";
  import type { EarlierRun } from "../node-form";

  let { id, value, choices, nameOf, editable, onChange }: {
    id: string;
    /** The step's id, or empty for a new conversation. */
    value: string;
    choices: readonly EarlierRun[];
    /** What the list calls a step. */
    nameOf: (nodeId: string) => string;
    editable: boolean;
    onChange: (nodeId: string | undefined) => void;
  } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.workflows.sheet.resume);
  const NONE = "__none__";
  /** A finger finds every row, also one that is a single line. */
  const ROW = "pointer-coarse:min-h-11";
  const shown = $derived(value ? nameOf(value) : words.none);
  /** What is to be known before the list is opened: where the step runs now and that the other may be passed by, or that there is nothing to choose. */
  const rules = $derived(value ? [words.place, ...(choices.some((choice) => choice.id === value && choice.about === "maybe") ? [words.maybe] : [])] : choices.length === 0 ? [words.alone] : []);
</script>

<Select.Root type="single" value={value || NONE} disabled={!editable || (choices.length === 0 && !value)} onValueChange={(next) => onChange(next === NONE ? undefined : next)}>
  <Select.Trigger {id} aria-describedby={rules.length > 0 ? `${id}-rules` : undefined} class="tap-target w-full min-w-0" title={shown} data-testid="workflow-field-resume"><SelectName text={shown} /></Select.Trigger>
  <Select.Content class={SELECT_NAME_CONTENT}>
    <Select.Item value={NONE} class={ROW}>{words.none}</Select.Item>
    {#each choices as choice (choice.id)}
      <!-- A closed row keeps its full colour: the reason in it is there to be read. -->
      <Select.Item value={choice.id} label={nameOf(choice.id)} disabled={choice.about === "later"} class={[ROW, "data-[disabled]:opacity-100"].join(" ")} data-testid="workflow-resume-choice" data-about={choice.about ?? undefined}>
        <span class={["flex min-w-0 flex-col", choice.about === "later" && "text-muted-foreground"]}>
          <SelectName text={nameOf(choice.id)} wrap />
          {#if choice.about}<span class="text-muted-foreground text-xs whitespace-normal">{words[choice.about]}</span>{/if}
        </span>
      </Select.Item>
    {/each}
    {#if value && !choices.some((choice) => choice.id === value)}<Select.Item {value} class={ROW}>{value}</Select.Item>{/if}
  </Select.Content>
</Select.Root>
{#if rules.length > 0}<p id={`${id}-rules`} class="text-muted-foreground text-xs" data-testid="workflow-resume-rule">{rules.join(" ")}</p>{/if}
