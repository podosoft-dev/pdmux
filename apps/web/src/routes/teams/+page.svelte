<script lang="ts">
  import TeamsPage from "#lib/components/teams-page.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
</script>

<TeamsPage {data} />
