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
  import { onMount, tick } from "svelte";
  import { Handle, Position, type NodeProps } from "@xyflow/svelte";
  import RepeatIcon from "@lucide/svelte/icons/repeat";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { WorkflowFrameNode } from "../canvas-model";
  import { headFitter } from "../frame-fit";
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
  // The short form of the pass count, where the sentence does not fit: "2/3" says it with the sentence as its name.
  const short = $derived(data.pass ? `${data.pass.pass}/${data.pass.max}` : data.max === null ? "" : `≤${data.max}`);

  // The head is one line and gives up room in a set order, as a terminal pane's head does: the status word folds
  // to its icon (level 1), then the pass count to its short form (level 2), and only then does the name shorten, never below 4rem.
  // The head is measured, not guessed: a level is kept while the name still shows whole (`headFitter`).
  let head = $state<HTMLElement | null>(null);
  let nameEl = $state<HTMLElement | null>(null);
  let level = $state(0);
  const settle = headFitter({
    set: (next) => (level = next),
    overflows: () => nameEl !== null && nameEl.scrollWidth > nameEl.clientWidth + 0.5,
    flush: tick,
  });
  $effect(() => {
    void [data.title, passes, data.status, data.problems, copy];
    void settle();
  });
  onMount(() => {
    if (!head) return;
    let width = head.clientWidth;
    const watch = new ResizeObserver(() => {
      if (head && head.clientWidth !== width) {
        width = head.clientWidth;
        void settle();
      }
    });
    watch.observe(head);
    return () => watch.disconnect();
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
  <!-- 38px, not 40: the frame's 2px border sits above it, and the first card starts 40px below the frame's top. -->
  <div bind:this={head} class="flex h-9.5 min-w-0 items-center gap-2 px-3" data-testid="workflow-frame-head" data-fit={level}>
    <RepeatIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    <span bind:this={nameEl} class="text-ui min-w-16 truncate font-medium" title={data.title} data-testid="workflow-frame-name">{data.title}</span>
    {#if passes}
      {#if level >= 2 && short}
        <span class="text-muted-foreground shrink-0 text-xs tabular-nums" data-testid="workflow-frame-passes" aria-label={passes} title={passes}>{short}</span>
      {:else}
        <span class="text-muted-foreground shrink-0 text-xs tabular-nums" data-testid="workflow-frame-passes">{passes}</span>
      {/if}
    {/if}
    <span class="flex-1"></span>
    {#if data.status}<StepStatus status={data.status} compact={level >= 1} byItself={data.byItself === true} />{/if}
    {#if data.problems > 0}
      <Badge variant="destructive" class="shrink-0" aria-label={fmt(copy.editor.nodeProblems, { count: data.problems })} data-testid="workflow-node-problems">{data.problems}</Badge>
    {/if}
  </div>
  {#if data.empty && !data.run}
    <p class="text-muted-foreground px-3 text-xs" data-testid="workflow-frame-empty">{copy.editor.repeatEmpty}</p>
  {/if}
  <Handle type="source" position={Position.Bottom} class="!bg-muted-foreground !size-2.5" />
</div>
