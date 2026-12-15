<script lang="ts">
  /**
   * An approval's facts under its message: a plain label and value list, wherever the approval is
   * answered (Home, the run's page, the inbox, a phone). Values are text from earlier steps, drawn
   * as text like the message: never a link and never markup. Each is one line as the engine stores
   * it; on a narrow screen a long one wraps inside the card instead of pushing it wider, between words.
   */
  import type { ApprovalFact } from "@pdmux/core";
  import { getI18n } from "#lib/i18n/index.js";
  import { factRows } from "../approval-facts";

  let { facts, compact = false }: { facts: readonly ApprovalFact[] | undefined; compact?: boolean } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.approval);
  const rows = $derived(factRows(facts ?? [], i18n.locale));
</script>

{#if rows.length > 0}
  <dl class="grid min-w-0 grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs" aria-label={copy.facts} data-testid="workflow-approval-facts">
    {#each rows as row, index (index)}
      <!-- Whole, never cut: a label wraps inside its 10rem. Korean breaks between words (the page's rule in
           `app.extensions.css`), and a word with no space to break at (an address) still breaks anywhere rather than run out of the card. -->
      <dt class="text-muted-foreground max-w-[10rem] wrap-anywhere" data-testid="workflow-approval-fact-label">{row.label}</dt>
      {#if row.value === null}
        <dd class="text-muted-foreground min-w-0" data-testid="workflow-approval-fact-value" data-empty="true">{copy.factNotGiven}</dd>
      {:else}
        <dd class={["min-w-0 wrap-anywhere", compact && "line-clamp-2"]} data-testid="workflow-approval-fact-value">{row.value}</dd>
      {/if}
    {/each}
  </dl>
{/if}
