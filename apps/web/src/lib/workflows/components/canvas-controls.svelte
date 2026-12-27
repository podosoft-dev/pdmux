<script lang="ts">
  /**
   * Zoom and fit, a floating card at the canvas's bottom-left, drawn with the app's buttons
   * rather than the canvas library's own control bar: controls are shadcn here
   * (ui-changes.md). Lives inside the canvas so it can reach the viewport; `fitKey`
   * changing asks for a fit (after a tidy-up), `reveal` changing pans a node into view.
   *
   * ⚠ THE FIRST VIEW IS ONE A PERSON CAN READ. Fitting a 21-step workflow into the canvas
   * drew it at a third of its size, card titles at 4 px (2026-12-12). When the whole graph
   * does not fit at `READABLE_ZOOM`, it opens at that size from its top, centred when it is
   * narrow enough and from its left (where the main path runs) when it is not. The fit
   * button still shows all of it.
   *
   * ⚠ THE TOOL CARDS FLOAT OVER THE GRAPH. The left edge a view starts from is measured from
   * the top-left tool card, and a fit leaves the bottom card's height free, so neither card
   * covers the first node or the last.
   *
   * ⚠ THE VIEW NEVER MOVES UNDER A PRESS. The graph follows the run by itself, and a step pressed while it moved
   * was not under the finger any more when it was let go: nothing was picked. What the page moves goes through
   * `moveView`, which waits for the press to end and goes on afterwards.
   */
  import { Panel, useSvelteFlow, useViewport } from "@xyflow/svelte";
  import MaximizeIcon from "@lucide/svelte/icons/maximize";
  import MinusIcon from "@lucide/svelte/icons/minus";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { revealOffset } from "../canvas-view";
  import { watchPress, type HeldPress } from "../held-press";

  let {
    fitKey = 0,
    initialized = false,
    reveal = null,
    zoomCard = true,
    arranged = false,
    crowded = 0,
    editable = false,
    onTidy,
  }: {
    fitKey?: number;
    initialized?: boolean;
    /** The node to keep in view; a new `key` asks again (after the canvas changed size). */
    reveal?: { id: string; key: number } | null;
    /** The zoom card; a phone with the node panel open has no room for it. */
    zoomCard?: boolean;
    /** The workflow arranges itself: a quiet word says so. */
    arranged?: boolean;
    /** Cards that touch or overlap, from `crowdedCards`; 0 says nothing. */
    crowded?: number;
    editable?: boolean;
    onTidy?: () => void;
  } = $props();
  const flow = useSvelteFlow();
  const viewport = useViewport();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.editor);
  let seen = 0;
  let revealed = 0;
  let opened = false;
  /** The opening view being drawn: a reveal waits for it, or it would pan a view that is about to be replaced. */
  let opening: Promise<void> = Promise.resolve();
  let anchor: HTMLElement | undefined = $state();
  const READABLE_ZOOM = 0.75;
  const PADDING = 24;
  /** Room a fit leaves above and below the graph for the two floating cards. */
  const FIT_PADDING = { top: "60px", bottom: "64px", left: "24px", right: "24px" } as const;

  function pane(): DOMRect | undefined {
    return anchor?.closest(".svelte-flow")?.getBoundingClientRect();
  }

  /** Where a graph wider than the pane starts: right of the top-left tool card. */
  function leftEdge(): number {
    const box = pane();
    const tools = anchor?.closest(".svelte-flow")?.querySelector("[data-testid='workflow-canvas-tools']")?.getBoundingClientRect();
    if (!box || !tools) return 64;
    return tools.right - box.left + 16;
  }

  function fit(duration?: number): Promise<boolean> {
    return flow.fitView({ padding: FIT_PADDING, maxZoom: 1, ...(duration ? { duration } : {}) });
  }

  type Move = (current: () => boolean) => Promise<unknown>;
  let press: HeldPress | undefined;
  let turn = 0;
  let moving: Move | null = null;

  /** Moves the view for the page, never under a press. A later move takes the place of one that still waits. */
  async function moveView(move: Move, wanted: () => boolean = () => true): Promise<void> {
    const mine = ++turn;
    await press?.over();
    if (mine !== turn || !wanted()) return;
    moving = move;
    await move(() => mine === turn);
    if (mine === turn) moving = null;
  }

  /** A press on a moving view stops it there. It goes on after the press, unless the person moved the view meanwhile. */
  function pressed(): void {
    const cut = moving;
    if (!cut) return;
    moving = null;
    const at = flow.getViewport();
    void flow.setViewport(at);
    void moveView(cut, () => {
      const now = flow.getViewport();
      return now.x === at.x && now.y === at.y && now.zoom === at.zoom;
    });
  }

  $effect(() => {
    const area = anchor?.closest<HTMLElement>(".svelte-flow");
    if (!area) return;
    const watched = watchPress(area, pressed);
    press = watched;
    return () => {
      turn++;
      press = undefined;
      watched.stop();
    };
  });

  async function openView(current: () => boolean): Promise<void> {
    await fit();
    if (!current()) return;
    if (flow.getViewport().zoom >= READABLE_ZOOM) return;
    const box = pane();
    const nodes = flow.getNodes();
    if (!box || nodes.length === 0) return;
    const bounds = flow.getNodesBounds(nodes);
    const width = bounds.width * READABLE_ZOOM;
    const left = leftEdge();
    const x = width + left + PADDING <= box.width ? (box.width - width) / 2 - bounds.x * READABLE_ZOOM : left - bounds.x * READABLE_ZOOM;
    await flow.setViewport({ x: Math.max(x, left - bounds.x * READABLE_ZOOM), y: PADDING - bounds.y * READABLE_ZOOM, zoom: READABLE_ZOOM });
  }

  /** Pans the least distance that brings `id` inside the pane, at the same zoom. */
  async function revealNode(id: string): Promise<void> {
    const box = pane();
    const node = flow.getInternalNode(id);
    if (!box || !node) return;
    const view = flow.getViewport();
    const width = node.measured.width ?? 0;
    const height = node.measured.height ?? 0;
    const { x, y } = node.internals.positionAbsolute;
    const card = { left: view.x + x * view.zoom, top: view.y + y * view.zoom, width: width * view.zoom, height: height * view.zoom };
    const shift = revealOffset(card, { width: box.width, height: box.height }, { left: leftEdge(), top: 16, right: 16, bottom: zoomCard ? (editable && (arranged || crowded > 0) ? 96 : 64) : 16 });
    if (shift.x === 0 && shift.y === 0) return;
    await flow.setViewport({ x: view.x + shift.x, y: view.y + shift.y, zoom: view.zoom }, { duration: 200 });
  }

  $effect(() => {
    if (!initialized || opened) return;
    opened = true;
    requestAnimationFrame(() => {
      opening = moveView(openView);
    });
  });

  $effect(() => {
    if (fitKey === seen) return;
    seen = fitKey;
    // After the rebuilt nodes are measured, not in the same tick as the change.
    requestAnimationFrame(() => void moveView(() => fit(200)));
  });

  $effect(() => {
    const target = reveal;
    if (!target || !initialized || target.key === revealed) return;
    revealed = target.key;
    // Two frames: the panel that narrowed the canvas is laid out in the first, the pane in the second.
    requestAnimationFrame(() => requestAnimationFrame(() => void opening.then(() => moveView(() => revealNode(target.id)))));
  });
</script>

<Panel position="bottom-left" class="!m-2">
  <span bind:this={anchor} class="hidden" aria-hidden="true"></span>
  {#if zoomCard}
  <!-- The notes are the zoom card's caption, so they have its surface and go with it (a phone with the node panel open hides both). -->
  <div class="bg-card flex w-fit max-w-[calc(100vw-1rem)] flex-col gap-0.5 rounded-lg border p-0.5 shadow-xs" data-testid="workflow-canvas-zoom">
    {#if arranged && editable}
      <p class="text-muted-foreground px-2 pt-1 text-xs" data-testid="workflow-arranged-note">{copy.arrangedNote}</p>
    {:else if crowded > 0 && editable}
      <div class="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pt-1 text-xs" data-testid="workflow-crowded-note" data-count={crowded}>
        <span>{fmt(copy.crowdedNote, { count: crowded })}</span>
        <Button variant="outline" size="xs" class="pointer-coarse:h-11" onclick={() => onTidy?.()} data-testid="workflow-crowded-tidy">{copy.tidy}</Button>
      </div>
    {/if}
    <div class="flex items-center justify-center gap-0.5" role="toolbar" aria-label={copy.viewTools}>
      <Button variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={copy.zoomOut} title={copy.zoomOut} data-testid="workflow-zoom-out" onclick={() => flow.zoomOut({ duration: 150 })}>
        <MinusIcon class="size-4" aria-hidden="true" />
      </Button>
      <span class="text-xs min-w-11 text-center tabular-nums" aria-label={copy.zoomLevel} data-testid="workflow-zoom-level">{Math.round(viewport.current.zoom * 100)}%</span>
      <Button variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={copy.zoomIn} title={copy.zoomIn} data-testid="workflow-zoom-in" onclick={() => flow.zoomIn({ duration: 150 })}>
        <PlusIcon class="size-4" aria-hidden="true" />
      </Button>
      <span class="bg-border mx-0.5 h-4 w-px" aria-hidden="true"></span>
      <Button variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={copy.fitView} title={copy.fitView} data-testid="workflow-fit" onclick={() => void fit(200)}>
        <MaximizeIcon class="size-4" aria-hidden="true" />
      </Button>
    </div>
  </div>
  {/if}
</Panel>
