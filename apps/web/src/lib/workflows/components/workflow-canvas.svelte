<script lang="ts">
  /**
   * The workflow graph, drawn with Svelte Flow.
   *
   * ⚠ THE DEFINITION IS THE SOURCE; THE LIBRARY'S ARRAYS ARE A VIEW OF IT. They are
   * rebuilt whenever the definition or its issues change, and every meaningful thing the
   * library reports — a drag that ended, a connection, a delete key — is handed up as
   * an event for the editor to turn into a new definition (`graph.ts`). The library
   * never adds an edge on its own (`onbeforeconnect` returns false): an edge it made
   * would be one `parseWorkflow` never saw.
   *
   * Read-only when `editable` is false, with `statuses` colouring the cards — the run
   * screen draws a run with this same component.
   */
  import { onMount, untrack, type Snippet } from "svelte";
  import { Background, Panel, SvelteFlow, SvelteFlowProvider, type AriaLabelConfig, type Connection } from "@xyflow/svelte";
  import "@xyflow/svelte/dist/style.css";
  import { mode } from "mode-watcher";
  import type { WorkflowBlock, WorkflowDefinition, WorkflowEdge as DefinitionEdge } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { provideCanvasActions } from "../canvas-context";
  import { toFlowEdges, toFlowNodes, type NodeRunMark, type WorkflowFlowEdge, type WorkflowFlowNode } from "../canvas-model";
  import type { IssueIndex, Point } from "../graph";
  import CanvasControls from "./canvas-controls.svelte";
  import WorkflowEdge from "./workflow-edge.svelte";
  import WorkflowNode from "./workflow-node.svelte";
  import RepeatFrame from "./repeat-frame.svelte";

  let {
    definition,
    issues,
    editable = false,
    statuses,
    taken = [],
    fitKey = 0,
    reveal = null,
    zoomCard = true,
    tools,
    arranged = false,
    crowded = 0,
    onTidy,
    onNodeClick,
    onPaneClick,
    onConnect,
    onMove,
    onDelete,
    onInsert,
    onEdgeCondition,
    onEdgeMain,
  }: {
    definition: WorkflowDefinition;
    issues: IssueIndex;
    editable?: boolean;
    statuses?: ReadonlyMap<string, NodeRunMark>;
    /** On a run's canvas: the default branches the run took, drawn as lines of their own style. */
    taken?: readonly DefinitionEdge[];
    fitKey?: number;
    /** A node to pan into view, asked again whenever `key` changes. */
    reveal?: { id: string; key: number } | null;
    /** Whether the zoom card is drawn (it is hidden on a phone while the node panel is open). */
    zoomCard?: boolean;
    /** The editor's tools, floated in a card at the canvas's top-left. */
    tools?: Snippet;
    /** The workflow arranges itself: the cards stay where the rule puts them and are not dragged. */
    arranged?: boolean;
    /** How many cards touch or overlap another (`crowdedCards`); the controls say so and offer a tidy-up. */
    crowded?: number;
    onTidy?: () => void;
    onNodeClick?: (id: string) => void;
    onPaneClick?: () => void;
    onConnect?: (from: string, to: string) => void;
    onMove?: (positions: Map<string, Point>) => void;
    onDelete?: (nodeIds: string[], edgeIds: string[]) => void;
    onInsert?: (edgeId: string, type: string, block?: WorkflowBlock) => void;
    onEdgeCondition?: (edgeId: string, when: string) => void;
    onEdgeMain?: (edgeId: string, on: boolean) => void;
  } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.workflows.editor.canvasWords);
  const ariaLabelConfig = $derived<Partial<AriaLabelConfig>>({
    "node.a11yDescription.default": words.selectNode,
    "node.a11yDescription.keyboardDisabled": [words.selectNode, editable && !arranged && words.move, editable && words.remove].filter(Boolean).join(" "),
    "node.a11yDescription.ariaLiveMessage": ({ x, y }) => fmt(words.moved, { x, y }),
    "edge.a11yDescription.default": editable ? `${words.selectEdge} ${words.remove}` : words.selectEdge,
    "handle.ariaLabel": words.handle,
  });
  const nodeTypes = { workflow: WorkflowNode, repeat: RepeatFrame };
  const edgeTypes = { workflow: WorkflowEdge };

  let nodes = $state.raw<WorkflowFlowNode[]>([]);
  let initialized = $state(false);
  let edges = $state.raw<WorkflowFlowEdge[]>([]);

  $effect(() => {
    const next = { definition, issues, statuses, taken, copy: i18n.t.workflows, locale: i18n.locale };
    untrack(() => {
      nodes = toFlowNodes(next.definition, next.issues, next.copy, nodes, next.statuses, next.locale);
      edges = toFlowEdges(next.definition, next.issues, next.copy, edges, next.locale, next.taken);
    });
  });

  /** The card under a mouse pointer (a finger has no hover), for the folded names of its lines. */
  let hoveredNode = $state<string | null>(null);
  const selectedNode = $derived(nodes.find((node) => node.selected && node.type === "workflow")?.id ?? null);

  provideCanvasActions({
    activeNode: () => hoveredNode ?? selectedNode,
    get editable() {
      return editable;
    },
    get blocks() { return definition.blocks ?? []; },
    insert: (edgeId, type, block) => onInsert?.(edgeId, type, block),
    setCondition: (edgeId, when) => onEdgeCondition?.(edgeId, when),
    setMain: (edgeId, on) => onEdgeMain?.(edgeId, on),
    removeEdge: (edgeId) => onDelete?.([], [edgeId]),
  });

  function connect(connection: Connection): false {
    if (editable && connection.source !== connection.target) onConnect?.(connection.source, connection.target);
    return false;
  }

  function dragStopped({ nodes: dragged }: { nodes: WorkflowFlowNode[] }): void {
    if (!editable || dragged.length === 0) return;
    // A card in a repeat group's frame is placed relative to the frame: the definition keeps where it is on the canvas.
    const frames = new Map(nodes.filter((node) => node.type === "repeat").map((node) => [node.id, node.position] as const));
    const absolute = (node: WorkflowFlowNode): Point => {
      const frame = node.parentId ? frames.get(node.parentId) : undefined;
      return frame ? { x: frame.x + node.position.x, y: frame.y + node.position.y } : node.position;
    };
    onMove?.(new Map(dragged.map((node) => [node.id, absolute(node)] as const)));
  }

  function deleted({ nodes: gone, edges: cut }: { nodes: WorkflowFlowNode[]; edges: WorkflowFlowEdge[] }): void {
    if (!editable) return;
    onDelete?.(gone.map((node) => node.id), cut.map((edge) => edge.id));
  }
  /**
   * Svelte Flow draws its nodes only in the browser: the server's page had an empty pane with
   * its zoom card at 100%, which read as a graph with nothing in it (a run's 320px card, 2026-12).
   * Until the browser takes over, the frame says the graph is being drawn.
   */
  let drawn = $state(false);
  onMount(() => (drawn = true));
</script>

<!--
  The theme reaches the library through its own variables, set to shadcn's tokens, so
  the canvas follows light and dark with the rest of the app instead of its defaults.
-->
<div
  class="relative h-full min-h-0 w-full"
  role="group"
  aria-label={i18n.t.workflows.editor.canvas}
  data-testid="workflow-canvas"
  style="--xy-background-color: var(--color-surface-recess); --xy-edge-stroke: var(--color-muted-foreground); --xy-edge-stroke-selected: var(--color-primary); --xy-connectionline-stroke: var(--color-primary); --xy-handle-border-color: var(--color-background); --xy-attribution-background-color: transparent; --xy-background-pattern-color: var(--color-border);"
>
  {#if !drawn}
    <p class="text-muted-foreground flex h-full items-center justify-center text-xs" data-testid="workflow-canvas-loading">{i18n.t.workflows.canvasLoading}</p>
  {:else}
  <SvelteFlowProvider>
    <SvelteFlow
      bind:nodes
      bind:edges
      {ariaLabelConfig}
      {nodeTypes}
      {edgeTypes}
      fitView
      fitViewOptions={{ padding: { top: "60px", bottom: "64px", left: "24px", right: "24px" }, maxZoom: 1 }}
      minZoom={0.2}
      maxZoom={1.5}
      forceColorMode={mode.current === "dark" ? "dark" : "light"}
      nodesDraggable={editable && !arranged}
      nodesConnectable={editable}
      elementsSelectable
      deleteKey={editable ? ["Backspace", "Delete"] : null}
      onbeforeconnect={connect}
      onnodedragstop={dragStopped}
      ondelete={deleted}
      onnodeclick={({ node }) => onNodeClick?.(node.id)}
      onnodepointerenter={({ node, event }) => (hoveredNode = event.pointerType === "touch" ? null : node.id)}
      onnodepointerleave={() => (hoveredNode = null)}
      onpaneclick={() => onPaneClick?.()}
      oninit={() => (initialized = true)}
      isValidConnection={(connection) => connection.source !== connection.target}
    >
      <Background gap={16} />
      {#if tools}
        <Panel position="top-left" class="!m-2">
          <div class="bg-card flex items-center gap-0.5 rounded-lg border p-0.5 shadow-xs" role="toolbar" aria-label={i18n.t.workflows.editor.tools} data-testid="workflow-canvas-tools">
            {@render tools()}
          </div>
        </Panel>
      {/if}
      <CanvasControls {fitKey} {initialized} {reveal} {zoomCard} {arranged} {crowded} {onTidy} {editable} />
    </SvelteFlow>
  </SvelteFlowProvider>
  {/if}
</div>
