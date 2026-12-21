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
   * A name that has no clear place on its line is folded: the line shows the "+" alone (a small dot where nothing can be
   * inserted), and the name is drawn whole above everything while the line or its source card is hovered, focused or
   * selected (on touch: selected). The name stays in the accessible name and the tooltip either way.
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
  /** The pointer is over the line's label, or focus is in it: a folded name is shown while either holds. */
  let near = $state(false);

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
    const { path, label } = roundedPath(routePoints(route, { x: sourceX, y: sourceY }, { x: targetX, y: targetY }), 8, route.kind === "straight" ? route.labelY : route.label);
    return [path, label.x, label.y];
  });
  const when = $derived(data?.when ?? "success");
  const lineStyle = $derived.by((): string | undefined => {
    if ((data?.problems ?? 0) > 0) return "stroke: var(--color-destructive); stroke-width: 2";
    if (data?.inherited) return "stroke-dasharray: 1 5; stroke-linecap: round; stroke-width: 2";
    return when === "failure" ? "stroke-dasharray: 6 4" : undefined;
  });
  const showChip = $derived(when !== "success" || selected === true || (data?.problems ?? 0) > 0 || data?.inherited === true);
  /** The name has no clear place on its line (layout.ts), so the line shows the "+" alone and the name on demand. */
  const folded = $derived(showChip && fits(data?.route) && data?.route?.folded === true);
  const revealed = $derived(folded && (near || selected === true || actions.activeNode() === source));
  /** Keeps a revealed name whole on the canvas: it is centred on the plus, which may be at the canvas's edge. */
  let revealBox = $state<HTMLElement>();
  let shift = $state(0);
  $effect(() => {
    if (!revealed || !revealBox) {
      shift = 0;
      return;
    }
    const box = revealBox;
    shift = 0;
    // After the unshifted box is drawn: measure it against the canvas, and move it by the overflow in its own (zoomed) pixels.
    const frame = requestAnimationFrame(() => {
      const bounds = box.closest(".svelte-flow")?.getBoundingClientRect();
      if (!bounds) return;
      const rect = box.getBoundingClientRect();
      const zoom = box.offsetWidth > 0 ? rect.width / box.offsetWidth : 1;
      const over = rect.right - (bounds.right - 4);
      const under = bounds.left + 4 - rect.left;
      shift = (over > 0 ? -over : under > 0 ? under : 0) / zoom;
    });
    return () => cancelAnimationFrame(frame);
  });
  const label = $derived(data?.inherited ? fmt(copy.runView.defaultBranch, { branch: data.label }) : (data?.label ?? when));
</script>

  {#snippet name()}
      {#if actions.editable}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                variant={(data?.problems ?? 0) > 0 ? "destructive" : "outline"}
                size="xs"
                class="bg-background dark:bg-background dark:hover:bg-background tap-area h-6 max-w-60 rounded-full text-2xs pointer-coarse:h-9"
                aria-label={`${fmt(copy.editor.edgeMenu, { from: source, to: target })}: ${label}`}
                title={label}
                data-testid="workflow-edge-condition"
              ><span class="truncate">{label}</span></Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content>
            <DropdownMenu.Label>{copy.editor.condition}</DropdownMenu.Label>
            <DropdownMenu.RadioGroup value={when} onValueChange={(value) => value && actions.setCondition(id, value)}>
              {#each data?.conditions ?? [] as option (option.id)}
                <DropdownMenu.RadioItem value={option.id} data-testid="workflow-edge-condition-option" data-when={option.id}>{option.label}</DropdownMenu.RadioItem>
              {/each}
            </DropdownMenu.RadioGroup>
            {#if when !== "failure"}
              <DropdownMenu.Separator />
              <DropdownMenu.CheckboxItem checked={data?.main === true} onCheckedChange={(on) => actions.setMain(id, on)} data-testid="workflow-edge-main">{copy.editor.edgeMain}</DropdownMenu.CheckboxItem>
            {/if}
            <DropdownMenu.Separator />
            <DropdownMenu.Item variant="destructive" onSelect={() => actions.removeEdge(id)} data-testid="workflow-edge-delete"><PopupIcon icon={Trash2Icon} />{copy.editor.deleteEdge}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {:else}
        <span class={["bg-background block max-w-60 truncate rounded-full border px-2 py-0.5 text-2xs", data?.inherited && "border-dotted"]} title={label} data-testid="workflow-edge-label">{label}</span>
      {/if}
  {/snippet}

<BaseEdge {id} path={geometry[0]} {markerEnd} style={lineStyle} />
<EdgeLabel x={geometry[1]} y={geometry[2]} class={["nodrag nopan", revealed && "z-[2000]"]} transparent>
  <div
    class="relative flex items-center gap-1"
    role="group"
    onpointerenter={(event) => (near = event.pointerType !== "touch")}
    onpointerleave={() => (near = false)}
    onfocusin={() => (near = true)}
    onfocusout={() => (near = false)}
    data-folded={folded ? "true" : undefined}
    data-testid="workflow-edge" data-edge-id={id} data-source={source} data-target={target} data-when={when} data-route={fits(data?.route) ? data?.route?.kind : "curve"} data-inherited={data?.inherited ? "true" : undefined}>
    {#if folded}
      {#if revealed}
        <div bind:this={revealBox} class="bg-background absolute bottom-full left-1/2 z-[2000] mb-1 rounded-full shadow-md" style:transform="translateX(calc(-50% + {shift}px))" data-testid="workflow-edge-reveal">{@render name()}</div>
      {/if}
    {:else if showChip}
      {@render name()}
    {/if}
    {#if folded && !actions.editable}
      <span class="bg-muted-foreground block size-2 rounded-full" role="img" aria-label={label} title={label} data-testid="workflow-edge-dot"></span>
    {/if}
    {#if actions.editable}
      <Popover.Root bind:open={inserting}>
        <Popover.Trigger>
          {#snippet child({ props })}
            <Button {...props} variant="outline" size="icon-xs" class="bg-background dark:bg-background dark:hover:bg-background tap-area rounded-full pointer-coarse:size-9" aria-label={folded ? `${label}: ${copy.editor.insertHere}` : copy.editor.insertHere} title={folded ? label : undefined} data-testid="workflow-edge-insert">
              <PlusIcon class="size-3" aria-hidden="true" />
            </Button>
          {/snippet}
        </Popover.Trigger>
        <Popover.Content class="w-72 p-1 max-h-[min(60dvh,var(--bits-popover-content-available-height))] overflow-y-auto" data-testid="workflow-edge-insert-menu">
          <NodePalette blocks={actions.blocks} triggers={false} ends={false} only={data?.cleanup ? CLEANUP_STEP_TYPES : data?.inside ? REPEAT_STEP_TYPES : null} note={data?.inside ? "repeat" : "cleanup"} onPick={(type, block) => { inserting = false; actions.insert(id, type, block); }} />
        </Popover.Content>
      </Popover.Root>
    {/if}
  </div>
</EdgeLabel>
