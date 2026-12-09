<script lang="ts">
  /**
   * The run's steps in the order they happened, newest at the bottom, bounded to
   * `TIMELINE_LIMIT` with the rest counted rather than dropped silently.
   *
   * A log, not a table: one line per event, read top to bottom, each a button that
   * selects its node. `DataTable` is for lists a person sorts and pages; sorting a
   * timeline or paging through it would break the one order that gives it meaning.
   */
  import type { WorkflowDefinition } from "@pdmux/core";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { nodeTitle, typeLabel } from "../node-form";
  import { formatElapsed, stepElapsedMs, timeline } from "../run-model";
  import type { WorkflowStepView } from "../types";
  import StepStatus from "./step-status.svelte";

  let { steps, definition, selected, now, onSelect }: { steps: readonly WorkflowStepView[]; definition: WorkflowDefinition | null; selected: string | null; now: number; onSelect: (nodeId: string) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const view = $derived(timeline(steps));
  const nodes = $derived(new Map((definition?.nodes ?? []).map((node) => [node.id, node] as const)));

  function clock(value: string): string {
    return new Date(value).toLocaleTimeString(i18n.locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
</script>

<div class="grid min-w-0 gap-1" data-testid="workflow-timeline">
  {#if view.dropped > 0}
    <p class="text-muted-foreground text-xs" data-testid="workflow-timeline-dropped">{fmt(copy.runView.timelineDropped, { count: view.dropped })}</p>
  {/if}
  {#if view.entries.length === 0}
    <p class="text-muted-foreground text-sm">{copy.runView.timelineEmpty}</p>
  {:else}
    <ol class="grid min-w-0 gap-0.5">
      {#each view.entries as step (step.id)}
        {@const node = nodes.get(step.nodeId)}
        {@const elapsed = stepElapsedMs(step, now)}
        <li class="min-w-0">
          <Button
            variant="ghost"
            size="sm"
            class={["h-auto w-full min-w-0 justify-start gap-2 px-2 py-1 text-left font-normal", selected === step.nodeId && "bg-accent"]}
            onclick={() => onSelect(step.nodeId)}
            data-testid="workflow-timeline-entry"
            data-node-id={step.nodeId}
            data-status={step.status}
          >
            <span class="text-muted-foreground shrink-0 font-mono text-[0.6875rem] tabular-nums">{clock(step.createdAt)}</span>
            <span class="min-w-0 flex-1 truncate text-xs">{node ? nodeTitle(node, copy) : typeLabel(step.nodeType, copy)}{step.message ? ` · ${step.message}` : ""}</span>
            {#if elapsed !== null}<span class="text-muted-foreground shrink-0 text-[0.6875rem] tabular-nums">{formatElapsed(elapsed, copy.elapsed)}</span>{/if}
            <StepStatus status={step.status} />
          </Button>
        </li>
      {/each}
    </ol>
  {/if}
</div>
