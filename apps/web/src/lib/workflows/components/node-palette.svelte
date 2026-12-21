<script lang="ts">
  /**
   * The node types, grouped, from the registry in `@pdmux/core`. Used by "Add node" and
   * by the "+" on an edge; `triggers` is off on an edge, since nothing leads into one.
   *
   * `cleanup` offers the clean-up's entry, which a workflow has at most once and which
   * nothing leads into either. `only` narrows the list to the kinds that may follow where
   * the step goes: after a clean-up step, the few a clean-up runs, with a line saying why.
   * `ends` is off on an edge too: a hand-over put between two steps would have one after it.
   */
  import { CLEANUP_ENTRY_TYPE, HANDOFF_TYPE, isTriggerType, type WorkflowBlock } from "@pdmux/core";
  import { availableBlocks, BLOCK_CALL } from "../local-blocks";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { NODE_TYPE_ORDER } from "../graph";
  import { nodeIcon } from "../node-icons";
  import { paletteGroup, typeLabel } from "../node-form";

  let {
    triggers = true,
    cleanup = false,
    ends = true,
    only = null,
    note = "cleanup",
    blocks = [],
    onPick,
  }: {
    triggers?: boolean;
    cleanup?: boolean;
    ends?: boolean;
    only?: readonly string[] | null;
    /** Why `only` limits the kinds: after a clean-up step, or inside a repeat group. */
    note?: "cleanup" | "repeat";
    blocks?: readonly WorkflowBlock[];
    onPick: (type: string, block?: WorkflowBlock) => void;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const choices = $derived(availableBlocks(blocks, only));
  const BlockIcon = nodeIcon(BLOCK_CALL);
  const GROUPS = ["triggers", "session", "agent", "host", "issues", "claims", "flow", "cleanup"] as const;
  function offered(type: string): boolean {
    // Nothing follows a hand-over, so it is never put on a line: not even inside a group.
    if (only) return only.includes(type) && (ends || type !== HANDOFF_TYPE);
    if (type === CLEANUP_ENTRY_TYPE) return cleanup;
    if (type === HANDOFF_TYPE) return ends;
    return triggers || !isTriggerType(type);
  }
  const groups = $derived(
    GROUPS.map((group) => ({ group, types: NODE_TYPE_ORDER.filter((type) => paletteGroup(type) === group && offered(type)) })).filter(({ types }) => types.length > 0),
  );
</script>

<!-- `grid-cols-1` lets the column shrink to the popover: an `auto` track grows to the
     longest description, which then ran past the edge instead of truncating. -->
<div class="grid grid-cols-1 gap-2" data-testid="workflow-palette" data-only={only ? note : undefined}>
  {#if only && note === "repeat"}<p class="text-muted-foreground px-2 pt-1 text-xs" data-testid="workflow-palette-repeat-note">{copy.editor.repeatOnly}</p>
  {:else if only}<p class="text-muted-foreground px-2 pt-1 text-xs" data-testid="workflow-palette-cleanup-note">{copy.editor.cleanupOnly}</p>{/if}
  {#if choices.length}
    <div class="grid grid-cols-1 gap-0.5">
      <p class="text-muted-foreground px-2 pt-1 text-xs font-medium">{copy.blocks.title}</p>
      {#each choices as block (block.id)}
        <Button variant="ghost" class="min-h-9 w-full min-w-0 justify-start gap-2 px-2 py-1.5 font-normal pointer-coarse:min-h-11"
          data-testid="workflow-block-pick" data-block={block.id} onclick={() => onPick(BLOCK_CALL, block)}>
          <BlockIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          <span class="truncate">{block.name || block.id}</span>
        </Button>
      {/each}
    </div>
  {/if}
  {#each groups as { group, types } (group)}
    <div class="grid grid-cols-1 gap-0.5">
      <p class="text-muted-foreground px-2 pt-1 text-xs font-medium">{copy.editor.groups[group]}</p>
      {#each types as type (type)}
        {@const Icon = nodeIcon(type)}
        <Button
          variant="ghost"
          class="h-auto min-h-9 w-full min-w-0 justify-start gap-2 px-2 py-1.5 text-left font-normal whitespace-normal pointer-coarse:min-h-11"
          data-testid="workflow-palette-item"
          data-node-type={type}
          onclick={() => onPick(type)}
        >
          <Icon class="text-muted-foreground size-4 shrink-0" />
          <span class="min-w-0 flex-1">
            <span class="block truncate">{typeLabel(type, copy)}</span>
            <span class="text-muted-foreground block truncate text-xs">{(copy.nodeTypes as Record<string, { description: string }>)[type]?.description ?? ""}</span>
          </span>
        </Button>
      {/each}
    </div>
  {/each}
</div>
