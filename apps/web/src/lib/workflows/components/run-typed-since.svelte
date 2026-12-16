<script lang="ts">
  /**
   * What a person typed into the sessions of an ended run, in the dialog that tries a step again, skips it or continues
   * the run: going on takes those sessions, so the one who asks reads which, what the typing was and when, first. What
   * was typed is not here: the server never gets it.
   */
  import { humanInputSentence } from "#lib/human-input.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { formatFlowDateTime } from "../time.js";
  import type { WorkflowTypedSinceEnd } from "../types.js";

  let { typed }: { typed: WorkflowTypedSinceEnd[] } = $props();

  const i18n = getI18n();
  const words = $derived(i18n.t.workflows.runView.typedSinceEnd);
</script>

<div class="grid min-w-0 gap-3" data-testid="workflow-run-typed-since">
  {#each typed as one (`${one.hostId}/${one.sessionKey}`)}
    <div class="border-s-status-warning grid min-w-0 gap-1 border-s-[3px] ps-3" data-testid="workflow-run-typed-session" data-session-key={one.sessionKey}>
      <p class="text-status-warning font-medium break-words">{fmt(words.title, { session: one.sessionName ?? one.sessionKey, host: one.hostLabel ?? "" })}</p>
      <p class="break-words">
        {humanInputSentence(one.typedBy, i18n.t.humanInput)}
        <time class="text-muted-foreground tabular-nums" datetime={one.typedAt}>{formatFlowDateTime(one.typedAt, i18n.locale)}</time>
      </p>
    </div>
  {/each}
  <p class="text-muted-foreground break-words">{words.hint}</p>
</div>
