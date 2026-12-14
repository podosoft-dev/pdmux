<script lang="ts">
  /**
   * The hosts on the home page: a quiet section (2026-12 review, correction e). A host that stopped
   * answering or has an agent to update is not blocked on anyone, so it is not in "waiting for you"
   * and not in any badge; it is here, with what is wrong, and the count is muted. The PC home also
   * lists healthy hosts (up to `limit`); a phone lists only those that want looking at.
   *
   * ⚠ THE SESSION LIST'S ORDER, NOT A SECOND ONE (2026-12 review): connected first, then
   * disconnected by most recent (`fleetOrder`), and the hosts that never connected fold into one
   * muted last line (`NeverConnectedFold`). Listed one each and first, four registered-but-never-
   * installed hosts filled the card and the one connected host was not on it.
   *
   * The row is the link to its host. "Open host" on every row said the same thing six times; the
   * only button left is the one with something to do (Update).
   */
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import ReachDot from "../components/reach-dot.svelte";
  import NeverConnectedFold from "../components/never-connected-fold.svelte";
  import UpdateFailureChip from "../components/update-failure-chip.svelte";
  import HostHooksChip from "../components/host-hooks-chip.svelte";
  import { hostHookChip } from "#lib/hosts/hook-words.js";
  import { updateFailure } from "../agent-update.js";
  import { fleetOrder, standing } from "#lib/hosts/host-filters.js";
  import { hostStandingWords } from "#lib/hosts/standing-words.js";
  import { barTone, pctWords } from "../load-bar";
  import type { ShellHostRow } from "../host-rows.svelte";
  import { uiTranslate } from "../ui-i18n";
  import type { HostIssue } from "./overview-model";

  let { rows, issues, now, variant, limit = 6 }: { rows: readonly ShellHostRow[]; issues: HostIssue[]; now: number; variant: "card" | "rows"; limit?: number } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.home);
  const t = $derived(uiTranslate(i18n.t));
  const phone = $derived(variant === "rows");
  const standingWords = (row: ShellHostRow): string => hostStandingWords(row.view, now, i18n.t);

  const byHost = $derived(new Map(issues.map((issue) => [issue.hostId, issue])));
  const never = $derived(rows.filter((row) => standing(row.view) === "never").length);
  /** The fleet's order without the never-connected; a phone keeps only the hosts with an issue. */
  const shown = $derived.by((): ShellHostRow[] => {
    const byId = new Map(rows.map((row) => [row.host.id, row]));
    const ordered = fleetOrder(rows.map((row) => row.view))
      .filter((view) => standing(view) !== "never")
      .map((view) => byId.get(view.id))
      .filter((row): row is ShellHostRow => Boolean(row));
    return phone ? ordered.filter((row) => byHost.has(row.host.id) || updateFailure(row.view, i18n.t.dash.agent) !== null) : ordered.slice(0, limit);
  });
  const ROW = $derived(phone ? "flex min-h-14 items-center gap-3 px-4 py-2" : "flex min-h-9 items-center gap-2 px-2 py-1 pointer-coarse:min-h-11");
</script>

<ul data-testid="home-hosts-list">
  {#each shown as row (row.host.id)}
    {@const issue = byHost.get(row.host.id)}
    {@const sessions = row.view.sessions?.length ?? 0}
    <!-- A refused or rolled-back update is the hosts table's one word, not "update available":
         the same state reads the same everywhere (2026-12 review). -->
    {@const failed = updateFailure(row.view, i18n.t.dash.agent)}
    {@const hooks = hostHookChip(row.view, i18n.t)}
    <li class="flex items-center" data-pdmux-home-host={row.host.name} data-pdmux-issue={issue?.kind ?? "none"}>
      <a href={`/hosts/${encodeURIComponent(row.host.id)}`} class={["hover:bg-state-hover focus-visible:ring-ring/50 min-w-0 flex-1 rounded-md outline-none focus-visible:ring-2", ROW]} data-testid="home-host-link">
        <ReachDot state={row.host.state ?? "unknown"} label={standingWords(row)} class="size-3.5 shrink-0" />
        <span class="min-w-0 flex-1">
          <span class={["block truncate", phone ? "text-sm font-medium" : "text-ui font-medium", row.host.state === "offline" ? "text-muted-foreground" : ""]}>{row.host.name}</span>
          {#if phone && (failed || issue || hooks)}
            <!-- The phone's second line: the sentence about the host and the hook chip, never the host name's room. -->
            <span class="flex min-w-0 items-center gap-2">
              {#if failed}
                <span class="text-muted-foreground min-w-0 truncate text-xs">{failed.sentence}</span>
              {:else if issue}
                <span class="text-muted-foreground min-w-0 truncate text-xs">{issue.kind === "offline" ? standingWords(row) : issue.label}</span>
              {/if}
              {#if hooks}<HostHooksChip chip={hooks} testId="home-host-hooks" />{/if}
            </span>
          {/if}
        </span>
        {#if failed}
          <!-- The chip sits after the link: a button inside a link is not allowed. -->
        {:else if issue?.kind === "update"}
          {#if !phone}<Badge variant="outline" class={issue.urgent ? "text-status-danger" : "text-status-info"} title={issue.label}>{copy.updateAvailable}</Badge>{/if}
        {:else if issue?.kind === "offline"}
          {#if !phone}<span class="text-muted-foreground shrink-0 text-xs">{standingWords(row)}</span>{/if}
        {:else}
          {#if row.host.state === "online"}
            <!-- The load at a glance, as the column's two bars draw it; the history is the host page's.
                 A value the host has not reported yet is not drawn: no meter and no dash. -->
            {#each [{ label: "CPU", pct: row.resources.cpuPct }, { label: "MEM", pct: row.resources.memPct }].filter((bar) => typeof bar.pct === "number") as bar (bar.label)}
              <span class="text-muted-foreground hidden shrink-0 items-center gap-1.5 text-xs tabular-nums sm:flex" data-pdmux-home-load={bar.label}>
                {bar.label}
                <span class="bg-track block h-1 w-9 overflow-hidden rounded-full" aria-hidden="true">
                  <span class={["block h-full rounded-full", barTone(bar.pct)]} style={`width:${Math.max(0, Math.min(100, bar.pct ?? 0))}%`}></span>
                </span>
                <span class="text-foreground w-8 text-end">{pctWords(bar.pct)}</span>
              </span>
            {/each}
          {/if}
          <span class="text-muted-foreground min-w-14 shrink-0 text-end text-xs whitespace-nowrap tabular-nums">{fmt(copy.sessionCount, { n: sessions })}</span>
        {/if}
      </a>
      {#if failed}
        <!-- A failure is not optional information: the phone shows it too. -->
        <span class="me-2 shrink-0"><UpdateFailureChip word={failed.word} sentence={failed.sentence} testId="home-host-update-failed" /></span>
      {/if}
      {#if hooks && !phone}
        <!-- Quiet: one chip, after the link like the failure chip, and only for a connected host that is behind.
             On a phone it is on the second line, inside the link, so it never takes the host name's room. -->
        <span class="me-2"><HostHooksChip chip={hooks} testId="home-host-hooks" /></span>
      {/if}
      {#if failed || issue?.kind === "update"}
        <Button size="sm" variant="outline" class={["h-7 shrink-0 pointer-coarse:h-11", phone ? "me-4" : "me-2"]} href={`/hosts/${encodeURIComponent(row.host.id)}`} data-testid="home-host-action">{copy.update}</Button>
      {/if}
    </li>
  {/each}
  {#if never > 0}
    <!-- Words at the host names' x: the icon and its gap take the reach dot's place (both 16px wide). -->
    <li><NeverConnectedFold count={never} class={phone ? "min-h-14 gap-3 px-4" : "min-h-9 gap-2 px-2 text-xs pointer-coarse:min-h-11"} /></li>
  {/if}
</ul>
