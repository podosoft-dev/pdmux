<script lang="ts">
  /** The ends of a run after which the workflow switches itself off (`pauseOn`): one box each. */
  import { WORKFLOW_PAUSE_ENDS, type WorkflowPauseEnd } from "@pdmux/core";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { withPauseEnd } from "../self-pause";
  import { runStatusLabel } from "../wording";

  let { value, editable, problems, onChange }: { value: WorkflowPauseEnd[] | undefined; editable: boolean; problems: string[]; onChange: (next: WorkflowPauseEnd[] | undefined) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
</script>

<!-- A group and not a fieldset: a disabled fieldset would also disable the button of the hint. -->
<div role="group" aria-labelledby="workflow-pause-on-title" aria-describedby="workflow-pause-on-help workflow-pause-on-risk" class="grid min-w-0 gap-1.5" data-testid="workflow-settings-pause-on">
  <div class="mb-1.5 flex items-center gap-1">
    <span id="workflow-pause-on-title" class="text-sm leading-none font-medium">{copy.settings.pauseOn}</span>
    <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.settings.pauseOn} text={copy.settings.pauseOnHelp} descriptionId="workflow-pause-on-help" /></span>
  </div>
  <div class="flex min-w-0 flex-wrap gap-x-5 gap-y-2">
    {#each WORKFLOW_PAUSE_ENDS as end (end)}
      <div class="flex items-center gap-2 pointer-coarse:min-h-11">
        <Checkbox id={`workflow-pause-on-${end}`} class="tap-area" checked={value?.includes(end) ?? false} disabled={!editable} onCheckedChange={(checked) => onChange(withPauseEnd(value, end, checked === true))} data-testid={`workflow-settings-pause-on-${end}`} />
        <Label for={`workflow-pause-on-${end}`} class="font-normal pointer-coarse:min-h-11">{runStatusLabel(end, copy)}</Label>
      </div>
    {/each}
  </div>
  <p id="workflow-pause-on-risk" class="text-muted-foreground text-xs">{copy.settings.pauseOnRisk}</p>
  {#each problems as problem (problem)}<p class="text-status-danger text-xs">{problem}</p>{/each}
</div>
