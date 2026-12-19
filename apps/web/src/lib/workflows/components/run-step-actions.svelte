<script lang="ts">
  /**
   * What a person can do about one step, in one row: reach its session, try it again or skip it, start a new run from it, or
   * change it before the run gets there. Each is drawn only where the API would take it (`stepOffer`); every one that
   * changes something is asked about by the page first. Why no run can start from a step is said under them.
   */
  import ArrowDownToLineIcon from "@lucide/svelte/icons/arrow-down-to-line";
  import ArrowUpToLineIcon from "@lucide/svelte/icons/arrow-up-to-line";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import SkipForwardIcon from "@lucide/svelte/icons/skip-forward";
  import StepForwardIcon from "@lucide/svelte/icons/step-forward";
  import TrashIcon from "@lucide/svelte/icons/trash-2";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { RunSession } from "../run-model";
  import type { StepAct, StepOffer } from "../run-rows";
  import SessionActions from "./session-actions.svelte";

  let { offer, session = null, run = null, skippable = true, busy, onAct }: {
    offer: StepOffer;
    session?: RunSession | null;
    /** The run the step is of: its session opens read only when a team shares the run with me (`SessionActions`). */
    run?: { sharing?: unknown } | null;
    /** A run of one node has nothing after the step to go on to. */
    skippable?: boolean;
    busy: boolean;
    onAct: (act: StepAct) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
  const buttons = $derived([
    ...(offer.recover ? [{ act: "retry", label: copy.retry, icon: RotateCwIcon } as const] : []),
    ...(offer.recover && skippable ? [{ act: "skip", label: copy.skip, icon: SkipForwardIcon } as const] : []),
    ...(offer.goOn ? [{ act: "continue", label: copy.continue, icon: StepForwardIcon } as const] : []),
    ...(offer.edit
      ? ([
          { act: "edit", label: copy.edit, icon: PencilIcon },
          { act: "insert-before", label: copy.insertBefore, icon: ArrowUpToLineIcon },
          { act: "insert-after", label: copy.insertAfter, icon: ArrowDownToLineIcon },
          { act: "delete", label: copy.deleteStep, icon: TrashIcon },
        ] as const)
      : []),
  ]);
</script>

{#if session || buttons.length > 0 || offer.refusal}
  <div class="grid min-w-0 gap-2">
    {#if session || buttons.length > 0}
      <div class="flex min-w-0 flex-wrap gap-2">
        {#if session}<SessionActions {session} {run} />{/if}
        {#if buttons.length > 0}
          <div class="flex min-w-0 flex-wrap gap-2" role="group" aria-label={copy.changeActions} data-testid="workflow-step-actions">
            {#each buttons as { act, label, icon: Icon } (act)}
              <Button size="sm" variant={act === "delete" ? "destructive" : "outline"} class="tap-target" disabled={busy} onclick={() => onAct(act)} data-testid={`workflow-step-${act}`}>
                <Icon class="size-4" aria-hidden="true" />{label}
              </Button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
    {#if offer.refusal}<p class="text-muted-foreground text-xs break-words" data-testid="workflow-step-continue-refusal">{offer.refusal}</p>{/if}
  </div>
{/if}
