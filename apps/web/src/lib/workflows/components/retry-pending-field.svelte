<script lang="ts">
  /**
   * Running a command again until it is ready: the exit codes that say "not yet", how often to look and for how long.
   * Each box says its limits under itself, and the same line turns into what is wrong before the workflow is saved.
   */
  import type { WorkflowNode } from "@pdmux/core";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { PENDING_LIMITS, PENDING_START, pendingProblems, pendingShown, withPending, withPendingPart } from "../retry-form";

  let { node, editable, onChange }: { node: WorkflowNode; editable: boolean; onChange: (next: WorkflowNode) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.sheet);
  const words = $derived(copy.pending);
  const shown = $derived(pendingShown(node));
  const bad = $derived(pendingProblems(node));
  /** The codes as they are being typed: written into the step they would lose the comma a person just typed. */
  let codesText = $state<string | null>(null);

  function typeCodes(raw: string): void {
    codesText = raw;
    onChange(withPendingPart(node, "exitCodes", raw));
  }
</script>

{#snippet rule(part: "exitCodes" | "everySec" | "limitMinutes", text: string)}
  <p id={`node-pending-${part}-rule`} class={["text-xs", bad.has(part) ? "text-status-danger" : "text-muted-foreground"]} data-testid={`workflow-pending-${part}-rule`} data-bad={bad.has(part)}>{text}</p>
{/snippet}

<div class="grid gap-3" role="group" aria-labelledby="node-pending-label" data-testid="workflow-pending">
  <div class="flex min-h-4 items-center gap-2 pointer-coarse:min-h-11">
    <Switch id="node-pending" class="tap-area" checked={shown !== null} disabled={!editable} onCheckedChange={(on) => { codesText = null; onChange(withPending(node, on ? { ...PENDING_START } : null)); }} data-testid="workflow-pending-switch" />
    <Label id="node-pending-label" for="node-pending">{words.label}</Label>
  </div>
  {#if shown}
    <div class="grid gap-1.5">
      <Label for="node-pending-exitCodes">{words.exitCodes}</Label>
      <Input class="tap-target" id="node-pending-exitCodes" inputmode="numeric" autocomplete="off" placeholder="75" value={codesText ?? shown.exitCodes} disabled={!editable} aria-invalid={bad.has("exitCodes") || undefined} aria-describedby="node-pending-exitCodes-rule" oninput={(event) => typeCodes(event.currentTarget.value)} onblur={() => (codesText = null)} data-testid="workflow-pending-exitCodes" />
      {@render rule("exitCodes", fmt(words.exitCodesRule, PENDING_LIMITS.exitCodes))}
    </div>
    <div class="grid grid-cols-2 items-end gap-2">
      {#each ["everySec", "limitMinutes"] as const as part (part)}
        <div class="grid gap-1.5">
          <Label for={`node-pending-${part}`}>{words[part]}</Label>
          <Input class="tap-target" id={`node-pending-${part}`} type="number" inputmode="numeric" value={shown[part]} disabled={!editable} aria-invalid={bad.has(part) || undefined} aria-describedby={part === "limitMinutes" ? "node-pending-limitMinutes-rule node-pending-over" : `node-pending-${part}-rule`} oninput={(event) => onChange(withPendingPart(node, part, event.currentTarget.value))} data-testid={`workflow-pending-${part}`} />
          {@render rule(part, fmt(copy.constraintNumber, PENDING_LIMITS[part]))}
        </div>
      {/each}
    </div>
    <p id="node-pending-over" class="text-muted-foreground text-xs" data-testid="workflow-pending-over">{words.over}</p>
  {/if}
</div>
