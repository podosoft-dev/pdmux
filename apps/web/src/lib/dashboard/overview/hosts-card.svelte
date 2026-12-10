<script lang="ts">
  /**
   * Each host's machine and AI usage: what the column used to show in its expandable widgets,
   * moved here so the column can stay one line per host. The rows themselves are the package's
   * content components (`ResourceRow`, `UsageGaugeRow`) — the same drawing, not a second one.
   */
  import ServerIcon from "@lucide/svelte/icons/server";
  import { HOT_PCT, SWAP_HOT_PCT } from "@pdmux/core";
  import { ResourceRow } from "@pdmux/ui";
  import UsageRow from "../components/usage-row.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import ReachDot from "../components/reach-dot.svelte";
  import type { ShellHostRow } from "../host-rows.svelte";
  import { uiTranslate } from "../ui-i18n";

  let { rows, now, windowSec }: { rows: readonly ShellHostRow[]; now: number; windowSec: number } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.hosts);
  const t = $derived(uiTranslate(i18n.t));
  /** The package's rows plot epoch SECONDS (the metrics API's unit); `now` is the feed's milliseconds. */
  const nowSec = $derived(Math.floor(now / 1000));
  const windowLabels = $derived({ session: i18n.t.dash.usageWindow.session, weekly: i18n.t.dash.usageWindow.weekly, monthly: i18n.t.dash.usageWindow.monthly });
  // The words the column's mark uses, so the two places name a state the same way.
  const reachLabel = (state: "online" | "offline" | "unknown"): string =>
    state === "offline" ? t("pdmux.host.stopped", "stopped") : state === "unknown" ? t("pdmux.host.unknown", "unknown") : t("pdmux.host.online", "online");

  function metrics(row: ShellHostRow): { key: "cpu" | "mem" | "swap" | "disk"; label: string; pct: number | null | undefined; hint: string; hot: number }[] {
    const r = row.resources;
    return [
      { key: "cpu", label: "CPU", pct: r.cpuPct, hint: "", hot: HOT_PCT },
      { key: "mem", label: "MEM", pct: r.memPct, hint: r.memHint ?? "", hot: HOT_PCT },
      { key: "swap", label: "SWAP", pct: r.swapPct, hint: r.swapHint ?? "", hot: SWAP_HOT_PCT },
      { key: "disk", label: "DISK", pct: r.diskPct, hint: r.diskHint ?? "", hot: HOT_PCT },
    ];
  }
</script>

<Card.Root class="gap-3" data-testid="overview-hosts">
  <Card.Header>
    <Card.Title class="flex items-center gap-2 text-sm font-medium"><ServerIcon class="size-4" aria-hidden="true" />{copy.title}</Card.Title>
    <Card.Description>{copy.caption}</Card.Description>
  </Card.Header>
  <Card.Content>
    {#if rows.length === 0}
      <p class="text-muted-foreground flex items-center gap-2 py-6 text-sm"><ServerIcon class="size-4" aria-hidden="true" />{copy.empty}</p>
    {:else}
      <ul class="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,16rem),1fr))]">
        {#each rows as row (row.host.id)}
          <li class="border-border flex min-w-0 flex-col gap-2 rounded-lg border p-3" data-testid="overview-host" data-host-id={row.host.id} data-state={row.host.state}>
            <div class="flex min-w-0 items-center gap-2">
              <ReachDot state={row.host.state ?? "online"} label={reachLabel(row.host.state ?? "online")} />
              <a
                href={`/hosts/${encodeURIComponent(row.host.id)}`}
                class="focus-visible:ring-ring/50 min-w-0 flex-1 truncate rounded-sm text-sm font-medium outline-none hover:underline focus-visible:ring-3"
                aria-label={fmt(copy.open, { host: row.host.name })}
                title={row.host.name}
                data-testid="overview-host-open">{row.host.name}</a
              >
              {#if row.host.update && row.host.update.kind !== "busy"}
                <Badge variant={row.host.update.kind === "urgent" ? "destructive" : "secondary"} title={row.host.update.label} aria-label={row.host.update.label}>{row.host.update.short ?? row.host.update.label}</Badge>
              {:else if row.host.update}
                <Badge variant="outline" title={row.host.update.label} aria-label={row.host.update.label}>{row.host.update.short ?? row.host.update.label}</Badge>
              {/if}
              {#if row.host.power}
                <Badge variant={row.host.power.kind === "error" ? "destructive" : "outline"} title={row.host.power.label} aria-label={row.host.power.label}>{row.host.power.short ?? row.host.power.label}</Badge>
              {/if}
            </div>
            <ul class="pdmux pdmux-widget [--pdmux-card-label-w:3.5rem]" data-testid="overview-host-resources">
              {#each metrics(row) as metric (metric.key)}
                <ResourceRow label={metric.label} pct={metric.pct} samples={row.history?.[metric.key] ?? []} now={nowSec} {windowSec} hint={metric.hint} hotPct={metric.hot} {t} />
              {/each}
            </ul>
            {#if row.agents.length}
              <!-- Room for a provider's whole name: the column's 44px label fits `CPU`, not `Claude`. -->
              <ul class="pdmux pdmux-widget [--pdmux-card-label-w:3.5rem]" aria-label={copy.usage} data-testid="overview-host-usage">
                {#each row.agents as agent (agent.provider)}
                  <UsageRow row={agent} {windowLabels} {t} />
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </Card.Content>
</Card.Root>
