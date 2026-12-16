<script lang="ts">
  import TeamPage from "#lib/components/team-page.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
</script>

<TeamPage {data} />
