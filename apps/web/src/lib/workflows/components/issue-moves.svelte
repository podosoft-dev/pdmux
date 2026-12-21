<script lang="ts">
  /**
   * The record of an issue's moves, the newest first: from which stage to which, what moved it, when, and what went wrong
   * with one that did not get there. Colour only on those: a move that worked needs nobody.
   */
  import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { agoText } from "../ago";
  import type { MoveLine } from "../issue-memory";
  import { formatFlowDateTime } from "../time";

  let {
    lines,
    now,
    ownRun = false,
  }: {
    lines: readonly MoveLine[];
    now: number;
    /** On the run's own page: every move is this run's, so none links to it. */
    ownRun?: boolean;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.issueMemory);
  const TONE = { refused: "text-status-danger", left: "text-status-warning", sending: "text-status-warning", unknown: "text-status-warning" } as const;
</script>

<ol class="divide-line-soft grid min-w-0 divide-y" data-testid="workflow-issue-moves">
  {#each lines as line (line.id)}
    <li class="grid min-w-0 gap-0.5 py-2" data-testid="workflow-issue-move" data-trouble={line.trouble?.kind ?? ""}>
      <p class="text-ui flex min-w-0 flex-wrap items-center gap-x-1.5">
        <span class={["wrap-anywhere", line.from === null && "text-muted-foreground"]}>{line.from ?? copy.stageUnknown}</span>
        <!-- Handing an issue over keeps its stage and changes who has it: the stage is said once. -->
        {#if line.from !== line.to}
          <ArrowRightIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" /><span class="sr-only">{copy.moves.to}</span>
          <span class={["wrap-anywhere", line.to === null && "text-muted-foreground"]}>{line.to ?? copy.stageUnknown}</span>
        {/if}
        {#if line.trouble}<span class={["font-medium", TONE[line.trouble.kind]]} data-testid="workflow-issue-move-trouble">{line.trouble.word}</span>{/if}
      </p>
      {#if line.trouble?.reason}<p class="text-xs wrap-anywhere">{line.trouble.reason}</p>{/if}
      {#if line.assignee}
        <p class="text-muted-foreground text-xs wrap-anywhere" data-testid="workflow-issue-move-assignee">{fmt(copy.assignee, { from: line.assignee.from ?? copy.nobody, to: line.assignee.to ?? copy.nobody })}</p>
      {/if}
      <p class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-2 text-xs tabular-nums">
        {#if line.why}<span>{line.why}</span>{/if}
        <time datetime={line.at}>{ownRun ? formatFlowDateTime(line.at, i18n.locale) : `${agoText(line.at, now, i18n.t)} · ${formatFlowDateTime(line.at, i18n.locale)}`}</time>
        {#if line.runId && !ownRun}
          {#if line.runKept}
            <a class="text-foreground inline-flex items-center underline underline-offset-2 pointer-coarse:min-h-11" href={`/workflows/runs/${encodeURIComponent(line.runId)}`} data-testid="workflow-issue-move-run">{copy.openRun}</a>
          {:else}
            <span data-testid="workflow-issue-move-run-gone">{copy.runGone}</span>
          {/if}
        {/if}
      </p>
    </li>
  {/each}
</ol>
