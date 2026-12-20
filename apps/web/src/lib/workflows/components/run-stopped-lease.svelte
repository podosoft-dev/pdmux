<script lang="ts">
  /**
   * The sessions an open run holds in which a person typed, so that the run types nothing more there: which one, what
   * the typing was and when, the ways to that terminal, and for the run's owner or an administrator the button that lets
   * the run go on. What the person wrote is not here: the server never gets it.
   *
   * The request names the typing this card shows. Typed again since, it is refused, said so, and the run is read again.
   */
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import { errorCode } from "#lib/dashboard/api.js";
  import { humanInputSentence } from "#lib/human-input.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api.js";
  import type { WorkflowRunDetail, WorkflowStoppedLease } from "../types.js";
  import { formatFlowDateTime } from "../time.js";
  import { workflowError } from "../wording.js";
  import SessionActions from "./session-actions.svelte";

  let { run, mayChange, onRun, onStale }: { run: WorkflowRunDetail; mayChange: boolean; onRun: (run: WorkflowRunDetail) => void; onStale: () => Promise<void> } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.runView.stopped);
  const stopped = $derived(run.stopped ?? []);
  let busy = $state<string | null>(null);

  const nameOf = (lease: WorkflowStoppedLease): string => lease.sessionName ?? lease.sessionKey;

  async function letGoOn(lease: WorkflowStoppedLease): Promise<void> {
    if (busy) return;
    busy = lease.leaseId;
    try {
      onRun(await workflowsApi.letGoOn(run.id, lease.leaseId, lease.intervenedAt));
      toast.success(fmt(words.done, { session: nameOf(lease) }));
    } catch (cause) {
      // The shared sentence of this code is that of an ended run; here the run is still going, and what is new is that they typed again.
      toast.error(errorCode(cause) === "LEASE_INTERVENED" ? words.again : workflowError(cause, copy));
      await onStale();
    } finally {
      busy = null;
    }
  }
</script>

{#if stopped.length > 0}
  <section class="grid min-w-0 shrink-0 gap-2" aria-label={words.label} data-testid="workflow-run-stopped">
    {#each stopped as lease (lease.leaseId)}
      <div class="bg-card border-line-soft border-s-status-warning grid min-w-0 gap-2 rounded-lg border border-s-[3px] p-3" data-testid="workflow-run-stopped-lease" data-node-id={lease.nodeId} data-session-key={lease.sessionKey}>
        <p class="text-status-warning text-sm font-medium break-words">{fmt(words.title, { session: nameOf(lease), host: lease.hostLabel ?? "" })}</p>
        <p class="text-sm break-words" data-testid="workflow-run-stopped-what">
          {humanInputSentence(lease.intervenedBy, i18n.t.humanInput)}
          <time class="text-muted-foreground tabular-nums" datetime={lease.intervenedAt}>{formatFlowDateTime(lease.intervenedAt, i18n.locale)}</time>
          {#if (lease.pass ?? 0) > 0}<span class="text-muted-foreground tabular-nums" data-testid="workflow-run-stopped-pass">{fmt(copy.runView.passLabel, { pass: lease.pass ?? 0 })}</span>{/if}
        </p>
        <p class="text-muted-foreground text-xs break-words">{mayChange ? words.hint : fmt(words.who, { name: run.ownerName })}</p>
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          {#if mayChange}
            <Button variant="outline" size="sm" class="pointer-coarse:h-11" disabled={busy !== null} onclick={() => void letGoOn(lease)} data-testid="workflow-run-let-go-on">{words.letGoOn}</Button>
          {/if}
          <SessionActions session={{ hostId: lease.hostId, hostLabel: lease.hostLabel ?? "", backend: lease.backend, sessionKey: lease.sessionKey, sessionName: nameOf(lease) }} {run} />
        </div>
      </div>
    {/each}
  </section>
{/if}
