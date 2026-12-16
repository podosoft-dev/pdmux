<script lang="ts">
  /** The ends of a run after which the workflow switches itself off (`pauseOn`): one box each. */
  import { WORKFLOW_PAUSE_ENDS, type WorkflowPauseEnd } from "@pdmux/core";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { withPauseEnd } from "../self-pause";
  import { runStatusLabel } from "../wording";

  let { value, editable, problems, onChange }: { value: WorkflowPauseEnd[] | undefined; editable: boolean; problems: string[]; onChange: (next: WorkflowPauseEnd[] | undefined) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
</script>

<fieldset class="grid min-w-0 gap-1.5" disabled={!editable} data-testid="workflow-settings-pause-on">
  <legend class="mb-1.5 text-sm leading-none font-medium">{copy.settings.pauseOn}</legend>
  <div class="flex min-w-0 flex-wrap gap-x-5 gap-y-2">
    {#each WORKFLOW_PAUSE_ENDS as end (end)}
      <div class="flex items-center gap-2 pointer-coarse:min-h-11">
        <Checkbox id={`workflow-pause-on-${end}`} class="tap-area" checked={value?.includes(end) ?? false} disabled={!editable} onCheckedChange={(checked) => onChange(withPauseEnd(value, end, checked === true))} data-testid={`workflow-settings-pause-on-${end}`} />
        <Label for={`workflow-pause-on-${end}`} class="font-normal pointer-coarse:min-h-11">{runStatusLabel(end, copy)}</Label>
      </div>
    {/each}
  </div>
  <p class="text-muted-foreground text-xs">{copy.settings.pauseOnHelp}</p>
  {#each problems as problem (problem)}<p class="text-status-danger text-xs">{problem}</p>{/each}
</fieldset>
