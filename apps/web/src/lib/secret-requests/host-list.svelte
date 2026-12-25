<script lang="ts">
  /**
   * The hosts a credential's value is delivered to. ⚠ They are its address: how many is as large as one, and every
   * name is there, none folded or cut.
   */
  import type { HostCredentialPreviewHost } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  let { hosts }: { hosts: HostCredentialPreviewHost[] } = $props();
  const i18n = getI18n();
  const words = $derived(i18n.t.secretRequest.hosts);
  // A host that is full receives nothing either: the count and the list agree.
  const receiving = $derived(hosts.filter((host) => host.outcome === "deliver" && !host.full));
  const left = $derived(hosts.filter((host) => host.outcome !== "deliver" || host.full));
</script>

<p class="text-xl font-semibold" data-testid="secret-host">{hosts.length === 0 ? words.none : fmt(words.goes, { count: receiving.length })}</p>
{#if receiving.length > 0}
  <ul class="text-ui flex flex-wrap gap-x-4 gap-y-0.5 font-mono" data-testid="secret-hosts">
    {#each receiving as host (host.hostId)}
      <li class="max-w-full wrap-anywhere"><bdi>{host.label}</bdi></li>
    {/each}
  </ul>
{/if}
{#if left.length > 0}
  <h2 class="mt-2 text-sm font-medium" data-testid="secret-hosts-left-title">{fmt(words.left, { count: left.length })}</h2>
  <ul class="grid gap-1" data-testid="secret-hosts-left">
    {#each left as host (host.hostId)}
      <li>
        <p class="text-ui font-mono wrap-anywhere"><bdi>{host.label}</bdi></p>
        {#if host.outcome !== "deliver"}<p class="text-muted-foreground text-xs">{words[host.outcome]}</p>{/if}
        {#if host.full}<p class="text-status-warning text-xs">{words.full}</p>{/if}
      </li>
    {/each}
  </ul>
{/if}
