<script lang="ts">
  /**
   * The model an `agent.start` asks for: any word, with the program's suggestions a tap
   * away. Empty is a real choice, not a gap: the agent sends no model flag and the CLI
   * runs on its own default, which the placeholder and the hint both say.
   */
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import CheckIcon from "@lucide/svelte/icons/check";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let {
    id,
    value,
    program,
    supported,
    suggestions,
    disabled = false,
    onChange,
  }: {
    id: string;
    value: string;
    /** The program's name for people, or null before one is chosen. */
    program: string | null;
    /** The program has a model flag. */
    supported: boolean;
    suggestions: readonly string[];
    disabled?: boolean;
    onChange: (model: string | undefined) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.sheet);
  let open = $state(false);
  const off = $derived(disabled || program === null || (!supported && value === ""));

  function set(model: string): void {
    const trimmed = model.trim();
    onChange(trimmed === "" ? undefined : trimmed);
  }
</script>

<div class="flex gap-2">
  <Input {id} class="min-w-0 flex-1 pointer-coarse:h-11" {value} disabled={off}
    placeholder={program === null ? copy.chooseProgramFirst : supported ? fmt(copy.modelPlaceholder, { program }) : fmt(copy.modelUnsupported, { program })}
    oninput={(event) => set(event.currentTarget.value)} data-testid="workflow-field-model" />
  {#if supported && suggestions.length > 0}
    <Popover.Root bind:open>
      <Popover.Trigger disabled={off}>
        {#snippet child({ props })}
          <Button {...props} variant="outline" size="icon" class="shrink-0 pointer-coarse:size-11" aria-label={copy.modelSuggestions} title={copy.modelSuggestions} data-testid="workflow-model-suggestions">
            <ChevronDownIcon class="size-4" aria-hidden="true" />
          </Button>
        {/snippet}
      </Popover.Trigger>
      <Popover.Content align="end" class="w-56 gap-0 p-1">
        <div class="grid max-h-64 overflow-y-auto" role="listbox" aria-label={copy.modelSuggestions}>
          <Button variant="ghost" class="h-9 w-full justify-start gap-2 px-2 font-normal pointer-coarse:h-11" role="option" aria-selected={value === ""} onclick={() => { onChange(undefined); open = false; }} data-testid="workflow-model-default">
            <CheckIcon class="size-4 shrink-0 {value === '' ? '' : 'invisible'}" aria-hidden="true" />{copy.modelClear}
          </Button>
          {#each suggestions as model (model)}
            <Button variant="ghost" class="h-9 w-full justify-start gap-2 px-2 font-mono text-xs font-normal pointer-coarse:h-11" role="option" aria-selected={value === model} onclick={() => { onChange(model); open = false; }} data-testid="workflow-model-option">
              <CheckIcon class="size-4 shrink-0 {value === model ? '' : 'invisible'}" aria-hidden="true" /><span class="truncate">{model}</span>
            </Button>
          {/each}
        </div>
      </Popover.Content>
    </Popover.Root>
  {/if}
</div>
{#if program !== null}
  <p class="text-muted-foreground text-xs" data-testid="workflow-model-hint">{supported ? fmt(copy.modelHint, { program }) : fmt(copy.modelUnsupported, { program })}</p>
{/if}
