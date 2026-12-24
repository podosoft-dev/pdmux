<script lang="ts">
  /**
   * A select where only some may be named, as the steps of a workflow or the hosts a step can run on: those that may not are in the list with the reason under
   * their name, so that one missing from it is not looked for.
   */
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";

  export interface StepOption {
    id: string;
    name: string;
    /** Why it cannot be chosen; null where it can. */
    refused: string | null;
  }

  let {
    id,
    describedBy,
    value,
    shown,
    options,
    lead,
    none,
    editable,
    invalid = false,
    onChange,
    testid = "workflow-field-steps",
  }: {
    id: string;
    describedBy?: string;
    value: string;
    /** What the closed select says. */
    shown: string;
    options: readonly StepOption[];
    /** The choice that names no step, where there is one. */
    lead?: string;
    /** What stands in the list where the workflow has no such step: its name and the reason. Left out where `lead` alone says enough. */
    none?: { name: string; refused: string };
    editable: boolean;
    /** A choice that is missing: said beside the select, by `describedBy`. */
    invalid?: boolean;
    onChange: (next: string | null) => void;
    testid?: string;
  } = $props();

  const LEAD = "__lead__";
</script>

{#snippet row(name: string, refused: string | null)}
  <span class="grid min-w-0 flex-1 gap-0.5">
    <SelectName text={name} wrap class={refused === null ? "" : "text-muted-foreground"} />
    {#if refused !== null}<span class="text-muted-foreground text-xs break-words whitespace-normal" data-testid="workflow-step-refused">{refused}</span>{/if}
  </span>
{/snippet}

<Select.Root type="single" value={value || (lead === undefined ? "" : LEAD)} disabled={!editable} onValueChange={(next) => onChange(next === LEAD || next === "" ? null : next)}>
  <Select.Trigger {id} aria-describedby={describedBy} aria-invalid={invalid ? "true" : undefined} class="tap-target w-full min-w-0" title={shown} data-testid={testid}><SelectName text={shown} /></Select.Trigger>
  <!-- A name with no space in it would make the list wider than a phone. -->
  <Select.Content class="max-w-(--bits-select-content-available-width)">
    {#if lead !== undefined}<Select.Item value={LEAD} label={lead} class="pointer-coarse:min-h-11"><SelectName text={lead} wrap /></Select.Item>{/if}
    <!-- A refused one is read, not only passed over: the list does not fade it. -->
    {#each options as option (option.id)}
      <Select.Item value={option.id} label={option.name} disabled={option.refused !== null} aria-disabled={option.refused !== null ? true : undefined} class="pointer-coarse:min-h-11 data-[disabled]:opacity-100">{@render row(option.name, option.refused)}</Select.Item>
    {/each}
    {#if none && options.length === 0}<Select.Item value="__none__" label={none.name} disabled aria-disabled class="data-[disabled]:opacity-100">{@render row(none.name, none.refused)}</Select.Item>{/if}
  </Select.Content>
</Select.Root>
