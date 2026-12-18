<script lang="ts">
  /**
   * The list filter for team sharing: all, mine, the organization's, a team's — drawn as the hosts page's
   * state chips are, and only when the list holds more than one kind of entry (`shownOriginFilters`).
   * With the team chip chosen and entries from two teams or more, a select narrows it to one team.
   */
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { originCounts, shortTeamName, shownOriginFilters, teamsOf, type OriginChoice, type OriginFilter, type Sharing } from "./list-origin.js";

  let {
    items,
    value = $bindable(),
    teamChoice = true,
    testId = "origin-filter",
    onchange,
  }: {
    items: readonly (Sharing | null)[];
    value: OriginChoice;
    /** False where a select's own popup cannot open (inside another popover): the chips alone. */
    teamChoice?: boolean;
    testId?: string;
    onchange?: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.teamShares.list);
  const counts = $derived(originCounts(items));
  const filters = $derived(shownOriginFilters(items, value));
  const teams = $derived(teamsOf(items));
  const ALL_TEAMS = "*";

  function choose(kind: OriginFilter): void {
    value = { kind, teamId: null };
    onchange?.();
  }
  function chooseTeam(teamId: string): void {
    value = { kind: "team", teamId: teamId === ALL_TEAMS ? null : teamId };
    onchange?.();
  }
</script>

{#if filters.length > 0}
  <div class="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label={copy.filterLabel} data-testid={testId}>
    {#each filters as kind (kind)}
      <Button
        variant={value.kind === kind ? "secondary" : "outline"}
        size="sm"
        class="rounded-full tap-target"
        aria-pressed={value.kind === kind}
        onclick={() => choose(kind)}
        data-testid={`${testId}-${kind}`}
      >
        {copy.filters[kind]} <span class="text-muted-foreground tabular-nums">{counts[kind]}</span>
      </Button>
    {/each}
    {#if teamChoice && value.kind === "team" && teams.length > 1}
      <Select.Root type="single" value={value.teamId ?? ALL_TEAMS} onValueChange={(next: string) => chooseTeam(next)}>
        <Select.Trigger size="sm" class="max-w-48 min-w-0 tap-target" aria-label={copy.teamLabel} data-testid={`${testId}-team-select`}>
          <span class="truncate">{value.teamId ? shortTeamName(teams.find((team) => team.teamId === value.teamId)?.teamName ?? "") : copy.allTeams}</span>
        </Select.Trigger>
        <Select.Content>
          <Select.Item value={ALL_TEAMS} class="pointer-coarse:min-h-11">{copy.allTeams}</Select.Item>
          {#each teams as team (team.teamId)}
            <Select.Item value={team.teamId} class="pointer-coarse:min-h-11" title={team.teamName}>{shortTeamName(team.teamName)}</Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    {/if}
  </div>
{/if}
