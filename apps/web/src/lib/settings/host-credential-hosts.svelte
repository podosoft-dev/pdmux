<script lang="ts">
  /** One credential's hosts: how it stands on each, why, and since when. Without `onSend` there is nothing to send again. */
  import { Button } from "#lib/components/ui/button/index.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import type { CredentialHost } from "#lib/host-credentials/delivery.js";
  import { byStanding, sendable, standingOf, standingTone, type Standing } from "#lib/host-credentials/standing.js";
  import { hostWords } from "#lib/host-credentials/words.js";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";

  let { hosts, unreadable = false, busy = false, onSend }: {
    hosts: readonly CredentialHost[];
    /** The stored value cannot be read, so no host can be sent it. */
    unreadable?: boolean;
    busy?: boolean;
    onSend?: (hostId: string) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.hostCredentials);
  const shell = useShellState();
  const known = $derived(new Map(shell.feed.hosts.map((host) => [host.id, host])));

  function why(host: CredentialHost, standing: Standing): string[] {
    const live = known.get(host.hostId);
    const said: string[] = [];
    if (standing === "overridden") said.push(copy.row.overridden);
    // The credential's own line says this once for all of its hosts.
    else if (host.code && !(unreadable && standing === "reenter")) said.push(hostWords({ code: host.code, state: host.state }, i18n.t));
    if (live && !live.enabled) said.push(copy.row.disabled);
    else if (live && !live.connected && (standing === "waiting" || standing === "old")) said.push(copy.row.offline);
    else if (live && !live.connected && standing === "withdrawing") said.push(copy.row.offlineWithdraw);
    if (host.sessions?.old) said.push(fmt(copy.row.oldSessions, { count: host.sessions.old }));
    return said;
  }
</script>

{#if hosts.length > 0}
  <ul class="bg-surface divide-line-soft divide-y rounded-lg px-3" data-testid="host-credential-hosts">
    {#each byStanding(hosts, unreadable) as host (host.hostId)}
      {@const standing = standingOf(host, unreadable)}
      {@const reasons = why(host, standing)}
      <li class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 py-2" data-testid={`host-credential-on-${host.label}`} data-standing={standing}>
        <div class="flex min-w-0 flex-[1_1_14rem] flex-col gap-0.5">
          <span class="text-ui font-medium wrap-anywhere">{host.label}</span>
          <span class="text-ui flex flex-wrap gap-x-2">
            <span class={standingTone(standing)}>{copy.states[standing]}</span>
            {#if host.changedAt}<time class="text-muted-foreground" datetime={host.changedAt}>{formatDateTime(host.changedAt, { short: true })}</time>{/if}
          </span>
          {#each reasons as reason (reason)}<span class="text-muted-foreground text-xs">{reason}</span>{/each}
        </div>
        {#if onSend && sendable(host, unreadable)}
          {@const removal = host.state === "withdrawing" && standing !== "stopped"}
          <Button class="tap-target" variant="outline" size="sm" disabled={busy} aria-label={fmt(removal ? copy.row.removeOn : copy.row.applyTo, { host: host.label })} onclick={() => onSend(host.hostId)} data-testid="host-credential-send">{removal ? copy.row.removeAgain : copy.row.apply}</Button>
        {/if}
      </li>
    {/each}
  </ul>
{/if}
