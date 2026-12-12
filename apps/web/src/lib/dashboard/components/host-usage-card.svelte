<script lang="ts">
  /**
   * A host's machine readings and AI usage on its own page: the same rows the overview's host
   * card draws (`ResourceRow`, `UsageRow`). The desktop list column shows only two bars per host
   * (2026-12 redesign, B), so this is where the numbers behind them live.
   */
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import { ResourceRow } from "@pdmux/ui";
  import * as Card from "#lib/components/ui/card/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { hostMetrics } from "../host-metrics";
  import { useHostRows } from "../host-rows.svelte";
  import { useShellState } from "../shell-state.svelte";
  import { uiTranslate } from "../ui-i18n";
  import UsageRow from "./usage-row.svelte";

  let { hostId }: { hostId: string } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.overview.hosts);
  const t = $derived(uiTranslate(i18n.t));
  const shell = useShellState();
  const rows = useHostRows();
  const row = $derived(rows().find((candidate) => candidate.host.id === hostId) ?? null);
  /** The package's rows plot epoch SECONDS (the metrics API's unit); `now` is the feed's milliseconds. */
  const nowSec = $derived(Math.floor(shell.feed.now / 1000));
  const windowLabels = $derived({ session: i18n.t.dash.usageWindow.session, weekly: i18n.t.dash.usageWindow.weekly, monthly: i18n.t.dash.usageWindow.monthly });
</script>

{#if row}
  <Card.Root class="shrink-0" data-testid="host-usage">
    <Card.Header>
      <Card.Title class="flex items-center gap-2"><ActivityIcon class="size-4" aria-hidden="true" />{copy.caption}</Card.Title>
    </Card.Header>
    <Card.Content class="flex flex-col gap-3">
      <ul class="pdmux pdmux-widget [--pdmux-card-label-w:3.5rem]" data-testid="host-usage-resources">
        {#each hostMetrics(row) as metric (metric.key)}
          <ResourceRow label={metric.label} pct={metric.pct} samples={row.history?.[metric.key] ?? []} now={nowSec} windowSec={shell.feed.windowSec} hint={metric.hint} hotPct={metric.hot} {t} />
        {/each}
      </ul>
      {#if row.agents.length}
        <ul class="pdmux pdmux-widget [--pdmux-card-label-w:3.5rem]" aria-label={copy.usage} data-testid="host-usage-ai">
          {#each row.agents as agent (agent.provider)}
            <UsageRow row={agent} {windowLabels} {t} />
          {/each}
        </ul>
      {:else}
        <p class="text-muted-foreground text-sm">{copy.noUsage}</p>
      {/if}
    </Card.Content>
  </Card.Root>
{/if}
