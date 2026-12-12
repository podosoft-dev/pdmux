<script lang="ts">
  /**
   * Zoom and fit, drawn with the app's buttons rather than the canvas library's own
   * control bar: controls are shadcn here (ui-changes.md). Lives inside the canvas so
   * it can reach the viewport; `fitKey` changing asks for a fit (after a tidy-up).
   *
   * ⚠ THE FIRST VIEW IS ONE A PERSON CAN READ. Fitting a 21-step workflow into the canvas
   * drew it at a third of its size, card titles at 4 px (2026-12-12). When the whole graph
   * does not fit at `READABLE_ZOOM`, it opens at that size from its top, centred when it is
   * narrow enough and from its left (where the main path runs) when it is not. The fit
   * button still shows all of it.
   */
  import { Panel, useSvelteFlow } from "@xyflow/svelte";
  import MaximizeIcon from "@lucide/svelte/icons/maximize";
  import ZoomInIcon from "@lucide/svelte/icons/zoom-in";
  import ZoomOutIcon from "@lucide/svelte/icons/zoom-out";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  let { fitKey = 0, initialized = false }: { fitKey?: number; initialized?: boolean } = $props();
  const flow = useSvelteFlow();
  const i18n = getI18n();
  let seen = 0;
  let opened = false;
  let panel: HTMLElement | undefined = $state();
  const READABLE_ZOOM = 0.75;
  const PADDING = 24;
  /** Clear of these buttons, which sit over the canvas's left edge. */
  const LEFT = 64;

  async function openView(): Promise<void> {
    await flow.fitView({ padding: `${PADDING}px`, maxZoom: 1 });
    if (flow.getViewport().zoom >= READABLE_ZOOM) return;
    const pane = panel?.closest(".svelte-flow")?.getBoundingClientRect();
    const nodes = flow.getNodes();
    if (!pane || nodes.length === 0) return;
    const bounds = flow.getNodesBounds(nodes);
    const width = bounds.width * READABLE_ZOOM;
    const x = width + PADDING * 2 <= pane.width ? (pane.width - width) / 2 - bounds.x * READABLE_ZOOM : LEFT - bounds.x * READABLE_ZOOM;
    await flow.setViewport({ x, y: PADDING - bounds.y * READABLE_ZOOM, zoom: READABLE_ZOOM });
  }

  $effect(() => {
    if (!initialized || opened) return;
    opened = true;
    requestAnimationFrame(() => void openView());
  });

  $effect(() => {
    if (fitKey === seen) return;
    seen = fitKey;
    // After the rebuilt nodes are measured, not in the same tick as the change.
    requestAnimationFrame(() => void flow.fitView({ padding: "24px", duration: 200 }));
  });
</script>

<Panel position="bottom-left" class="!m-2 flex flex-col gap-1">
  <span bind:this={panel} class="hidden" aria-hidden="true"></span>
  <Button variant="outline" size="icon-sm" class="bg-background pointer-coarse:size-11" aria-label={i18n.t.workflows.editor.fitView} title={i18n.t.workflows.editor.fitView} data-testid="workflow-fit" onclick={() => flow.fitView({ padding: "24px", duration: 200 })}>
    <MaximizeIcon class="size-4" aria-hidden="true" />
  </Button>
  <Button variant="outline" size="icon-sm" class="bg-background pointer-coarse:size-11" aria-label={i18n.t.workflows.editor.zoomIn} title={i18n.t.workflows.editor.zoomIn} onclick={() => flow.zoomIn({ duration: 150 })}>
    <ZoomInIcon class="size-4" aria-hidden="true" />
  </Button>
  <Button variant="outline" size="icon-sm" class="bg-background pointer-coarse:size-11" aria-label={i18n.t.workflows.editor.zoomOut} title={i18n.t.workflows.editor.zoomOut} onclick={() => flow.zoomOut({ duration: 150 })}>
    <ZoomOutIcon class="size-4" aria-hidden="true" />
  </Button>
</Panel>
