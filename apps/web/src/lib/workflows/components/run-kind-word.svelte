<script lang="ts">
  /**
   * The quiet word beside a run's state for a run that is not the workflow doing its work: one node run by itself, or a dry
   * run. A run of one node is recorded as a dry run too, but it asked the AI for real, so it never says the second word.
   * What the word means is behind a circled i on the page of the run; in a list it would stand on every row.
   */
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import type { WorkflowRunView } from "../types";

  let { run, at, explained = false, class: size = "" }: {
    run: Pick<WorkflowRunView, "dryRun" | "onlyNodeId">;
    /** Where it stands, which names it for the tests: `workflow-run` or `workflow-board`. */
    at: "workflow-run" | "workflow-board";
    explained?: boolean;
    class?: string;
  } = $props();

  const copy = $derived(getI18n().t.workflows);
</script>

{#if run.onlyNodeId}{@render kind(copy.nodeRun.word, copy.nodeRun.wordHint, `${at}-only-word`)}
{:else if run.dryRun}{@render kind(copy.dryRun.word, copy.dryRun.wordHint, `${at}-dry-word`)}{/if}

{#snippet kind(word: string, help: string, testid: string)}
  <span class={["text-muted-foreground shrink-0 whitespace-nowrap", size]} data-testid={testid}>{word}</span>
  {#if explained}<span class="-my-3 -ms-1 inline-flex pointer-coarse:my-0"><InfoHint label={word} text={help} /></span>{/if}
{/snippet}
