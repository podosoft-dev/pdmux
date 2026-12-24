<script lang="ts">
  /** The settings panel of one node of a workflow the test hands over, as the editor docks it: beside the graph, or at the bottom of a phone. */
  import type { ProgramCaps, WorkflowDefinition } from "@pdmux/core";
  import NodePanel from "../../src/lib/workflows/components/node-panel.svelte";
  import type { HttpConnectionRow } from "../../src/lib/workflows/connections";
  import { WorkflowEditor } from "../../src/lib/workflows/editor-state.svelte";
  import { provideSettings } from "#lib/settings/settings-state.svelte.js";
  import type { ScopedHost } from "../../src/lib/workflows/node-form";
  import type { AiRow } from "#lib/ais/ais.js";
  interface Given { ais?: AiRow[] | null; definition: WorkflowDefinition; nodeId: string; programs: ProgramCaps[]; connections: HttpConnectionRow[]; hosts: ScopedHost[]; enabledAt: string; turn: number }
  let { ais = [], definition, nodeId, programs, connections, hosts, enabledAt, turn }: Given = $props();
  // As the app's shell does: the list of programs leads to their settings.
  provideSettings();
  // svelte-ignore state_referenced_locally
  const editor = new WorkflowEditor(definition, programs, connections, null, ais);
  // What the test reads of the draft, and the save it makes, are the editor's own.
  Object.assign(window, { workflowEditor: editor });
  let cancelled = $state(0);
  const nothing = (): void => undefined;
  const phone = innerWidth < 900;
</script>
<main class={["bg-background text-foreground flex h-dvh min-w-0 justify-end", phone ? "items-end" : "items-stretch"]} data-testid="part" data-turn={turn}>
  <NodePanel {editor} {nodeId} {hosts} {enabledAt} editable placement={phone ? "bottom" : "side"} workflow={{ id: "w1", onChanged: () => nothing }} onDeleteNode={nothing} onCancel={() => (cancelled += 1)} onApply={nothing} />
  <output class="sr-only start-0 top-0" data-testid="cancelled">{cancelled}</output>
  <!-- What a save would send of the step. -->
  <output class="sr-only start-0 top-0" data-testid="draft">{JSON.stringify(editor.node(nodeId)?.config)}</output>
  <output class="sr-only start-0 top-0" data-testid="draft-nodes">{JSON.stringify(Object.fromEntries(editor.draft.nodes.map(({ id, config }) => [id, config])))}</output>
</main>
