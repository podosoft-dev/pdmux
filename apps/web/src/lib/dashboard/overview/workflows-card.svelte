<script lang="ts">
  /** What the workflows are doing: the runs still going, then the latest, each linking to its run page. */
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "#lib/workflows/time.js";
  import RunStatus from "#lib/workflows/components/run-status.svelte";
  import { formatElapsed } from "#lib/workflows/run-model.js";
  import type { WorkflowRunView } from "#lib/workflows/types.js";
  import { runDurationMs } from "./overview-model";

  let { runs, state, now }: { runs: WorkflowRunView[]; state: "loading" | "ok" | "failed"; now: number } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.workflows);
</script>

<Card.Root class="gap-3" data-testid="overview-workflows">
  <Card.Header>
    <Card.Title class="flex items-center gap-2 text-sm font-medium"><WorkflowIcon class="size-4" aria-hidden="true" />{copy.title}</Card.Title>
    <Card.Description>{copy.caption}</Card.Description>
    <Card.Action><Button href="/workflows" variant="ghost" size="sm" class="h-7 pointer-coarse:h-11">{copy.viewAll}</Button></Card.Action>
  </Card.Header>
  <Card.Content>
    {#if state === "failed"}
      <p class="text-destructive py-4 text-sm" role="alert">{copy.loadFailed}</p>
    {:else if state === "ok" && runs.length === 0}
      <p class="text-muted-foreground flex items-center gap-2 py-6 text-sm" data-testid="overview-workflows-empty"><WorkflowIcon class="size-4" aria-hidden="true" />{copy.empty}</p>
    {:else}
      <ul class="divide-border -my-2 divide-y">
        {#each runs as run (run.id)}
          {@const duration = runDurationMs(run, now)}
          <li class="py-2" data-testid="overview-run" data-status={run.status}>
            <a href={`/workflows/runs/${encodeURIComponent(run.id)}`} class="hover:bg-accent/50 focus-visible:ring-ring/50 -mx-2 flex min-h-9 items-center gap-3 rounded-md px-2 outline-none focus-visible:ring-3 pointer-coarse:min-h-11">
              <span class="min-w-0 flex-1">
                <span class="block truncate text-sm font-medium">{run.workflowName ?? copy.untitled}</span>
                <span class="text-muted-foreground block truncate text-xs tabular-nums">{formatFlowDateTime(run.startedAt ?? run.createdAt, i18n.locale)}{duration !== null ? ` · ${formatElapsed(duration, i18n.t.workflows.elapsed)}` : ""}</span>
              </span>
              <RunStatus status={run.status} />
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </Card.Content>
</Card.Root>
