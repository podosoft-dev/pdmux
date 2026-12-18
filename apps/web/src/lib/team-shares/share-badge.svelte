<script lang="ts">
  /**
   * One quiet word in a list row about sharing: the team a shared entry came through and its level, or
   * "Shared" on my own entry that I share. It leads to that team's sharing tab. Mine and the
   * organization's entries that I do not share show nothing.
   *
   * On touch it is 44px to press and drawn as the pill (`tap-area`), and it stays above a row link that
   * takes the whole cell (`z-[1]`).
   */
  import Share2Icon from "@lucide/svelte/icons/share-2";
  import UsersIcon from "@lucide/svelte/icons/users";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { shareMark, sharingTabHref, shortTeamName, type Sharing } from "./list-origin.js";

  let { sharing, testId }: { sharing: Sharing | null; testId?: string } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.teamShares);
  const mark = $derived(shareMark(sharing));
  const text = $derived.by(() => {
    if (!mark) return { label: "", title: "" };
    if (mark.kind === "team") {
      const level = copy.levels[mark.level];
      return { label: fmt(copy.list.badge, { team: shortTeamName(mark.teamName), level }), title: fmt(copy.list.badgeTitle, { team: mark.teamName, level }) };
    }
    const teams = mark.teams.map((team) => `${team.teamName} (${copy.levels[team.level]})`).join(", ");
    return { label: mark.teams.length > 1 ? fmt(copy.list.sharedMany, { count: mark.teams.length }) : copy.list.shared, title: fmt(copy.list.sharedTitle, { teams }) };
  });
</script>

{#if mark}
  <a
    href={sharingTabHref(mark.teamId)}
    class="tap-area text-muted-foreground hover:bg-muted hover:text-foreground border-line-soft relative z-[1] inline-flex h-5 max-w-44 min-w-0 shrink items-center gap-1 rounded-full border px-1.5 text-2xs font-normal whitespace-nowrap"
    title={text.title}
    aria-label={text.title}
    data-pdmux-share={mark.kind}
    data-testid={testId}
  >
    {#if mark.kind === "team"}<UsersIcon class="size-3 shrink-0" aria-hidden="true" />{:else}<Share2Icon class="size-3 shrink-0" aria-hidden="true" />{/if}
    <span class="min-w-0 truncate">{text.label}</span>
  </a>
{/if}
