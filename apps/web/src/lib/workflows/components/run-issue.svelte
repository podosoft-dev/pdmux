<script lang="ts">
  /**
   * A run's issue on the run's page: the stage it was last seen in and what this run did to it, with a way to everything
   * the workflow remembers about it. The key itself stands in the page's head.
   *
   * It draws nothing while there is nothing to say: a workflow without stages, an issue nobody has seen in one, a server
   * that does not know the route yet. A read that failed is said only where the workflow has stages, as only then
   * something is missing.
   */
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { untrack } from "svelte";
  import { agoText } from "../ago";
  import { workflowsApi } from "../api";
  import { findIssue, issuesAddress, issueReadKey, moveLines, readProblem, stageName, stagesOf } from "../issue-memory";
  import type { WorkflowRunDetail } from "../types";
  import type { IssueMove, IssueRecord } from "../workflow-issues-contract";
  import IssueMoves from "./issue-moves.svelte";

  let { run, definition, now }: { run: WorkflowRunDetail; definition: unknown; now: number } = $props();
  const i18n = getI18n();
  const words = $derived(i18n.t.workflows);
  const copy = $derived(words.issueMemory);
  const stages = $derived(stagesOf(definition));

  let issue = $state<IssueRecord | null>(null);
  /** null while nobody could say: not read yet, or a server that keeps no record. */
  let moves = $state<IssueMove[] | null>(null);
  let failed = $state(false);
  let asked = 0;

  async function load(workflowId: string, key: string): Promise<void> {
    const mine = ++asked;
    try {
      const [found, record] = await Promise.all([
        findIssue((cursor) => workflowsApi.issues(workflowId, { search: key, cursor }), key),
        // A server can know the issues and keep no record of moves yet: that is no failure.
        workflowsApi.issueMoves(workflowId, key).catch((cause: unknown) => {
          if (readProblem(cause) === "unsupported") return null;
          throw cause;
        }),
      ]);
      if (mine !== asked) return;
      issue = found.state === "found" ? found.issue : null;
      moves = record;
      failed = false;
    } catch (cause) {
      if (mine === asked) failed = readProblem(cause) === "failed";
    }
  }

  const subjectKey = $derived(run.subject?.key ?? null);
  const readKey = $derived(issueReadKey(run));
  $effect(() => {
    void readKey;
    const key = subjectKey;
    const workflowId = run.workflowId;
    if (key !== null) untrack(() => void load(workflowId, key));
  });

  const own = $derived(moveLines((moves ?? []).filter((move) => move.runId === run.id), stages, copy, words.runView.codes));
  const stage = $derived(issue?.stage ?? null);
  const missing = $derived(failed && stages.length > 0);
</script>

{#if subjectKey !== null && (stage || own.length > 0 || missing)}
  <section class="bg-card grid min-w-0 shrink-0 gap-1 rounded-lg border p-3" aria-labelledby="workflow-run-issue-title" data-testid="workflow-run-issue">
    <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <h2 id="workflow-run-issue-title" class="text-sm font-medium">{copy.run.title}</h2>
      {#if stage}
        <span class="text-ui inline-flex min-w-0 items-center gap-1.5" data-testid="workflow-run-issue-stage">
          <span class="truncate">{stageName(stage.id, stages)}</span>
          <span class="text-muted-foreground shrink-0 text-xs">{fmt(copy.seen, { age: agoText(stage.seenAt, now, i18n.t) })}</span>
          <span class="-my-3 inline-flex"><InfoHint label={copy.columns.stage} text={copy.stageHint} /></span>
        </span>
      {/if}
      <a class="ms-auto inline-flex items-center text-xs underline underline-offset-2 pointer-coarse:min-h-11" href={issuesAddress(run.workflowId, subjectKey)} data-testid="workflow-run-issue-all">{copy.run.all}</a>
    </div>
    {#if missing}
      <p class="text-status-danger text-xs">{copy.run.failed}</p>
    {:else if own.length > 0}
      <h3 class="sr-only">{copy.run.moves}</h3>
      <IssueMoves lines={own} {now} ownRun />
    {:else if moves !== null}
      <p class="text-muted-foreground text-xs" data-testid="workflow-run-issue-still">{copy.run.none}</p>
    {/if}
  </section>
{/if}
