<script lang="ts">
  /** Whether the queue takes only the issues made since the workflow was last switched on, and when that was. */
  import { ISSUE_CREATED_BEFORE_ENABLED } from "@pdmux/core";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { withCreatedAfterEnabled } from "../issue-skip-form";
  import type { SkipForm } from "../node-form";

  let { id, rule, editable, enabledAt, onChange }: { id: string; rule: SkipForm; editable: boolean; enabledAt?: string | null; onChange: (next: Record<string, unknown>) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.sheet);
  const on = $derived(rule.createdBefore === ISSUE_CREATED_BEFORE_ENABLED);
</script>

<div class="grid gap-1.5">
  <div class="flex items-center gap-2">
    <Switch id={`${id}-created`} class="tap-area" checked={on} disabled={!editable} onCheckedChange={(checked) => onChange(withCreatedAfterEnabled(rule, checked))} data-testid="workflow-skip-created" />
    <Label for={`${id}-created`}>{copy.skipCreated}</Label>
  </div>
  <p class="text-muted-foreground text-xs">{copy.skipCreatedHint}</p>
  {#if on && enabledAt !== undefined}
    <p class="text-muted-foreground text-xs" data-testid="workflow-skip-created-at">{enabledAt === null ? copy.skipCreatedNever : fmt(copy.skipCreatedAt, { time: formatDateTime(enabledAt) })}</p>
  {/if}
</div>
