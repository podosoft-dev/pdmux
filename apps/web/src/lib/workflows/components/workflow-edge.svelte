<script lang="ts">
  /**
   * A connection: the path, the condition it follows when that is not plain success,
   * and a "+" that puts a new node on it.
   *
   * The condition chip opens a menu of the conditions the source node can produce
   * (`edgeConditions`, the parser's list), so a person picks from what is valid instead
   * of typing a name. A plain success edge shows its chip only while selected, which
   * keeps an ordinary chain of steps free of labels.
   *
   * The line runs at right angles along the route the canvas model worked out from where
   * the cards are (layout.ts), so a branch steps out in the gap below its card and goes
   * down its own lane; the label sits where it steps out. While a card is being dragged the
   * route may no longer fit, and the line is the library's curve until it is dropped.
   * A `failure` line is dashed: the main path and its exits read apart at a glance.
   *
   * A default branch a run took (`data.inherited`, only on a run's canvas) is dotted and its
   * label says it is the default: nobody drew that line, and it must not read as one they did.
   */
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { BaseEdge, EdgeLabel, getBezierPath, type EdgeProps } from "@xyflow/svelte";
  import { CLEANUP_STEP_TYPES } from "@pdmux/core";
  import { REPEAT_STEP_TYPES } from "../graph";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { WorkflowFlowEdge } from "../canvas-model";
  import { roundedPath, routePoints, type EdgeRoute } from "../layout";
  import { useCanvasActions } from "../canvas-context";
  import NodePalette from "./node-palette.svelte";

  let { id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, selected, data }: EdgeProps<WorkflowFlowEdge> = $props();
  const actions = useCanvasActions();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let inserting = $state(false);

  /** Whether the route still fits the handles where they are now: a drag can move them past it. */
  function fits(route: EdgeRoute | undefined): route is EdgeRoute {
    if (!route) return false;
    if (route.kind === "straight") return Math.abs(targetX - sourceX) < 2;
    if (route.kind === "step") return sourceY < route.y && route.y < targetY;
    return sourceY < route.y1 && route.y1 <= route.y2 && route.y2 < targetY;
  }
  const geometry = $derived.by((): [string, number, number] => {
    const route = data?.route;
    if (!fits(route)) {
      const [path, x, y] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
      return [path, x, y];
    }
    const { path, label } = roundedPath(routePoints(route, { x: sourceX, y: sourceY }, { x: targetX, y: targetY }));
    return [path, label.x, label.y];
  });
  const when = $derived(data?.when ?? "success");
  const lineStyle = $derived.by((): string | undefined => {
    if ((data?.problems ?? 0) > 0) return "stroke: var(--color-destructive); stroke-width: 2";
    if (data?.inherited) return "stroke-dasharray: 1 5; stroke-linecap: round; stroke-width: 2";
    return when === "failure" ? "stroke-dasharray: 6 4" : undefined;
  });
  const showChip = $derived(when !== "success" || selected === true || (data?.problems ?? 0) > 0 || data?.inherited === true);
  const label = $derived(data?.inherited ? fmt(copy.runView.defaultBranch, { branch: data.label }) : (data?.label ?? when));
  // Beside the line instead of on it, clear of a sibling's label (`layout.ts`, `besideSiblings`).
  const beside = $derived.by((): string | undefined => {
    const route = data?.route;
    if (!fits(route) || route.kind !== "straight" || !route.beside) return undefined;
    return route.beside === "left" ? "translate: calc(-50% - 0.375rem) 0" : "translate: calc(50% + 0.375rem) 0";
  });
</script>

<BaseEdge {id} path={geometry[0]} {markerEnd} style={lineStyle} />
<EdgeLabel x={geometry[1]} y={geometry[2]} class="nodrag nopan" transparent>
  <div class="flex items-center gap-1" style={beside} data-testid="workflow-edge" data-edge-id={id} data-source={source} data-target={target} data-when={when} data-route={fits(data?.route) ? data?.route?.kind : "curve"} data-inherited={data?.inherited ? "true" : undefined}>
    {#if showChip}
      {#if actions.editable}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                variant={(data?.problems ?? 0) > 0 ? "destructive" : "outline"}
                size="xs"
                class="bg-background tap-area h-6 rounded-full text-2xs pointer-coarse:h-9"
                aria-label={fmt(copy.editor.edgeMenu, { from: source, to: target })}
                data-testid="workflow-edge-condition"
              >{label}</Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content>
            <DropdownMenu.Label>{copy.editor.condition}</DropdownMenu.Label>
            <DropdownMenu.RadioGroup value={when} onValueChange={(value) => value && actions.setCondition(id, value)}>
              {#each data?.conditions ?? [] as option (option.id)}
                <DropdownMenu.RadioItem value={option.id} data-testid="workflow-edge-condition-option" data-when={option.id}>{option.label}</DropdownMenu.RadioItem>
              {/each}
            </DropdownMenu.RadioGroup>
            <DropdownMenu.Separator />
            <DropdownMenu.Item variant="destructive" onSelect={() => actions.removeEdge(id)} data-testid="workflow-edge-delete"><PopupIcon icon={Trash2Icon} />{copy.editor.deleteEdge}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {:else}
        <span class={["bg-background rounded-full border px-2 py-0.5 text-2xs", data?.inherited && "border-dotted"]} data-testid="workflow-edge-label">{label}</span>
      {/if}
    {/if}
    {#if actions.editable}
      <Popover.Root bind:open={inserting}>
        <Popover.Trigger>
          {#snippet child({ props })}
            <Button {...props} variant="outline" size="icon-xs" class="bg-background tap-area rounded-full pointer-coarse:size-9" aria-label={copy.editor.insertHere} data-testid="workflow-edge-insert">
              <PlusIcon class="size-3" aria-hidden="true" />
            </Button>
          {/snippet}
        </Popover.Trigger>
        <Popover.Content class="w-72 p-1 max-h-[min(60dvh,var(--bits-popover-content-available-height))] overflow-y-auto" data-testid="workflow-edge-insert-menu">
          <NodePalette triggers={false} ends={false} only={data?.cleanup ? CLEANUP_STEP_TYPES : data?.inside ? REPEAT_STEP_TYPES : null} note={data?.inside ? "repeat" : "cleanup"} onPick={(type) => { inserting = false; actions.insert(id, type); }} />
        </Popover.Content>
      </Popover.Root>
    {/if}
  </div>
</EdgeLabel>
