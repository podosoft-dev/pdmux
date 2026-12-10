<script lang="ts">
  import OverviewDashboard from "#lib/dashboard/overview/overview-dashboard.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  // The desktop's local API has no workflows; a server that has them may have them switched off.
  const workflows = $derived(data.desktopStatus.local ? "absent" : data.workflowsEnabled ? "on" : "off");
</script>

<svelte:head><title>{i18n.t.overview.title} · PDMux</title></svelte:head>

<OverviewDashboard {workflows} />
