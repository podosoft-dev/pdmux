<script lang="ts">
  /**
   * What counts as "not clear which host" for a look at the hosts. Nothing written means every reason; none of them ticked is
   * a choice of its own and is written as such (`unclearWith`).
   */
  import { LOOK_UNCLEAR, type LookUnclear } from "@pdmux/core";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { unclearCounted, unclearWith } from "../host-choice-form";

  let {
    config,
    noProgram,
    editable,
    onChange,
  }: {
    config: Record<string, unknown>;
    /** The pick it looks for names no program, so what is left is never known. */
    noProgram: boolean;
    editable: boolean;
    onChange: (next: LookUnclear[] | undefined) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const counted = $derived(unclearCounted(config));
</script>

<div class="grid gap-1">
  {#each LOOK_UNCLEAR as reason (reason)}
    <Label class="flex items-start gap-2 font-normal pointer-coarse:min-h-11 pointer-coarse:items-center">
      <Checkbox class="mt-0.5 pointer-coarse:mt-0" checked={counted.includes(reason)} disabled={!editable} onCheckedChange={(checked) => onChange(unclearWith(config, reason, checked === true))} data-testid="workflow-unclear-reason" data-reason={reason} />
      <span class="min-w-0 leading-5">{copy.values.unclearWhen[reason]}</span>
    </Label>
  {/each}
</div>
{#if counted.length === 0}
  <p class="text-muted-foreground text-xs" data-testid="workflow-unclear-never">{copy.sheet.unclearNever}</p>
{:else if noProgram}
  <p class="text-muted-foreground text-xs" data-testid="workflow-unclear-always">{copy.sheet.unclearAlways}</p>
{/if}
