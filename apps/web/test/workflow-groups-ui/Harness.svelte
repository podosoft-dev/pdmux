<script lang="ts">
  /** The lock group's parts of the run page, a status board card and the workflow's settings, what says that a workflow paused itself, the workflow list, the run page, the trace panel, a judge's settings with the button that runs only it, the new-workflow window and the approvals inbox, with nothing behind them. */
  import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowConcurrency, type WorkflowPauseEnd } from "@pdmux/core";
  import { provideHostRows } from "#lib/dashboard/host-rows.svelte.js";
  import { provideWorkflowApprovals, WorkflowApprovals } from "#lib/workflows/approvals.svelte.js";
  import ApprovalInbox from "../../src/lib/workflows/components/approval-inbox.svelte";
  import TemplateGallery from "../../src/lib/workflows/components/template-gallery.svelte";
  import { waitingRows } from "./inbox.fixture";
  import ConcurrencySettings from "../../src/lib/workflows/components/concurrency-settings.svelte";
  import NodePanel from "../../src/lib/workflows/components/node-panel.svelte";
  import PauseSettings from "../../src/lib/workflows/components/pause-settings.svelte";
  import RunGroupWait from "../../src/lib/workflows/components/run-group-wait.svelte";
  import ListColumn from "../../src/lib/workflows/components/workflow-list-column.svelte";
  import TracePanel from "../../src/lib/workflows/components/trace-panel.svelte";
  import ListPage from "../../src/routes/(shell)/workflows/+page.svelte";
  import RunPage from "../../src/routes/(shell)/workflows/runs/[runId]/+page.svelte";
  import WorkflowRuns from "../../src/lib/workflows/components/workflow-runs.svelte";
  import WorkflowPaused from "../../src/lib/workflows/components/workflow-paused.svelte";
  import { getI18n } from "../../src/lib/i18n/index.js";
  import { WorkflowEditor } from "../../src/lib/workflows/editor-state.svelte";
  import type { WorkflowRunView, WorkflowSummary } from "../../src/lib/workflows/types";
  const query = new URLSearchParams(location.search);
  const copy = getI18n().t.workflows;
  const now = Date.parse("2026-12-16T03:21:07Z");
  const blocker = (n: number, workflowName: string, status: "running" | "needs-attention" | "failed" | "queued") => ({ runId: `0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0${n}`, workflowId: `w${n}`, workflowName, status, mode: "exclusive" as const });
  const run = {
    id: "run", status: "queued", revision: 3,
    group: { name: "release-of-the-customer-portal-production-cluster", mode: "shared", state: "waiting", since: "2026-12-16T00:00:00Z", expiresAt: "2026-12-17T00:00:00Z",
      // `?shared=4`: as the server answers somebody the run is shared with, how many are ahead and not which.
      ...(query.has("shared") ? { ahead: Number(query.get("shared")) } : {}),
      blockedBy: query.has("shared") ? [] : [blocker(1, "Deploy the customer portal to production after the nightly build has passed on every host", "needs-attention"), blocker(2, "Migrate", "queued"), blocker(3, "Deploy", "queued"), blocker(4, "Clean", "queued")] },
  } as unknown as WorkflowRunView;
  /** A reason as long as one is kept, with what must not be drawn as it is. */
  const reason = `Ship it: the release\u202e is half out\nexit code 1: ${"could not reach build-agent-07.example.test over port 8443, ".repeat(9)}`.slice(0, 499) + "🚢";
  const off = (extra: Partial<WorkflowSummary>) => ({ id: "w1", name: "Deploy", enabled: false, paused: { at: "2026-12-16T01:02:03Z", runId: "0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c01", reason }, heldRuns: 12, ...extra }) as unknown as WorkflowSummary;
  const at = { x: 0, y: 0 };
  const hostId = "11111111-1111-4111-8111-111111111111";
  const judged = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Plan check", inputs: [{ key: "target", label: "Target", type: "string", default: "web" }],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "read", type: "host.exec", name: "Read the plan of the customer portal's move", config: { hostId, command: "cat", args: ["plan.md"] }, position: at },
      { id: "judge", type: "agent.judge", config: { hostId, prompt: "Is this plan for {{ inputs.target }} ready?\n{{ nodes.read.output.stdout }}", choices: [{ id: "ready", label: "Good to go", description: "Every step has a test" }, { id: "hold", description: "Something is missing" }] }, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "read", when: "success" }, { id: "e2", from: "read", to: "judge", when: "success" }],
  });
  const editor = judged.ok ? new WorkflowEditor(judged.definition) : null;
  const runs = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Nightly fix", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, { id: "work", type: "agent.run", config: { hostId, prompt: "Fix the failing test", timeLimitMinutes: 60 }, position: { x: 0, y: 120 } }],
    edges: [{ id: "e1", from: "start", to: "work", when: "success" }],
  });
  const claude = runs.ok ? new WorkflowEditor(runs.definition) : null;
  const nothing = (): void => undefined;
  let pauseOn = $state<WorkflowPauseEnd[] | undefined>(["failed"]);
  let started = $state(0);
  if (query.get("part") === "inbox") {
    const approvals = new WorkflowApprovals({ onWorkflowsChanged: () => () => undefined });
    approvals.start();
    provideWorkflowApprovals(approvals);
    const rows = waitingRows(Number(query.get("waiting")), now);
    provideHostRows(() => rows);
  }
  let galleryOpen = $state(true);
  let value = $state<WorkflowConcurrency | undefined>({ maxRuns: 3, group: "release", mode: "shared" });
</script>
{#if query.get("part") === "run-page"}
  <!-- The whole page as the route draws it; the test answers its requests, and gives what its load would. -->
  {#await fetch("/api/test/run-page").then((answer) => answer.json()) then data}
    <main class="bg-background text-foreground h-dvh min-w-0" data-testid="part"><RunPage {data} params={{ runId: data.run.id }} form={null} /></main>
  {/await}
{:else if query.get("part") === "list"}
  {#await fetch("/api/test/list").then((answer) => answer.json()) then data}
    <main class="bg-background text-foreground h-dvh min-w-0 overflow-auto" data-testid="part"><ListPage {data} params={{}} form={null} /></main>
  {/await}
{:else if query.get("part") === "runs"}
  <main class="bg-background text-foreground h-dvh min-w-0 overflow-auto p-4" data-testid="part"><WorkflowRuns workflowId="w1" /></main>
{:else if query.get("part") === "list-column"}
  <main class="bg-background text-foreground flex h-dvh min-w-0" data-testid="part"><ListColumn current="w2" /></main>
{:else if query.get("part") === "gallery"}
  <main class="bg-background text-foreground h-dvh min-w-0" data-testid="part"><TemplateGallery bind:open={galleryOpen} /></main>
{:else if query.get("part") === "inbox"}
  <!-- At the end of its row, as in the terminals toolbar and in the head of the phone's home. -->
  <main class="bg-background text-foreground flex h-dvh min-w-0 items-start justify-end p-2" data-testid="part"><ApprovalInbox /></main>
{:else if query.get("part") === "trace"}
  {#await fetch("/api/test/trace").then((answer) => answer.json()) then definition}
    <main class="bg-background text-foreground flex h-dvh min-w-0" data-testid="part"><TracePanel workflowId="w1" {definition} dirty={false} placement={innerWidth < 900 ? "bottom" : "side"} onClose={() => undefined} onResult={() => undefined} /></main>
  {/await}
{:else if query.get("part") === "settings"}
  <main class="bg-background text-foreground grid max-w-2xl min-w-0 gap-4 p-4" data-testid="part">
    <ConcurrencySettings {value} workflowId="me" editable problemsAt={(path) => (query.has("wrong") && path === "concurrency.group" ? [copy.issues.FIELD_INVALID] : [])} onChange={(next) => (value = next)} />
    <output class="sr-only" data-testid="value">{JSON.stringify(value ?? null)}</output>
  </main>
{:else if query.get("part") === "paused"}
  <main class="bg-background text-foreground grid min-w-0" data-testid="part">
    <div class="grid min-w-0" data-testid="paused-page"><WorkflowPaused workflow={off({})} place="page" onEnable={async () => { started += 1; }} /></div>
    <div class="grid min-w-0" data-testid="held-page"><WorkflowPaused workflow={off({ paused: null })} place="page" /></div>
    <div class="m-4 grid w-64 min-w-0 gap-4">
      <div class="min-w-0 border p-2 font-medium" data-testid="paused-row">Deploy<WorkflowPaused workflow={off({})} place="row" /></div>
      <div class="min-w-0 border p-2 font-medium" data-testid="quiet-row">Deploy<WorkflowPaused workflow={off({ paused: { at: "2026-12-16T01:02:03Z", runId: "r", reason: null }, heldRuns: 0 })} place="row" /></div>
      <div class="min-w-0 border p-2 font-medium" data-testid="on-row">Deploy<WorkflowPaused workflow={off({ enabled: true, paused: null, heldRuns: 0 })} place="row" /></div>
    </div>
    <output class="sr-only" data-testid="started">{started}</output>
  </main>
{:else if query.get("part") === "pause-settings"}
  <main class="bg-background text-foreground grid max-w-2xl min-w-0 gap-4 p-4" data-testid="part">
    <PauseSettings value={pauseOn} editable problems={[]} onChange={(next) => (pauseOn = next)} />
    <output class="sr-only" data-testid="value">{JSON.stringify(pauseOn ?? null)}</output>
  </main>
{:else if query.get("part") === "agent-run-node" && claude}
  <main class={["bg-background text-foreground flex h-dvh min-w-0 justify-end", innerWidth < 600 ? "items-end" : "items-stretch"]} data-testid="part">
    <NodePanel editor={claude} nodeId="work" hosts={[{ id: hostId, label: "build-agent-07.example.test", tags: [], os: "windows" }]} editable placement={innerWidth < 600 ? "bottom" : "side"} onDeleteNode={nothing} onCancel={nothing} onApply={nothing} />
  </main>
{:else if query.get("part") === "node-run" && editor}
  <!-- As in the editor: beside the graph the panel has the whole height and scrolls inside itself, on a phone it lies at the bottom. -->
  <main class={["bg-background text-foreground flex h-dvh min-w-0 justify-end", innerWidth < 600 ? "items-end" : "items-stretch"]} data-testid="part">
    <NodePanel {editor} nodeId="judge" hosts={[{ id: hostId, label: "build-agent-07.example.test", tags: [] }]} editable placement={innerWidth < 600 ? "bottom" : "side"} workflow={{ id: "w1", onChanged: (listener) => { const heard = setInterval(listener, 300); return () => clearInterval(heard); } }} onDeleteNode={nothing} onCancel={nothing} onApply={nothing} />
    <output class="sr-only start-0 top-0" data-testid="value">{JSON.stringify(editor.draft.nodes.find((node) => node.id === "judge")?.config)}</output>
  </main>
{:else}
  <main class="bg-background text-foreground grid min-w-0 gap-6 p-4" data-testid="part">
    <div class="max-w-3xl min-w-0" data-testid="run-page"><RunGroupWait {run} {now} onStart={async () => { started += 1; return true; }} /></div>
    <div class="bg-card grid max-w-sm min-w-0 gap-2 rounded-md border p-3" data-testid="board-card"><RunGroupWait {run} {now} /></div>
    <output class="sr-only" data-testid="started">{started}</output>
  </main>
{/if}
