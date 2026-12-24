<script lang="ts">
  /**
   * The program an `agent.start` runs: a built-in, one the organization defined, or a
   * new one typed here. A typed id is not accepted as is: a program the agent has no
   * definition for cannot start (`PROGRAM_UNKNOWN`), so the new id opens the definition
   * form, and the node takes it once it is saved.
   */
  import { WORKFLOW_PROGRAM_PATTERN, type ProgramCaps } from "@pdmux/core";
  import CheckIcon from "@lucide/svelte/icons/check";
  import ChevronsUpDownIcon from "@lucide/svelte/icons/chevrons-up-down";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import AiProgramDialog from "#lib/settings/ai-program-dialog.svelte";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import type { ProgramChoices } from "../node-form";
  import { aiProgramsApi, blankSpec } from "../programs";

  let {
    id,
    value,
    catalog,
    reported,
    disabled = false,
    canManage = false,
    clearable = false,
    unset,
    onChange,
    onCatalog,
  }: {
    id: string;
    value: string;
    catalog: readonly ProgramCaps[];
    /** What the hosts in scope said they have; `unknown` when none has said. */
    reported: ProgramChoices;
    disabled?: boolean;
    canManage?: boolean;
    /** The field is a filter: offer "any program", which clears it. */
    clearable?: boolean;
    /** What no program means here, where it is not "any program". */
    unset?: string;
    onChange: (program: string) => void;
    onCatalog: (catalog: ProgramCaps[]) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.sheet);
  const settings = useSettings();
  let open = $state(false);
  let query = $state("");
  let defining = $state(false);
  let definingId = $state("");

  const chosen = $derived(catalog.find((program) => program.id === value));
  const notReported = (program: string): boolean => !reported.unknown && !reported.programs.includes(program);
  const needle = $derived(query.trim().toLowerCase());
  const matches = $derived(needle === "" ? catalog : catalog.filter((program) => program.id.includes(needle) || program.label.toLowerCase().includes(needle)));
  const newId = $derived(WORKFLOW_PROGRAM_PATTERN.test(needle) && !catalog.some((program) => program.id === needle) ? needle : null);

  function pick(program: string): void {
    onChange(program);
    open = false;
    query = "";
  }

  function define(program: string): void {
    definingId = program;
    open = false;
    defining = true;
  }

  async function defined(program: string): Promise<void> {
    try {
      onCatalog((await aiProgramsApi.list()).catalog);
    } catch {
      // The node still names it; the server judges the start on save.
    }
    pick(program);
  }

  const triggerText = $derived.by(() => {
    if (!value) return clearable ? (unset ?? copy.programAny) : copy.programPlaceholder;
    const label = chosen?.label ?? value;
    return notReported(value) ? fmt(copy.programNotReported, { program: label }) : label;
  });
</script>

<Popover.Root bind:open>
  <Popover.Trigger {disabled}>
    {#snippet child({ props })}
      <Button {...props} {id} variant="outline" class="tap-target w-full justify-between font-normal" role="combobox" aria-expanded={open} data-testid="workflow-field-program">
        <span class="min-w-0 truncate {value ? '' : 'text-muted-foreground'}">{triggerText}</span>
        {#if chosen && chosen.label !== chosen.id}<span class="text-muted-foreground ml-auto font-mono text-xs">{chosen.id}</span>{/if}
        <ChevronsUpDownIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content align="start" class="w-(--bits-popover-anchor-width) min-w-64 gap-1 p-1" data-testid="workflow-program-list">
    <Input class="h-9 pointer-coarse:min-h-11" value={query} placeholder={copy.programSearch} aria-label={copy.programSearch} oninput={(event) => (query = event.currentTarget.value)}
      onkeydown={(event) => { if (event.key === "Enter") { event.preventDefault(); if (matches.length === 1 && matches[0]) pick(matches[0].id); else if (newId && canManage) define(newId); } }}
      data-testid="workflow-program-search" />
    <div class="grid max-h-64 overflow-y-auto" role="listbox" aria-label={copy.programPlaceholder}>
      {#if clearable && needle === ""}
        <Button variant="ghost" class="h-auto min-h-9 w-full justify-start gap-2 px-2 py-1.5 font-normal pointer-coarse:min-h-11" role="option" aria-selected={value === ""} onclick={() => pick("")} data-testid="workflow-program-any">
          <CheckIcon class="size-4 shrink-0 {value === '' ? '' : 'invisible'}" aria-hidden="true" /><span class="min-w-0 text-left whitespace-normal wrap-anywhere">{unset ?? copy.programAny}</span>
        </Button>
      {/if}
      {#each matches as program (program.id)}
        <Button variant="ghost" class="h-auto min-h-9 w-full justify-start gap-2 px-2 py-1.5 font-normal pointer-coarse:min-h-11" role="option" aria-selected={program.id === value} onclick={() => pick(program.id)} data-testid="workflow-program-option" data-program={program.id}>
          <CheckIcon class="size-4 shrink-0 {program.id === value ? '' : 'invisible'}" aria-hidden="true" />
          <span class="flex min-w-0 flex-col items-start text-left">
            <span class="truncate">{program.label}</span>
            <span class="text-muted-foreground font-mono text-xs">{program.id}{notReported(program.id) ? ` · ${copy.programNotReportedTag}` : ""}</span>
          </span>
        </Button>
      {/each}
      {#if newId}
        {#if canManage}
          <Button variant="ghost" class="h-auto min-h-9 w-full justify-start gap-2 px-2 py-1.5 font-normal whitespace-normal pointer-coarse:min-h-11" onclick={() => define(newId)} data-testid="workflow-program-define">
            <PlusIcon class="size-4 shrink-0" aria-hidden="true" /><span class="text-left">{fmt(copy.programDefine, { program: newId })}</span>
          </Button>
        {:else}
          <p class="text-muted-foreground px-2 py-1.5 text-xs">{fmt(copy.programUndefined, { program: newId })}</p>
        {/if}
      {:else if matches.length === 0}
        <p class="text-muted-foreground px-2 py-1.5 text-xs">{copy.programNoMatch}</p>
      {/if}
    </div>
    {#if settings}
      <div class="border-t pt-1">
        <Button variant="ghost" size="sm" class="w-full justify-start font-normal pointer-coarse:h-11" onclick={() => { open = false; settings.show("aiPrograms"); }} data-testid="workflow-program-settings">
          <SettingsIcon class="size-4" aria-hidden="true" />{copy.programSettings}
        </Button>
      </div>
    {/if}
  </Popover.Content>
</Popover.Root>

{#if defining}
  <AiProgramDialog bind:open={defining} initial={blankSpec(definingId)} rowId={null} onSaved={(row) => void defined(row.spec.id)} />
{/if}
