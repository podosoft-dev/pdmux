<script lang="ts">
  /**
   * One card on the canvas: icon, title, a line of what it will do, and its problems.
   *
   * The size is fixed (`NODE_WIDTH` × `NODE_HEIGHT`) because the auto-layout and
   * "insert on an edge" place cards by that size; a card that grew with its text would
   * land on its neighbour. Long text is truncated here and read in full in the sheet.
   */
  import { Handle, Position, type NodeProps } from "@xyflow/svelte";
  import UserPenIcon from "@lucide/svelte/icons/user-pen";
  import SplitIcon from "@lucide/svelte/icons/split";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { useCanvasActions } from "../canvas-context";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { WorkflowCardNode } from "../canvas-model";
  import { nodeIcon } from "../node-icons";
  import { stepTone } from "../run-model";
  import StepStatus from "./step-status.svelte";

  let { data, selected }: NodeProps<WorkflowCardNode> = $props();
  const i18n = getI18n();
  const actions = useCanvasActions();
  const Icon = $derived(nodeIcon(data.type));
  // Under a named card, the type says what it is; an unnamed one already shows the type.
  const detail = $derived(data.summary || (data.title !== data.typeLabel ? data.typeLabel : ""));
  /**
   * On a run's graph the second line is the step: its status as a word and its time,
   * because a colour alone says nothing to a reader who cannot tell the colours apart.
   * A node the run has not reached has no status and is drawn faint.
   */
  const onRun = $derived(data.status !== undefined);
  const tone = $derived(stepTone(data.status));
</script>


<div
  class={[
    "bg-card text-card-foreground flex h-full w-full flex-col justify-center gap-0.5 rounded-md border px-3 py-2 shadow-xs",
    data.problems > 0 || tone === "bad" ? "border-destructive" : selected ? "border-primary ring-primary/30 ring-2" : tone === "active" ? "border-primary" : "border-border",
    tone === "active" && !selected && "ring-primary/20 ring-2",
    data.trigger && "border-t-primary border-t-4",
    // The clean-up is its own group: its cards are drawn dashed, without a colour of their own.
    data.cleanup && "border-dashed",
    data.run && !onRun && "opacity-60",
    data.carried && "opacity-70",
  ]}
  data-testid="workflow-node"
  data-node-id={data.id}
  data-node-type={data.type}
  data-problems={data.problems}
  data-status={data.status}
  data-changed={data.changed ? "true" : undefined}
  data-carried={data.carried ? "true" : undefined}
  data-cleanup={data.cleanup ? "true" : undefined}
>
  {#if !(data.root ?? data.trigger)}<Handle type="target" position={Position.Top} class="!bg-muted-foreground !size-2.5" />{/if}
  <div class="flex min-w-0 items-center gap-2">
    <Icon class="text-muted-foreground size-4 shrink-0" />
    <span class="min-w-0 flex-1 truncate text-ui font-medium" title={data.title}>{data.title}</span>
    {#if data.changed}
      <!-- Not a control: a label that a person changed this step in the run. -->
      <span class="text-muted-foreground inline-flex shrink-0 items-center gap-0.5 text-2xs" title={i18n.t.workflows.runView.changedMark} data-testid="workflow-node-changed">
        <UserPenIcon class="size-3.5" aria-hidden="true" /><span aria-hidden="true">{i18n.t.workflows.runView.changed}</span><span class="sr-only">{i18n.t.workflows.runView.changedMark}</span>
      </span>
    {/if}
    {#if data.inherited && !data.run}
      <!-- Not a control: the branches it takes from the workflow's defaults, which are not drawn. Its panel lists them. -->
      {@const said = fmt(i18n.t.workflows.editor.inheritedMark, { count: data.inherited })}
      <span class="text-muted-foreground inline-flex shrink-0 items-center gap-0.5 text-2xs tabular-nums" title={said} data-testid="workflow-node-inherited" data-count={data.inherited}>
        <SplitIcon class="size-3.5" aria-hidden="true" /><span aria-hidden="true">{data.inherited}</span><span class="sr-only">{said}</span>
      </span>
    {/if}
    {#if data.outcomes && !data.run}
      <!-- Not a control: how many named ways out the command has. Its panel lists them. -->
      {@const said = fmt(i18n.t.workflows.editor.outcomesMark, { count: data.outcomes.count })}
      <span class={["inline-flex shrink-0 items-center gap-0.5 text-2xs tabular-nums", data.outcomes.unconnected > 0 ? "text-foreground" : "text-muted-foreground"]} title={said} data-testid="workflow-node-outcomes" data-count={data.outcomes.count} data-unconnected={data.outcomes.unconnected}>
        <GitBranchIcon class="size-3.5" aria-hidden="true" /><span aria-hidden="true">{data.outcomes.count}</span><span class="sr-only">{said}</span>
      </span>
    {/if}
    {#each data.again ?? [] as mark (mark.edgeId)}
      <!--
        A repeat group's "again": a return mark on the step, not a line back up to the frame,
        which would run across the cards the frame holds. Editing, it is the line's own menu.
      -->
      {@const said = fmt(i18n.t.workflows.editor.againMark, { branch: mark.label })}
      {#if actions.editable && !data.run}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button {...props} variant="outline" size="xs" class="nodrag tap-area h-5 max-w-24 shrink-0 gap-0.5 rounded-full px-1.5 text-2xs pointer-coarse:h-8" aria-label={said} title={said} data-testid="workflow-node-again" data-edge-id={mark.edgeId} data-when={mark.when}>
                <RotateCcwIcon class="size-3" aria-hidden="true" /><span class="truncate">{mark.label}</span>
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content>
            <DropdownMenu.Label>{i18n.t.workflows.editor.againWhen}</DropdownMenu.Label>
            <DropdownMenu.RadioGroup value={mark.when} onValueChange={(value) => value && actions.setCondition(mark.edgeId, value)}>
              {#each mark.conditions as option (option.id)}
                <DropdownMenu.RadioItem value={option.id} data-testid="workflow-node-again-option" data-when={option.id}>{option.label}</DropdownMenu.RadioItem>
              {/each}
            </DropdownMenu.RadioGroup>
            <DropdownMenu.Separator />
            <DropdownMenu.Item variant="destructive" onSelect={() => actions.removeEdge(mark.edgeId)} data-testid="workflow-node-again-delete"><PopupIcon icon={Trash2Icon} />{i18n.t.workflows.editor.againRemove}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {:else}
        <span class="text-muted-foreground inline-flex max-w-24 shrink-0 items-center gap-0.5 text-2xs" title={said} data-testid="workflow-node-again" data-edge-id={mark.edgeId} data-when={mark.when}>
          <RotateCcwIcon class="size-3.5 shrink-0" aria-hidden="true" /><span class="truncate" aria-hidden="true">{mark.label}</span><span class="sr-only">{said}</span>
        </span>
      {/if}
    {/each}
    {#if data.problems > 0}
      <Badge variant="destructive" class="shrink-0" aria-label={fmt(i18n.t.workflows.editor.nodeProblems, { count: data.problems })} data-testid="workflow-node-problems">{data.problems}</Badge>
    {/if}
  </div>
  {#if onRun}
    <div class="flex min-w-0 items-center gap-1.5" data-testid="workflow-node-run">
      <StepStatus status={data.status ?? ""} byItself={data.byItself === true} />
      {#if data.carried}
        <!-- One word, not a time: the step ran in the run this one continues. -->
        <span class="text-muted-foreground truncate text-xs" title={i18n.t.workflows.runView.carriedMark} data-testid="workflow-node-carried">{i18n.t.workflows.runView.carried}</span>
      {:else if data.elapsed}<span class="text-muted-foreground truncate text-xs tabular-nums" data-testid="workflow-node-elapsed">{data.elapsed}</span>{/if}
    </div>
  {:else if detail}<p class="text-muted-foreground min-w-0 truncate text-xs" title={detail} data-testid="workflow-node-detail">{detail}</p>{/if}
  <!-- A hand-over ends the run: no handle to draw a line out of it. -->
  {#if !data.end}<Handle type="source" position={Position.Bottom} class="!bg-muted-foreground !size-2.5" />{/if}
</div>
