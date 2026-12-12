<script lang="ts">
  /**
   * One host's page. Its readings are fetched in the browser (the same reads the settings tab made)
   * and the row itself follows the shell's feed, so the page moves with the poll.
   */
  import { page } from "$app/state";
  import HostDetail from "#lib/hosts/host-detail.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { hostPanelData } from "#lib/settings/settings-data.js";
  import type { HostSettingsData } from "#lib/settings/types.js";

  const i18n = getI18n();
  let detail = $state<HostSettingsData | null>(null);
  let failed = $state(false);

  $effect(() => {
    const id = page.params.id;
    if (!id) return;
    const abort = new AbortController();
    detail = null;
    failed = false;
    hostPanelData(id, abort.signal)
      .then((value) => {
        if (!abort.signal.aborted) detail = value;
      })
      .catch(() => {
        if (!abort.signal.aborted) failed = true;
      });
    return () => abort.abort();
  });
</script>

<svelte:head><title>{detail?.host.label ?? i18n.t.dash.hosts.title} · PDMux</title></svelte:head>

{#if detail}
  {#key detail.host.id}<HostDetail data={detail} />{/key}
{:else}
  <div class="p-6" data-pdmux-region="page" data-testid="host-page">
    <p class={failed ? "text-status-danger text-ui" : "text-muted-foreground text-ui"} role={failed ? "alert" : "status"}>
      {failed ? i18n.t.settingsDialog.loadFailed : i18n.t.settingsDialog.loading}
    </p>
  </div>
{/if}
