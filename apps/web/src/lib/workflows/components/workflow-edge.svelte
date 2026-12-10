<script lang="ts">
  /**
   * A connection: the path, the condition it follows when that is not plain success,
   * and a "+" that puts a new node on it.
   *
   * The condition chip opens a menu of the conditions the source node can produce
   * (`edgeConditions`, the parser's list), so a person picks from what is valid instead
   * of typing a name. A plain success edge shows its chip only while selected, which
   * keeps an ordinary chain of steps free of labels.
   */
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { BaseEdge, EdgeLabel, getBezierPath, type EdgeProps } from "@xyflow/svelte";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Popover from "#lib/components/ui/popover/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { WorkflowFlowEdge } from "../canvas-model";
  import { useCanvasActions } from "../canvas-context";
  import NodePalette from "./node-palette.svelte";

  let { id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, selected, data }: EdgeProps<WorkflowFlowEdge> = $props();
  const actions = useCanvasActions();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let inserting = $state(false);

  const geometry = $derived(getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition }));
  const when = $derived(data?.when ?? "success");
  const showChip = $derived(when !== "success" || selected === true || (data?.problems ?? 0) > 0);
</script>

<BaseEdge {id} path={geometry[0]} {markerEnd} style={(data?.problems ?? 0) > 0 ? "stroke: var(--color-destructive); stroke-width: 2" : undefined} />
<EdgeLabel x={geometry[1]} y={geometry[2]} class="nodrag nopan" transparent>
  <div class="flex items-center gap-1" data-testid="workflow-edge" data-edge-id={id} data-when={when}>
    {#if showChip}
      {#if actions.editable}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                variant={(data?.problems ?? 0) > 0 ? "destructive" : "outline"}
                size="xs"
                class="bg-background h-6 rounded-full text-[0.6875rem] pointer-coarse:h-9"
                aria-label={fmt(copy.editor.edgeMenu, { from: source, to: target })}
                data-testid="workflow-edge-condition"
              >{data?.label ?? when}</Button>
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
            <DropdownMenu.Item class="text-destructive" onSelect={() => actions.removeEdge(id)} data-testid="workflow-edge-delete"><PopupIcon icon={Trash2Icon} />{copy.editor.deleteEdge}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {:else}
        <span class="bg-background rounded-full border px-2 py-0.5 text-[0.6875rem]" data-testid="workflow-edge-label">{data?.label ?? when}</span>
      {/if}
    {/if}
    {#if actions.editable}
      <Popover.Root bind:open={inserting}>
        <Popover.Trigger>
          {#snippet child({ props })}
            <Button {...props} variant="outline" size="icon-xs" class="bg-background rounded-full pointer-coarse:size-9" aria-label={copy.editor.insertHere} data-testid="workflow-edge-insert">
              <PlusIcon class="size-3" aria-hidden="true" />
            </Button>
          {/snippet}
        </Popover.Trigger>
        <Popover.Content class="w-72 p-1 max-h-[min(60dvh,var(--bits-popover-content-available-height))] overflow-y-auto" data-testid="workflow-edge-insert-menu">
          <NodePalette triggers={false} onPick={(type) => { inserting = false; actions.insert(id, type); }} />
        </Popover.Content>
      </Popover.Root>
    {/if}
  </div>
</EdgeLabel>
