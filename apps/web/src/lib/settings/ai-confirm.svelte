<script lang="ts" module>
  import type { AiRow, AiUses } from "#lib/ais/ais.js";

  /** `uses`: null while they are looked for, "unread" when they could not be. */
  export interface AiAsk {
    row: AiRow;
    act: "off" | "delete";
    uses: AiUses | null | "unread";
  }
</script>

<script lang="ts">
  /**
   * Before an AI or a list is switched off or deleted: the lists it is in, and the workflows and steps that use it. A step
   * that would have no AI left is said in the danger colour, since a run stops or waits there.
   */
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";
  import { useLines } from "#lib/ais/ais.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let { ask, busy, onCancel, onConfirm }: { ask: AiAsk | null; busy: boolean; onCancel: () => void; onConfirm: (ask: AiAsk) => void } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.ais.confirm);
  const uses = $derived(ask && ask.uses !== "unread" ? ask.uses : null);
  const title = $derived(ask ? fmt(ask.act === "off" ? copy.offTitle : copy.deleteTitle, { name: ask.row.label }) : "");
</script>

<ConfirmFrame bind:open={() => ask !== null, (next) => { if (!next && !busy) onCancel(); }} {title} testId="ai-confirm" {busy}>
  {#if ask}
    <div class="grid max-h-[50dvh] min-w-0 gap-3 overflow-y-auto text-ui" data-testid="ai-uses">
      {#if ask.uses === "unread"}<p class="text-status-danger" role="alert">{copy.unchecked}</p>
      {:else if !uses}<p class="text-muted-foreground" role="status">{copy.checking}</p>
      {:else}
        {#if uses.workflows.length === 0}<p class="text-muted-foreground">{copy.unused}</p>
        {:else}
          <p class="font-medium">{fmt(copy.workflows, { count: uses.workflows.length })}</p>
          <ul class="grid min-w-0 gap-2">
            {#each uses.workflows as workflow (workflow.id)}
              <li class="grid min-w-0 gap-0.5" data-testid="ai-use" data-workflow={workflow.id}>
                <span class="min-w-0 wrap-anywhere"><bdi>{workflow.name}</bdi>{workflow.enabled ? "" : ` (${copy.workflowOff})`}</span>
                {#each useLines(workflow.steps, i18n.t) as line (line.key)}
                  <span class={["text-xs wrap-anywhere", line.left ? "text-muted-foreground" : "text-status-danger"]} data-testid="ai-use-step" data-others-left={line.left}>{line.words}</span>
                {/each}
              </li>
            {/each}
          </ul>
        {/if}
        {#if uses.lists.length > 0}<p class="text-muted-foreground wrap-anywhere" data-testid="ai-use-lists">{fmt(ask.act === "delete" ? copy.listsLeave : copy.lists, { names: uses.lists.join(", ") })}</p>{/if}
      {/if}
      {#if ask.row.inUse > 0}<p class="text-muted-foreground">{copy.running}</p>{/if}
    </div>
    <ConfirmActions label={ask.act === "off" ? copy.off : copy.delete} {busy} disabled={ask.uses === null} testId="ai-confirm-go" cancelTestId="ai-confirm-cancel" {onCancel} onConfirm={() => { if (ask) onConfirm(ask); }} />
  {/if}
</ConfirmFrame>
