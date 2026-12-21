<script lang="ts">
  /** Mounted for one explicit trace. Editing the key removes the component, including pending reads. */
  import type { WorkflowDefinition } from "@pdmux/core";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { moveLines, readIssueHistory, readProblem, stageName, stagesOf } from "../issue-memory";
  import { formatFlowDateTime } from "../time";
  import IssueMoves from "./issue-moves.svelte";

  let { workflowId, issueKey, definition }: { workflowId: string; issueKey: string; definition: WorkflowDefinition } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.issueMemory);
  const stages = $derived(stagesOf(definition));
  const history = $derived(readIssueHistory(workflowsApi, workflowId, issueKey));
  const now = Date.now();
  let open = $state(false);
</script>

<section class="border-line-soft grid min-w-0 gap-1 rounded-md border p-2" aria-labelledby="workflow-trace-issue-title" data-testid="workflow-trace-issue">
  <h3 id="workflow-trace-issue-title" class="text-sm font-medium wrap-anywhere">{copy.columns.issue} {issueKey}</h3>
  {#await history}
    <p class="text-muted-foreground text-xs" role="status">{copy.loading}</p>
  {:then record}
    {@const stage = record.found.state === "found" ? record.found.issue.stage : null}
    {#if record.found.state === "unknown"}
      <p class="text-muted-foreground text-xs wrap-anywhere">{fmt(copy.notSure, { key: issueKey })}</p>
    {:else}
      <div class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs" data-testid="workflow-trace-issue-stage">
        <span class="text-muted-foreground">{copy.columns.stage}</span>
        <span class="font-medium wrap-anywhere">{stage ? stageName(stage.id, stages) : copy.stageUnknown}</span>
        {#if stage}
          <time class="text-muted-foreground" datetime={stage.seenAt}>{fmt(copy.seen, { age: formatFlowDateTime(stage.seenAt, i18n.locale) })}</time>
        {/if}
        <InfoHint label={copy.columns.stage} text={copy.stageHint} />
      </div>
    {/if}
    {#if record.moves?.length}
      <Button
        size="sm"
        variant="ghost"
        class="h-auto min-h-7 w-full justify-start gap-1.5 px-0 text-xs pointer-coarse:min-h-11"
        aria-expanded={open}
        onclick={() => (open = !open)}
        data-testid="workflow-trace-issue-moves"
      >
        <ChevronDownIcon class={["size-3.5", !open && "-rotate-90"]} aria-hidden="true" />
        {copy.moves.title}
        <span class="text-muted-foreground">{record.moves.length}</span>
      </Button>
      {#if open}
        <IssueMoves lines={moveLines(record.moves, stages, copy, i18n.t.workflows.runView.codes)} {now} />
      {/if}
    {:else}
      <p class="text-muted-foreground text-xs">{record.moves ? copy.moves.none : copy.moves.unsupported}</p>
    {/if}
  {:catch cause}
    <p class="text-status-danger text-xs" role="alert">{readProblem(cause) === "unsupported" ? copy.unsupported : copy.run.failed}</p>
  {/await}
</section>
