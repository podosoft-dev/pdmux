<script lang="ts">
  /**
   * Zoom and fit, drawn with the app's buttons rather than the canvas library's own
   * control bar: controls are shadcn here (ui-changes.md). Lives inside the canvas so
   * it can reach the viewport; `fitKey` changing asks for a fit (after a tidy-up).
   */
  import { Panel, useSvelteFlow } from "@xyflow/svelte";
  import MaximizeIcon from "@lucide/svelte/icons/maximize";
  import ZoomInIcon from "@lucide/svelte/icons/zoom-in";
  import ZoomOutIcon from "@lucide/svelte/icons/zoom-out";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  let { fitKey = 0 }: { fitKey?: number } = $props();
  const flow = useSvelteFlow();
  const i18n = getI18n();
  let seen = 0;

  $effect(() => {
    if (fitKey === seen) return;
    seen = fitKey;
    // After the rebuilt nodes are measured, not in the same tick as the change.
    requestAnimationFrame(() => void flow.fitView({ padding: "24px", duration: 200 }));
  });
</script>

<Panel position="bottom-left" class="!m-2 flex flex-col gap-1">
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
