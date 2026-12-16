<script lang="ts">
  /**
   * What the limit on tries counts, under the box that sets it: the endings that are a try, and whether a
   * change to the issue starts the count again. Drawn only while there is a limit.
   */
  import { ISSUE_SKIP_COUNT_STATUSES, ISSUE_SKIP_LIMITS } from "@pdmux/core";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { countedStatuses, resetNeedsRest, withCounted, withReset } from "../issue-skip-form";
  import type { SkipForm } from "../node-form";
  import { runStatusLabel } from "../wording";

  let { id, rule, editable, onChange }: { id: string; rule: SkipForm; editable: boolean; onChange: (next: Record<string, unknown>) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const counted = $derived(countedStatuses(rule));
</script>

<fieldset class="grid gap-1.5" data-testid="workflow-skip-count">
  <legend class="mb-1.5 text-sm leading-none font-medium">{copy.sheet.skipCount}</legend>
  <div class="grid grid-cols-2 gap-x-3 gap-y-1">
    {#each ISSUE_SKIP_COUNT_STATUSES as status (status)}
      {@const on = counted.includes(status)}
      <Label class="flex items-center gap-2 font-normal pointer-coarse:min-h-11">
        <!-- The last one left stays on: a limit that counts nothing is no limit. -->
        <Checkbox checked={on} disabled={!editable || (on && counted.length === 1)} onCheckedChange={(checked) => onChange(withCounted(rule, status, checked === true))} data-testid={`workflow-skip-count-${status}`} />
        <span>{runStatusLabel(status, copy)}</span>
      </Label>
    {/each}
  </div>
  <p class="text-muted-foreground text-xs">{copy.sheet.skipCountHint}</p>
</fieldset>
<div class="grid gap-1.5">
  <div class="flex items-center gap-2">
    <Switch id={`${id}-reset`} class="tap-area" checked={rule.resetOnChange === true} disabled={!editable} onCheckedChange={(checked) => onChange(withReset(rule, checked))} data-testid="workflow-skip-reset" />
    <Label for={`${id}-reset`}>{copy.sheet.skipReset}</Label>
  </div>
  <p class="text-muted-foreground text-xs">{copy.sheet.skipResetHint}</p>
  {#if resetNeedsRest(rule)}<p class="text-status-warning text-xs" data-testid="workflow-skip-reset-rest">{fmt(copy.sheet.skipResetRest, { minutes: ISSUE_SKIP_LIMITS.resetCooldownAdvised })}</p>{/if}
</div>
