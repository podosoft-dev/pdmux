<script lang="ts">
  /**
   * The quiet word beside a run's state for a run that is not the workflow doing its work: one node run by itself, or a dry
   * run. A run of one node is recorded as a dry run too, but it asked the AI for real, so it never says the second word.
   */
  import { getI18n } from "#lib/i18n/index.js";
  import type { WorkflowRunView } from "../types";

  let { run, at, class: size = "" }: {
    run: Pick<WorkflowRunView, "dryRun" | "onlyNodeId">;
    /** Where it stands, which names it for the tests: `workflow-run` or `workflow-board`. */
    at: "workflow-run" | "workflow-board";
    class?: string;
  } = $props();

  const copy = $derived(getI18n().t.workflows);
</script>

{#if run.onlyNodeId}<span class={["text-muted-foreground shrink-0 whitespace-nowrap", size]} title={copy.nodeRun.wordHint} data-testid={`${at}-only-word`}>{copy.nodeRun.word}</span>
{:else if run.dryRun}<span class={["text-muted-foreground shrink-0 whitespace-nowrap", size]} title={copy.dryRun.wordHint} data-testid={`${at}-dry-word`}>{copy.dryRun.word}</span>{/if}
