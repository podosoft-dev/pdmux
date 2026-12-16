<script lang="ts">
  /** The lock group's parts of the run page, a status board card and the workflow's settings, with nothing behind them. */
  import type { WorkflowConcurrency } from "@pdmux/core";
  import ConcurrencySettings from "../../src/lib/workflows/components/concurrency-settings.svelte";
  import RunGroupWait from "../../src/lib/workflows/components/run-group-wait.svelte";
  import { getI18n } from "../../src/lib/i18n/index.js";
  import type { WorkflowRunView } from "../../src/lib/workflows/types";
  const query = new URLSearchParams(location.search);
  const copy = getI18n().t.workflows;
  const now = Date.parse("2026-12-16T03:21:07Z");
  const blocker = (n: number, workflowName: string, status: "running" | "needs-attention" | "failed" | "queued") => ({ runId: `0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0${n}`, workflowId: `w${n}`, workflowName, status, mode: "exclusive" as const });
  const run = {
    id: "run", status: "queued", revision: 3,
    group: { name: "release-of-the-customer-portal-production-cluster", mode: "shared", state: "waiting", since: "2026-12-16T00:00:00Z", expiresAt: "2026-12-17T00:00:00Z",
      blockedBy: [blocker(1, "Deploy the customer portal to production after the nightly build has passed on every host", "needs-attention"), blocker(2, "Migrate", "queued"), blocker(3, "Deploy", "queued"), blocker(4, "Clean", "queued")] },
  } as unknown as WorkflowRunView;
  let started = $state(0);
  let value = $state<WorkflowConcurrency | undefined>({ maxRuns: 3, group: "release", mode: "shared" });
</script>
{#if query.get("part") === "settings"}
  <main class="bg-background text-foreground grid max-w-2xl min-w-0 gap-4 p-4" data-testid="part">
    <ConcurrencySettings {value} workflowId="me" editable problemsAt={(path) => (query.has("wrong") && path === "concurrency.group" ? [copy.issues.FIELD_INVALID] : [])} onChange={(next) => (value = next)} />
    <output class="sr-only" data-testid="value">{JSON.stringify(value ?? null)}</output>
  </main>
{:else}
  <main class="bg-background text-foreground grid min-w-0 gap-6 p-4" data-testid="part">
    <div class="max-w-3xl min-w-0" data-testid="run-page"><RunGroupWait {run} {now} onStart={async () => { started += 1; return true; }} /></div>
    <div class="bg-card grid max-w-sm min-w-0 gap-2 rounded-md border p-3" data-testid="board-card"><RunGroupWait {run} {now} /></div>
    <output class="sr-only" data-testid="started">{started}</output>
  </main>
{/if}
