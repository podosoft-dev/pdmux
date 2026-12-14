<script lang="ts">
  /**
   * A repeat group: a frame around the steps it runs again, with its name and its passes on top.
   *
   * The frame is a node of its own, drawn under the cards it holds (the canvas model gives it
   * their box plus room for this header), so lines into and out of the group meet the frame,
   * and lines inside it run between its cards. Clicking the frame's free space selects the
   * group; its panel holds the most passes. Editing, it says the most passes; on a run, the pass
   * it is on of the most it had, as words, since a count alone says nothing about which is which.
   */
  import { Handle, Position, type NodeProps } from "@xyflow/svelte";
  import RepeatIcon from "@lucide/svelte/icons/repeat";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { WorkflowFrameNode } from "../canvas-model";
  import { stepTone } from "../run-model";
  import StepStatus from "./step-status.svelte";

  let { data, selected }: NodeProps<WorkflowFrameNode> = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const tone = $derived(stepTone(data.status));
  const passes = $derived.by((): string => {
    if (data.pass) return fmt(copy.runView.passOf, { pass: data.pass.pass, max: data.pass.max });
    return data.max === null ? "" : fmt(copy.editor.repeatMax, { count: data.max });
  });
</script>

<div
  class={[
    "bg-card/40 text-card-foreground h-full w-full rounded-lg border-2",
    data.problems > 0 || tone === "bad" ? "border-destructive" : selected ? "border-primary" : tone === "active" ? "border-primary/60" : "border-border",
    data.run && !data.status && "opacity-60",
  ]}
  data-testid="workflow-frame"
  data-node-id={data.id}
  data-problems={data.problems}
  data-status={data.status}
  data-pass={data.pass?.pass}
  data-max={data.pass?.max ?? data.max ?? undefined}
>
  <Handle type="target" position={Position.Top} class="!bg-muted-foreground !size-2.5" />
  <div class="flex h-10 min-w-0 items-center gap-2 px-3" data-testid="workflow-frame-head">
    <RepeatIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    <span class="min-w-0 truncate text-ui font-medium" title={data.title}>{data.title}</span>
    {#if passes}<span class="text-muted-foreground shrink-0 text-xs tabular-nums" data-testid="workflow-frame-passes">{passes}</span>{/if}
    <span class="flex-1"></span>
    {#if data.status}<StepStatus status={data.status} />{/if}
    {#if data.problems > 0}
      <Badge variant="destructive" class="shrink-0" aria-label={fmt(copy.editor.nodeProblems, { count: data.problems })} data-testid="workflow-node-problems">{data.problems}</Badge>
    {/if}
  </div>
  {#if data.empty && !data.run}
    <p class="text-muted-foreground px-3 text-xs" data-testid="workflow-frame-empty">{copy.editor.repeatEmpty}</p>
  {/if}
  <Handle type="source" position={Position.Bottom} class="!bg-muted-foreground !size-2.5" />
</div>
