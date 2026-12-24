<script lang="ts">
  /** One AI CLI's hosts: how it stands on each, why, and whether it is signed in. Without `onRetry` there is nothing to press. */
  import type { AiCliHostView } from "@pdmux/core";
  import { byStanding, standingOf, standingTone, type AiCliStanding } from "#lib/ai-cli-installs/standing.js";
  import { aiCliWords } from "#lib/ai-cli-installs/words.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";

  let { hosts, version = null, busy = false, onRetry }: {
    hosts: readonly AiCliHostView[];
    /** The version that is set; null for a CLI that is only being removed. */
    version?: string | null;
    busy?: boolean;
    onRetry?: (hostId: string) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.aiCliInstalls);
  const shell = useShellState();
  const known = $derived(new Map(shell.feed.hosts.map((host) => [host.id, host])));

  function why(host: AiCliHostView, standing: AiCliStanding): string[] {
    const live = known.get(host.hostId);
    const said: string[] = [];
    if (host.code) said.push(aiCliWords(host.code, i18n.t));
    const pending = standing !== "installed" && standing !== "failed" && standing !== "agentUpdate";
    if (live && !live.enabled) said.push(copy.row.disabled);
    else if (live && !live.connected && pending) said.push(standing === "removing" ? copy.row.offlineRemoving : copy.row.offline);
    else if (host.nextTryAt) said.push(fmt(copy.row.nextTry, { time: formatDateTime(host.nextTryAt, { short: true }) }));
    if (host.version && host.version !== version && standing !== "removing") said.push(fmt(copy.row.versionNow, { version: host.version }));
    if (host.inUse) said.push(fmt(standing === "removing" ? copy.row.inUseRemoving : copy.row.inUse, { count: host.inUse }));
    return said;
  }
</script>

{#snippet signIn(host: AiCliHostView)}
  <!-- Said only of a CLI that is there. -->
  {#if host.version && host.by}
    {#if host.signedIn === true}<span data-testid="ai-cli-sign-in" data-signed-in="yes">{copy.signIn.yes}</span>
    {:else if host.signedIn === false}<span class="text-status-warning" data-testid="ai-cli-sign-in" data-signed-in="no">{copy.signIn.no}</span>
    {:else}<span class="text-muted-foreground" data-testid="ai-cli-sign-in" data-signed-in="unknown">{copy.signIn.unknown}</span>{/if}
  {/if}
{/snippet}

{#if hosts.length > 0}
  <div class="grid gap-2">
    <h4 class="text-ui flex items-center gap-1 font-medium">{copy.hosts}{#if hosts.some((host) => host.signedIn === false)}<InfoHint label={copy.signIn.no} text={copy.signIn.noMeans} />{/if}</h4>
    <ul class="bg-surface divide-line-soft divide-y rounded-lg px-3" data-testid="ai-cli-hosts">
      {#each byStanding(hosts) as host (host.hostId)}
        {@const standing = standingOf(host)}
        <li class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 py-2" data-testid={`ai-cli-on-${host.label}`} data-standing={standing}>
          <div class="flex min-w-0 flex-[1_1_14rem] flex-col gap-0.5">
            <span class="text-ui font-medium wrap-anywhere">{host.label}</span>
            <span class="text-ui flex flex-wrap gap-x-3">
              <span class={standingTone(standing)}>{copy.states[standing]}</span>
              {@render signIn(host)}
              {#if host.changedAt}<time class="text-muted-foreground" datetime={host.changedAt}>{formatDateTime(host.changedAt, { short: true })}</time>{/if}
            </span>
            {#each why(host, standing) as reason (reason)}<span class="text-muted-foreground text-xs wrap-anywhere">{reason}</span>{/each}
          </div>
          {#if onRetry && (standing === "failed" || standing === "retrying")}
            <Button class="tap-target" variant="outline" size="sm" disabled={busy} aria-label={fmt(copy.row.retryOn, { host: host.label })} onclick={() => onRetry(host.hostId)} data-testid="ai-cli-retry">{copy.row.retry}</Button>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
{/if}
