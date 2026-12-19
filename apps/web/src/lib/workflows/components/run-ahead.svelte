<script lang="ts">
  /** A step the run has not reached, under the graph where it was pressed: it has no row to open, and is still a person's to change. */
  import type { Snippet } from "svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let { title, nodeId, why, actions }: {
    title: string;
    nodeId: string;
    /** Why it has no step. */
    why: string;
    actions?: Snippet;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
</script>

<div class="grid min-w-0 gap-2 border-t p-3" role="region" aria-label={fmt(copy.rows.ahead, { step: title })} data-testid="workflow-run-ahead" data-node-id={nodeId}>
  <p class="text-ui font-medium break-words">{title}</p>
  <p class="text-muted-foreground text-xs break-words" data-testid="workflow-step-unreached">{why}</p>
  {@render actions?.()}
</div>
