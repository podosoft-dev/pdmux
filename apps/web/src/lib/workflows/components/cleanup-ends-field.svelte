<script lang="ts">
  /**
   * After which ends of the run a clean-up runs, each on its own switch. Written in the words every version of the server
   * knows where they can say it, and as a list only with the hand-over in it (`cleanupWhenOf`).
   */
  import { CLEANUP_ENDS, cleanupEnds, cleanupWhenOf, type CleanupEnd, type CleanupWhen } from "@pdmux/core";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  let { id, when, editable, onChange }: { id: string; when: unknown; editable: boolean; onChange: (next: CleanupWhen) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const chosen = $derived(cleanupEnds(when));
  /** A clean-up runs after something: the one that is left cannot be taken off, and a line says why. */
  const last = $derived(chosen.length === 1 ? chosen[0] : undefined);

  function toggle(end: CleanupEnd, on: boolean): void {
    onChange(cleanupWhenOf(on ? [...chosen, end] : chosen.filter((one) => one !== end)));
  }
</script>

<div class="grid gap-1">
  {#each CLEANUP_ENDS as end (end)}
    <Label class="flex items-start gap-2 font-normal pointer-coarse:min-h-11 pointer-coarse:items-center">
      <Checkbox
        class="mt-0.5 pointer-coarse:mt-0"
        checked={chosen.includes(end)}
        disabled={!editable || end === last}
        aria-describedby={end === last ? `${id}-last` : end === "handed-over" && chosen.includes(end) ? `${id}-handed-over` : undefined}
        onCheckedChange={(checked) => toggle(end, checked === true)}
        data-testid="workflow-cleanup-end"
        data-end={end}
      />
      <span class="min-w-0 leading-5">{copy.values.when[end]}</span>
    </Label>
  {/each}
</div>
{#if last && editable}<p id={`${id}-last`} class="text-muted-foreground text-xs" data-testid="workflow-cleanup-last">{copy.sheet.cleanupOneEnd}</p>{/if}
{#if chosen.includes("handed-over")}<p id={`${id}-handed-over`} class="text-sm" data-testid="workflow-cleanup-handed-over">{copy.sheet.cleanupHandedOver}</p>{/if}
