<script lang="ts">
  import { untrack } from "svelte";
  import { RefreshCw } from "@lucide/svelte";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import DataTable, { type DataTableColumn } from "#lib/components/data-table.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import { formatDateTime, getI18n } from "#lib/i18n/index.js";

  type DeliveryStatus = "queued" | "sent" | "failed";
  type Delivery = {
    id: string;
    event: string;
    severity: "info" | "warning" | "critical";
    targetName: string;
    channel: string;
    status: DeliveryStatus;
    attempts: number;
    title: string;
    lastError: string | null;
    createdAt: string;
    sentAt: string | null;
  };
  const PAGE = 50;

  const i18n = getI18n();
  const t = $derived(i18n.t.settings.notifier);
  let deliveries = $state<Delivery[]>([]);
  let status = $state<"all" | DeliveryStatus>("all");
  let busy = $state(false);
  let more = $state(false);

  // Newest first from the server; the table keeps that order.
  const columns = $derived<DataTableColumn<Delivery>[]>([
    { key: "createdAt", label: t.deliveryTime, hideBelow: "sm" },
    { key: "title", label: t.deliveryTitle },
    { key: "event", label: t.deliveryEvent, hideBelow: "lg" },
    { key: "target", label: t.deliveryTarget, hideBelow: "md" },
    { key: "status", label: t.deliveryStatus },
    { key: "attempts", label: t.deliveryAttempts, hideBelow: "lg" },
    { key: "lastError", label: t.deliveryError, hideBelow: "md" },
  ]);

  function channelName(type: string): string {
    return (t.channelNames as Record<string, string>)[type] ?? type;
  }

  function statusVariant(value: DeliveryStatus): "secondary" | "outline" | "destructive" {
    if (value === "sent") return "secondary";
    if (value === "failed") return "destructive";
    return "outline";
  }

  async function load(append: boolean): Promise<void> {
    busy = true;
    const params = new URLSearchParams({ limit: String(PAGE) });
    if (status !== "all") params.set("status", status);
    const last = deliveries.at(-1);
    if (append && last) params.set("before", last.createdAt);
    try {
      const page = (await api.get<{ deliveries: Delivery[] }>(`/admin/notifier/deliveries?${params}`)).deliveries;
      deliveries = append ? [...deliveries, ...page] : page;
      more = page.length === PAGE;
    } catch {
      toast.error(t.deliveriesLoadFailed);
    } finally {
      busy = false;
    }
  }

  // Reload when the filter changes. untrack: load() reads and writes the list,
  // which would otherwise make this effect run again after every load.
  $effect(() => {
    void status;
    untrack(() => void load(false));
  });
</script>

<div class="flex flex-col gap-3" data-testid="notify-deliveries">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h3 class="text-base font-semibold">{t.deliveriesTitle}</h3>
      <p class="text-muted-foreground text-sm">{t.deliveriesDescription}</p>
    </div>
    <div class="flex items-end gap-2">
      <div class="flex flex-col gap-1.5">
        <Label for="notify-delivery-status" class="sr-only">{t.statusFilter}</Label>
        <Select.Root type="single" bind:value={status}>
          <Select.Trigger id="notify-delivery-status" class="w-32" aria-label={t.statusFilter}>
            {status === "all" ? t.statusAll : t.status[status]}
          </Select.Trigger>
          <Select.Content>
            <Select.Item value="all" label={t.statusAll}>{t.statusAll}</Select.Item>
            {#each ["queued", "sent", "failed"] as const as value (value)}
              <Select.Item {value} label={t.status[value]}>{t.status[value]}</Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      <Button variant="outline" size="sm" disabled={busy} onclick={() => load(false)}>
        <RefreshCw class="size-4" /> {t.refresh}
      </Button>
    </div>
  </div>

  <DataTable {columns} rows={deliveries} getKey={(row) => row.id} empty={t.deliveriesEmpty} ariaLabel={t.deliveriesTitle}>
    {#snippet row(delivery, ctx)}
      <Table.Cell class={`${ctx.cellClass("createdAt") ?? ""} text-muted-foreground whitespace-nowrap`}>{formatDateTime(delivery.createdAt)}</Table.Cell>
      <Table.Cell class="max-w-48 sm:max-w-64" title={delivery.title}>
        <div class="truncate">{delivery.title}</div>
        <!-- The time column is hidden on small screens; show it under the title. -->
        <div class="text-muted-foreground text-xs sm:hidden">{formatDateTime(delivery.createdAt)}</div>
      </Table.Cell>
      <Table.Cell class={`${ctx.cellClass("event") ?? ""} font-mono text-xs`}>{delivery.event}</Table.Cell>
      <Table.Cell class={ctx.cellClass("target")}>
        {delivery.targetName} <span class="text-muted-foreground">· {channelName(delivery.channel)}</span>
      </Table.Cell>
      <Table.Cell><Badge variant={statusVariant(delivery.status)}>{t.status[delivery.status]}</Badge></Table.Cell>
      <Table.Cell class={ctx.cellClass("attempts")}>{delivery.attempts}</Table.Cell>
      <Table.Cell class={`${ctx.cellClass("lastError") ?? ""} text-muted-foreground max-w-64 truncate`} title={delivery.lastError ?? ""}>
        {delivery.lastError ?? "—"}
      </Table.Cell>
    {/snippet}
  </DataTable>

  {#if more}
    <div class="flex justify-center">
      <Button variant="outline" size="sm" disabled={busy} onclick={() => load(true)}>{t.loadMore}</Button>
    </div>
  {/if}
</div>
