<script lang="ts">
  import { untrack } from "svelte";
  import { goto, replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import UsersIcon from "@lucide/svelte/icons/users";
  import Share2Icon from "@lucide/svelte/icons/share-2";
  import TeamMembers from "#lib/components/team-members.svelte";
  import TeamPage from "#lib/components/team-page.svelte";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import TeamShares from "#lib/team-shares/team-shares.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();

  /**
   * The Sharing tab is there when the server shares (`teamSharing`) and the person is in the team: the
   * API answers a team's shares to its members only. Kept in `?tab=sharing` so the settings window and
   * the account menu can open it, written with a shallow `replaceState` so a tab switch loads nothing.
   */
  const sharing = $derived(data.capabilities?.appFlags?.teamSharing === true && data.team.member);
  let view = $state(untrack(() => (page.url.searchParams.get("tab") === "sharing" ? "sharing" : "members")));
  const shown = $derived(sharing ? view : "members");

  function chooseView(next: string): void {
    view = next === "sharing" ? "sharing" : "members";
    const url = new URL(page.url.href);
    if (view === "sharing") url.searchParams.set("tab", "sharing");
    else url.searchParams.delete("tab");
    replaceState(url, page.state);
  }
</script>

{#snippet tabTrigger(value: string, Icon: typeof UsersIcon, label: string)}
  <Tabs.Trigger
    {value}
    class="text-muted-foreground data-[state=active]:text-foreground data-[state=active]:border-foreground h-10 flex-none rounded-none border-0 border-b-2 border-transparent px-0 text-ui data-[state=active]:bg-transparent data-[state=active]:shadow-none dark:data-[state=active]:bg-transparent tap-target"
    data-testid={`team-tab-${value}`}
  >
    <Icon class="size-4" aria-hidden="true" />{label}
  </Tabs.Trigger>
{/snippet}

{#if sharing}
  <Tabs.Root value={shown} onValueChange={chooseView} class="flex flex-col gap-6">
    <TeamPage {data}>
      {#snippet tabs()}
        <Tabs.List class="h-10 gap-5 rounded-none bg-transparent p-0 tap-target">
          {@render tabTrigger("members", UsersIcon, i18n.t.teams.members)}
          {@render tabTrigger("sharing", Share2Icon, i18n.t.teamShares.tab)}
        </Tabs.List>
      {/snippet}
      {#if shown === "sharing"}
        <TeamShares team={data.team} userId={data.user?.id ?? ""} />
      {:else}
        <TeamMembers team={data.team} onleave={() => goto("/teams", { invalidateAll: true })} />
      {/if}
    </TeamPage>
  </Tabs.Root>
{:else}
  <TeamPage {data} />
{/if}
