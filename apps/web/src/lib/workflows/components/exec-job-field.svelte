<script lang="ts">
  /**
   * Running a command as a job of its host, and the time limit such a job needs. The limit is said under its box and
   * turns into what is wrong as a person types. In a clean-up the switch is closed, except to switch it off again.
   */
  import { WORKFLOW_NODE_TYPES, type WorkflowNode } from "@pdmux/core";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { constraintText, fieldLabel } from "../node-form";

  let { id, node, cleanup, editable, bad, onSwitch, onLimit }: {
    id: string;
    node: WorkflowNode;
    /** The command is a clean-up's, which runs no job. */
    cleanup: boolean;
    editable: boolean;
    /** The limit is missing or outside its range. */
    bad: boolean;
    onSwitch: (on: boolean) => void;
    onLimit: (raw: string) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const on = $derived(node.config.detached === true);
  const limit = $derived(node.config.timeLimitMinutes);
  /** What the limit may be, in the numbers a save checks it by. */
  const range = $derived(WORKFLOW_NODE_TYPES[node.type]?.fields.timeLimitMinutes);
</script>

<Switch {id} class="tap-area" checked={on} disabled={!editable || (cleanup && !on)} onCheckedChange={onSwitch} data-testid="workflow-exec-job-switch" />
{#if on}
  <div class="mt-2 grid gap-1.5">
    <Label for={`${id}-limit`}>{fieldLabel(node.type, "timeLimitMinutes", copy)} *</Label>
    <Input class="tap-target" id={`${id}-limit`} type="number" inputmode="numeric" value={typeof limit === "number" ? String(limit) : ""} disabled={!editable} aria-invalid={bad || undefined} aria-describedby={`${id}-limit-rule ${id}-limit-stops`} oninput={(event) => onLimit(event.currentTarget.value)} data-testid="workflow-exec-job-limit" />
    <p id={`${id}-limit-rule`} class={["text-xs", bad ? "text-status-danger" : "text-muted-foreground"]} data-testid="workflow-exec-job-limit-rule" data-bad={bad}>{range ? constraintText(range, copy) : ""}</p>
    <p id={`${id}-limit-stops`} class="text-muted-foreground text-xs" data-testid="workflow-exec-job-limit-stops">{copy.typeFieldRules["host.exec"].timeLimitMinutes}</p>
  </div>
{/if}
