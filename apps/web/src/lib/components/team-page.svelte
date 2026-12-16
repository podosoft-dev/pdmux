<script lang="ts">
  import type { Snippet } from "svelte";
  import { goto } from "$app/navigation";
  import PageHeader from "#lib/components/page-header.svelte";
  import TeamMembers from "#lib/components/team-members.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import type { TeamView } from "#lib/teams.js";

  /** One team: its name and its members. An application adds what its teams
   *  share with `tabs` under the header and its own `children` for the others. */
  let {
    data,
    tabs,
    children,
  }: {
    data: { team: TeamView };
    tabs?: Snippet;
    /** Shown instead of the member list. */
    children?: Snippet;
  } = $props();
  const i18n = getI18n();
</script>

<PageHeader
  title={data.team.name}
  description={data.team.organizationName}
  back={{ href: "/teams", label: i18n.t.nav.teams }}
  {tabs}
/>
{#if children}{@render children()}
{:else}<TeamMembers team={data.team} onleave={() => goto("/teams", { invalidateAll: true })} />{/if}
