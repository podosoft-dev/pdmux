<script lang="ts">
  import InfoHint from "#lib/components/info-hint.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import ListFilterIcon from "@lucide/svelte/icons/list-filter";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleMinusIcon from "@lucide/svelte/icons/circle-minus";
  import { untrack } from "svelte";
  import { ApiError } from "@podosoft/podokit-api-client";
  import { ListFilter, Pencil, Plus, Trash2 } from "@lucide/svelte";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import BellRingIcon from "@lucide/svelte/icons/bell-ring";
  import GaugeIcon from "@lucide/svelte/icons/gauge";
  import TimerIcon from "@lucide/svelte/icons/timer";
  import ToggleRightIcon from "@lucide/svelte/icons/toggle-right";
  import ZapIcon from "@lucide/svelte/icons/zap";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import DataTable, { type DataTableColumn, type SortState } from "#lib/components/data-table.svelte";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { SELECT_NAME_CONTENT } from "#lib/select-name-content.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { NotifyTarget } from "./notify-targets.svelte";

  type Severity = "info" | "warning" | "critical";
  type NotifyRule = {
    id: string;
    event: string;
    targetId: string;
    minSeverity: Severity;
    throttleSeconds: number;
    enabled: boolean;
  };
  const SEVERITIES: Severity[] = ["info", "warning", "critical"];

  const i18n = getI18n();
  const t = $derived(i18n.t.settings.notifier);
  let rules = $state<NotifyRule[]>([]);
  let targets = $state<NotifyTarget[]>([]);
  let busy = $state(false);
  let sort = $state<SortState | null>({ key: "event", dir: "asc" });
  let page = $state(1);

  let editing = $state<NotifyRule | null>(null);
  let dialogOpen = $state(false);
  let event = $state("");
  let targetId = $state("");
  let minSeverity = $state<Severity>("info");
  let throttle = $state<number | null>(0);
  let enabled = $state(true);

  const columns = $derived<DataTableColumn<NotifyRule>[]>([
    { key: "event", label: t.ruleEvent, icon: ZapIcon, sortable: true },
    { key: "target", label: t.ruleTarget, icon: BellRingIcon, sortable: true, value: (rule) => targetName(rule.targetId) },
    { key: "minSeverity", label: t.ruleMinSeverity, icon: GaugeIcon, sortable: true, hideBelow: "md", value: (rule) => SEVERITIES.indexOf(rule.minSeverity) },
    { key: "throttleSeconds", label: t.ruleThrottle, icon: TimerIcon, sortable: true, hideBelow: "lg" },
    { key: "enabled", label: t.ruleEnabled, icon: ToggleRightIcon, sortable: true, hideBelow: "sm" },
    { key: "actions", label: t.actions, class: "w-12 text-right" },
  ]);

  function targetName(id: string): string {
    return targets.find((target) => target.id === id)?.name ?? "—";
  }

  function severityName(severity: Severity): string {
    return t.severity[severity];
  }

  function errorText(error: unknown): string {
    return error instanceof ApiError ? error.message : String(error);
  }

  async function refresh(): Promise<void> {
    try {
      const [ruleList, targetList] = await Promise.all([
        api.get<{ rules: NotifyRule[] }>("/admin/notifier/rules"),
        api.get<{ targets: NotifyTarget[] }>("/admin/notifier/targets"),
      ]);
      rules = ruleList.rules;
      targets = targetList.targets;
    } catch {
      toast.error(t.rulesLoadFailed);
    }
  }

  function openAdd(): void {
    editing = null;
    event = "*";
    targetId = targets[0]?.id ?? "";
    minSeverity = "info";
    throttle = 0;
    enabled = true;
    dialogOpen = true;
  }

  function openEdit(rule: NotifyRule): void {
    editing = rule;
    event = rule.event;
    targetId = rule.targetId;
    minSeverity = rule.minSeverity;
    throttle = rule.throttleSeconds;
    enabled = rule.enabled;
    dialogOpen = true;
  }

  async function save(submit: SubmitEvent): Promise<void> {
    submit.preventDefault();
    busy = true;
    const body = {
      event: event.trim(),
      targetId,
      minSeverity,
      throttleSeconds: Math.max(0, Math.trunc(Number(throttle) || 0)),
      enabled,
    };
    try {
      if (editing) await api.patch(`/admin/notifier/rules/${editing.id}`, body);
      else await api.post("/admin/notifier/rules", body);
      dialogOpen = false;
      toast.success(t.ruleSaved);
      await refresh();
    } catch (error) {
      toast.error(fmt(t.ruleSaveFailed, { error: errorText(error) }));
    } finally {
      busy = false;
    }
  }

  async function remove(rule: NotifyRule): Promise<void> {
    busy = true;
    try {
      await api.del(`/admin/notifier/rules/${rule.id}`);
      toast.success(t.ruleRemoved);
      await refresh();
    } catch {
      toast.error(t.ruleRemoveFailed);
    } finally {
      busy = false;
    }
  }

  // Load once on mount; untrack keeps the state refresh() touches from re-running it.
  $effect(() => {
    untrack(() => void refresh());
  });
</script>

<div class="flex flex-col gap-3" data-testid="notify-rules">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="flex min-w-0 items-center gap-1">
      <h3 class="flex items-center gap-2 text-base font-semibold"><LabelIcon icon={ListFilterIcon} size="section" />{t.rulesTitle}</h3>
      <InfoHint label={t.rulesTitle} text={t.rulesDescription} />
    </div>
    <Button size="sm" disabled={busy || targets.length === 0} onclick={openAdd}><Plus class="size-4" /> {t.ruleAdd}</Button>
  </div>
  {#if targets.length === 0}
    <p class="text-muted-foreground text-sm">{t.ruleNeedsTarget}</p>
  {/if}

  <DataTable
    {columns}
    rows={rules}
    getKey={(rule) => rule.id}
    bind:sort
    bind:page
    perPage={15}
    empty={t.rulesEmpty}
    ariaLabel={t.rulesTitle}
  >
    {#snippet row(rule, ctx)}
      <Table.Cell class="font-mono text-xs whitespace-normal [overflow-wrap:anywhere]">
        <!-- A table cell ignores min-width; an inline block keeps short events whole. -->
        <span class="inline-block min-w-[10ch]">{rule.event}</span>
      </Table.Cell>
      <Table.Cell class="whitespace-normal [overflow-wrap:anywhere]">{targetName(rule.targetId)}</Table.Cell>
      <Table.Cell class={ctx.cellClass("minSeverity")}>{severityName(rule.minSeverity)}</Table.Cell>
      <Table.Cell class={ctx.cellClass("throttleSeconds")}>{rule.throttleSeconds}</Table.Cell>
      <Table.Cell class={ctx.cellClass("enabled")}>
        <Badge variant={rule.enabled ? "secondary" : "outline"}><LabelIcon icon={rule.enabled ? CircleCheckIcon : CircleMinusIcon} />{rule.enabled ? t.targetOn : t.targetOff}</Badge>
      </Table.Cell>
      <Table.Cell class="text-right">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button {...props} variant="ghost" size="icon" aria-label={`${t.actions}: ${rule.event}`} disabled={busy}>
                <EllipsisIcon class="size-4" />
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end">
            <DropdownMenu.Item onSelect={() => openEdit(rule)}><PopupIcon icon={Pencil} /> {t.edit}</DropdownMenu.Item>
            <DropdownMenu.Item variant="destructive" onSelect={() => remove(rule)}><PopupIcon icon={Trash2} /> {t.remove}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </Table.Cell>
    {/snippet}
  </DataTable>
</div>

<Dialog.Root bind:open={dialogOpen}>
  <Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={ListFilter} /> {editing ? t.ruleEdit : t.ruleAdd}</Dialog.Title>
    </Dialog.Header>
    <form class="flex min-w-0 flex-col gap-3" onsubmit={save} data-testid="notify-rule-form">
      <div class="flex flex-col gap-1.5">
        <Label for="notify-rule-event">{t.ruleEvent}</Label>
        <Input id="notify-rule-event" class="font-mono" bind:value={event} maxlength={128} required autocomplete="off" />
        <p class="text-muted-foreground text-xs">{t.ruleEventHint}</p>
      </div>
      <div class="flex flex-col gap-1.5">
        <Label for="notify-rule-target">{t.ruleTarget}</Label>
        <Select.Root type="single" bind:value={targetId}>
          <Select.Trigger id="notify-rule-target" class="min-w-0 w-full" title={targetName(targetId)}><SelectName text={targetName(targetId)} /></Select.Trigger>
          <Select.Content class={SELECT_NAME_CONTENT}>
            {#each targets as target (target.id)}
              <Select.Item value={target.id} label={target.name}><SelectName text={target.name} wrap /></Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      <div class="grid gap-3 sm:grid-cols-2">
        <div class="flex flex-col gap-1.5">
          <Label for="notify-rule-severity">{t.ruleMinSeverity}</Label>
          <Select.Root type="single" bind:value={minSeverity}>
            <Select.Trigger id="notify-rule-severity" class="w-full">{severityName(minSeverity)}</Select.Trigger>
            <Select.Content>
              {#each SEVERITIES as severity (severity)}
                <Select.Item value={severity} label={severityName(severity)}>{severityName(severity)}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
        </div>
        <div class="flex flex-col gap-1.5">
          <div class="flex items-center gap-1">
            <Label for="notify-rule-throttle">{t.ruleThrottle}</Label>
            <InfoHint label={t.ruleThrottle} text={t.ruleThrottleHelp} descriptionId="notify-rule-throttle-help" />
          </div>
          <Input id="notify-rule-throttle" aria-describedby="notify-rule-throttle-help notify-rule-throttle-hint" type="number" min={0} max={86400} step={1} bind:value={throttle} />
          <p id="notify-rule-throttle-hint" class="text-muted-foreground text-xs">{t.ruleThrottleHint}</p>
        </div>
      </div>
      <div class="flex items-center justify-between gap-3">
        <Label for="notify-rule-enabled">{t.ruleEnabled}</Label>
        <Switch id="notify-rule-enabled" bind:checked={enabled} />
      </div>
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (dialogOpen = false)}>{t.cancel}</Button>
        <Button type="submit" disabled={busy || !event.trim() || !targetId}>{t.save}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
