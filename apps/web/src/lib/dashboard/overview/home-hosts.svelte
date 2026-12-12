<script lang="ts">
  /**
   * The hosts on the home page: a quiet section (2026-12 review, correction e). A host that stopped
   * answering or has an agent to update is not blocked on anyone, so it is not in "waiting for you"
   * and not in any badge; it is here, with what is wrong and the one action for it, and the count is
   * muted. The PC home also lists healthy hosts (up to `limit`, the ones that want looking at first);
   * a phone lists only those that want looking at.
   */
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import ReachDot from "../components/reach-dot.svelte";
  import { disconnectedWords } from "../disconnected";
  import { barTone, pctWords } from "../load-bar";
  import type { ShellHostRow } from "../host-rows.svelte";
  import { uiTranslate } from "../ui-i18n";
  import type { HostIssue } from "./overview-model";

  let { rows, issues, now, variant, limit = 6 }: { rows: readonly ShellHostRow[]; issues: HostIssue[]; now: number; variant: "card" | "rows"; limit?: number } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.home);
  const list = $derived(i18n.t.shellNav.list);
  const t = $derived(uiTranslate(i18n.t));
  const phone = $derived(variant === "rows");
  const reachLabel = (state: "online" | "offline" | "unknown"): string =>
    state === "offline" ? t("pdmux.host.stopped", "stopped") : state === "unknown" ? t("pdmux.host.unknown", "unknown") : t("pdmux.host.online", "online");

  const byHost = $derived(new Map(issues.map((issue) => [issue.hostId, issue])));
  /** The ones that want looking at first, in `hostIssues` order, then the rest in the column's order. */
  const shown = $derived.by((): ShellHostRow[] => {
    const wanted = issues.map((issue) => rows.find((row) => row.host.id === issue.hostId)).filter((row): row is ShellHostRow => Boolean(row));
    const unique = [...new Set(wanted)];
    if (phone) return unique;
    return [...unique, ...rows.filter((row) => !byHost.has(row.host.id))].slice(0, limit);
  });
  const gone = (row: ShellHostRow): string =>
    disconnectedWords(row.view.lastSeenAt, now, { disconnected: list.disconnected, never: list.neverConnected, days: list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes });
  const ROW = $derived(phone ? "flex min-h-14 items-center gap-3 px-4 py-2" : "flex min-h-9 items-center gap-2 px-2 py-1 pointer-coarse:min-h-11");
</script>

<ul data-testid="home-hosts-list">
  {#each shown as row (row.host.id)}
    {@const issue = byHost.get(row.host.id)}
    {@const sessions = row.view.sessions?.length ?? 0}
    <li class={ROW} data-pdmux-home-host={row.host.name} data-pdmux-issue={issue?.kind ?? "none"}>
      <ReachDot state={row.host.state ?? "unknown"} label={reachLabel(row.host.state ?? "unknown")} class="size-3.5 shrink-0" />
      <span class="min-w-0 flex-1">
        <span class={["block truncate", phone ? "text-sm font-medium" : "text-ui font-medium", row.host.state === "offline" ? "text-muted-foreground" : ""]}>{row.host.name}</span>
        {#if phone && issue}
          <span class="text-muted-foreground block truncate text-xs">{issue.kind === "offline" ? gone(row) : issue.label}</span>
        {/if}
      </span>
      {#if issue?.kind === "update"}
        {#if !phone}<Badge variant="outline" class={issue.urgent ? "text-status-danger" : "text-status-info"} title={issue.label}>{copy.updateAvailable}</Badge>{/if}
        <Button size="sm" variant="outline" class="h-7 shrink-0 pointer-coarse:h-11" href={`/hosts/${encodeURIComponent(row.host.id)}`} data-testid="home-host-action">{copy.update}</Button>
      {:else if issue?.kind === "offline"}
        {#if !phone}<span class="text-muted-foreground shrink-0 text-xs">{gone(row)}</span>{/if}
        <Button size="sm" variant="ghost" class="h-7 shrink-0 pointer-coarse:h-11" href={`/hosts/${encodeURIComponent(row.host.id)}`} data-testid="home-host-action">{i18n.t.overview.needs.openHost}</Button>
      {:else}
        {#if row.host.state === "online"}
          {#each [{ label: "CPU", pct: row.resources.cpuPct }, { label: "MEM", pct: row.resources.memPct }] as bar (bar.label)}
            <!-- The load at a glance, as the column's two bars draw it; the history is the host page's. -->
            <span class="text-muted-foreground hidden shrink-0 items-center gap-1.5 text-xs tabular-nums sm:flex" data-pdmux-home-load={bar.label}>
              {bar.label}
              <span class="bg-track block h-1 w-9 overflow-hidden rounded-full" aria-hidden="true">
                <span class={["block h-full rounded-full", barTone(bar.pct)]} style={`width:${Math.max(0, Math.min(100, bar.pct ?? 0))}%`}></span>
              </span>
              <span class="text-foreground w-8 text-end">{pctWords(bar.pct)}</span>
            </span>
          {/each}
        {/if}
        <span class="text-muted-foreground w-14 shrink-0 text-end text-xs tabular-nums">{fmt(copy.sessionCount, { n: sessions })}</span>
      {/if}
    </li>
  {/each}
</ul>
