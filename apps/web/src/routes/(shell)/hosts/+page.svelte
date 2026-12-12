<script lang="ts">
  import HostsPage from "#lib/hosts/hosts-page.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
</script>

<svelte:head><title>{i18n.t.dash.hosts.title} · PDMux</title></svelte:head>

<HostsPage {data} />
