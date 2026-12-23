<script lang="ts">
  /** The run page itself over the run the spec answers with, and a terminal pane's menu over a session somebody typed into. */
  import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
  import type { TerminalPaneActionContext } from "@pdmux/ui";
  import TerminalPaneActions from "../../src/lib/dashboard/components/terminal-pane-actions.svelte";
  import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";
  import { NotePanel } from "../../src/lib/notes/note-panel.svelte";
  import type { HostView } from "../../src/lib/dashboard/types";
  import { workflowsApi } from "../../src/lib/workflows/api";
  import RunPage from "../../src/routes/(shell)/workflows/runs/[runId]/+page.svelte";
  import { Toaster } from "../../src/lib/components/ui/sonner/index.js";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";
  const query = new URLSearchParams(location.search);
  const at = (row: number): { x: number; y: number } => ({ x: 0, y: row * 110 });
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Fix an issue", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at(0) },
      { id: "pick", type: "session.pick", name: "Pick a session", config: { want: "idle", program: "claude" }, position: at(1) },
      { id: "first", type: "agent.prompt", name: "Fix the test", config: { text: "Fix the test" }, position: at(2) },
      { id: "turn", type: "agent.wait", name: "Wait for the turn", config: {}, position: at(3) },
      { id: "second", type: "agent.prompt", name: "Commit", config: { text: "Commit it" }, position: at(4) },
    ],
    edges: [["start", "pick"], ["pick", "first"], ["first", "turn"], ["turn", "second"]].map(([from, to], index) => ({ id: `e${index}`, from, to, when: "success" })),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const definition: WorkflowDefinition = parsed.definition;
  const data = async () => ({ run: await workflowsApi.getRun("run-1"), definition, programs: [], connections: [], phoneHint: innerWidth < 900, canManage: query.has("admin"), user: { id: query.get("user") ?? "owner" } }) as never;

  const lease = { leaseId: "l1", expiresAt: "2026-12-16T02:00:00Z", intervenedAt: "2026-12-16T00:04:05Z", intervenedBy: { source: "keys" }, ...(query.get("by") === "tool" ? {} : { run: { runId: "run-1", label: "OPS-1204", subject: true, tags: [] } }) };
  const host = { id: "h1", label: "build-1", sessions: [{ name: "w1", tmuxId: "$1", backend: "tmux", automation: { enabled: true, pending: null, lease } }] } as unknown as HostView;
  const actions = { slot: { id: "s1", kind: "tmux", hostId: "h1", tmuxId: "$1" }, index: 0, zoomed: false, scrollMode: false, canScrollback: true } as unknown as TerminalPaneActionContext;
  const noteSource = { notes: new NoteCounts(), notePanel: new NotePanel() };
</script>
<Toaster />
{#if query.get("part") === "pane"}
  <main class="bg-background text-foreground flex min-w-0 justify-end p-4" data-testid="part"><Tooltip.Provider><TerminalPaneActions {noteSource} {actions} {host} compact={innerWidth < 900} /></Tooltip.Provider></main>
{:else}
  {#await data() then loaded}
    <div class="bg-background text-foreground h-dvh min-w-0" data-testid="part"><RunPage data={loaded} params={{ runId: "run-1" }} form={null} /></div>
  {/await}
{/if}
