<script lang="ts">
  import AlignLeftIcon from "@lucide/svelte/icons/align-left";
  import GaugeIcon from "@lucide/svelte/icons/gauge";
  import ZapIcon from "@lucide/svelte/icons/zap";
  import { PDMUX_NOTIFY_EVENTS, type NotifySeverity } from "@pdmux/core";
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { getI18n } from "#lib/i18n/index.js";

  // The events pdmux sends to PodoKit's notifier, for whoever writes the rules on the
  // Notifications tab. Read-only: the targets and rules themselves are PodoKit's screen.
  type EventRow = { event: string; severity: NotifySeverity; description: string };

  const i18n = getI18n();
  const t = $derived(i18n.t.notifyEvents);
  const rows = $derived<EventRow[]>(PDMUX_NOTIFY_EVENTS.map((entry) => ({
    event: entry.event,
    severity: entry.severity,
    description: t.events[entry.key],
  })));
  const columns = $derived<DataTableColumn<EventRow>[]>([
    { key: "event", icon: ZapIcon, label: t.event },
    { key: "severity", icon: GaugeIcon, label: t.severity, hideBelow: "sm" },
    { key: "description", icon: AlignLeftIcon, label: t.description, hideBelow: "sm" },
  ]);

  function variantOf(severity: NotifySeverity): "secondary" | "outline" | "destructive" {
    if (severity === "critical") return "destructive";
    if (severity === "warning") return "outline";
    return "secondary";
  }
</script>

<Card.Root data-testid="pdmux-notify-events">
  <Card.Header>
    <Card.Title class="flex items-center gap-1">{t.title}<InfoHint label={t.title} text={t.intro} /></Card.Title>
  </Card.Header>
  <Card.Content>
    <DataTable {columns} {rows} perPage={0} ariaLabel={t.title} empty={t.empty} getKey={(row) => row.event}>
      {#snippet row(entry, context)}
        <Table.Cell class="{context.cellClass('event')} whitespace-normal">
          <!-- On a phone a name may break at its dots; from `sm` up it stays whole. Two spans, because
               Chromium breaks at a <wbr> even under `white-space: nowrap`. -->
          <span class="font-mono text-xs" data-testid="pdmux-notify-event-name"
            ><span class="whitespace-nowrap max-sm:hidden">{entry.event}</span
            ><span class="sm:hidden">{#each entry.event.split(".") as part, index}{#if index > 0}.<wbr />{/if}{part}{/each}</span
          ></span>
          <!-- Below `sm` the other two columns fold in here: a phone reads one column, not a sideways scroll. -->
          <div class="mt-1 flex flex-col items-start gap-1 sm:hidden" data-testid="pdmux-notify-event-folded">
            <Badge variant={variantOf(entry.severity)}>{t.levels[entry.severity]}</Badge>
            <!-- `wrap-anywhere`: a description may name a setting, one long word that would set the width. -->
            <span class="text-muted-foreground text-sm wrap-anywhere">{entry.description}</span>
          </div>
        </Table.Cell>
        <Table.Cell class={context.cellClass("severity")}>
          <Badge variant={variantOf(entry.severity)}>{t.levels[entry.severity]}</Badge>
        </Table.Cell>
        <Table.Cell class="{context.cellClass('description')} text-muted-foreground whitespace-normal text-sm wrap-anywhere">{entry.description}</Table.Cell>
      {/snippet}
    </DataTable>
  </Card.Content>
</Card.Root>
