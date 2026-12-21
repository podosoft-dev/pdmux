<script lang="ts" module>
  // Shapes of the notifier module's /admin/notifier API (targets and channels).
  export type ChannelFieldKind = "text" | "secret" | "url" | "list" | "switch";
  export type ChannelField = { key: string; kind: ChannelFieldKind; required: boolean; maxLength: number };
  export type ChannelInfo = { type: string; fields: ChannelField[] };
  export type NotifyTarget = {
    id: string;
    name: string;
    channel: string;
    enabled: boolean;
    settings: Record<string, string>;
    secrets: Record<string, boolean>;
    /** Set for a Telegram target whose buttons decide in the chat. */
    interactive?: { available: boolean; botUsername: string | null; lastPolledAt: string | null; lastError: string | null };
    createdAt: string;
    updatedAt: string;
  };
</script>

<script lang="ts">
  import MousePointerClickIcon from "@lucide/svelte/icons/mouse-pointer-click";
  import InfoHint from "#lib/components/info-hint.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import BellRingIcon from "@lucide/svelte/icons/bell-ring";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleMinusIcon from "@lucide/svelte/icons/circle-minus";
  import { untrack } from "svelte";
  import { ApiError } from "@podosoft/podokit-api-client";
  import { BellRing, Pencil, Plus, Send, Trash2 } from "@lucide/svelte";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import RadioIcon from "@lucide/svelte/icons/radio";
  import ToggleRightIcon from "@lucide/svelte/icons/toggle-right";
  import TypeIcon from "@lucide/svelte/icons/type";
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
  import { Switch } from "#lib/components/ui/switch/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { LOCALES, localeNames } from "#lib/i18n/messages.js";

  const i18n = getI18n();
  const t = $derived(i18n.t.settings.notifier);
  let channels = $state<ChannelInfo[]>([]);
  let targets = $state<NotifyTarget[]>([]);
  let loaded = $state(false);
  let busy = $state(false);
  let sort = $state<SortState | null>({ key: "name", dir: "asc" });
  let page = $state(1);

  // The add/edit dialog.
  let editing = $state<NotifyTarget | null>(null);
  let dialogOpen = $state(false);
  let name = $state("");
  let channel = $state("telegram");
  let enabled = $state(true);
  let values = $state<Record<string, string>>({});
  // The target's `locale` setting (every channel): AUTO_LOCALE stores an empty value.
  const AUTO_LOCALE = "auto";
  let locale = $state(AUTO_LOCALE);

  let removing = $state<NotifyTarget | null>(null);
  let removeOpen = $state(false);

  const fields = $derived(channels.find((entry) => entry.type === channel)?.fields ?? []);
  const columns = $derived<DataTableColumn<NotifyTarget>[]>([
    { key: "name", label: t.targetName, icon: TypeIcon, sortable: true },
    { key: "channel", label: t.targetChannel, icon: RadioIcon, sortable: true, value: (row) => channelName(row.channel) },
    { key: "enabled", label: t.targetEnabled, icon: ToggleRightIcon, sortable: true, hideBelow: "sm" },
    { key: "actions", label: t.actions, class: "w-12 text-right" },
  ]);

  function channelName(type: string): string {
    return (t.channelNames as Record<string, string>)[type] ?? type;
  }

  function channelHint(type: string): string {
    return (t.channelHints as Record<string, string>)[type] ?? "";
  }

  function fieldLabel(type: string, key: string): string {
    return (t.fieldLabels as Record<string, Record<string, string>>)[type]?.[key] ?? key;
  }

  function localeName(value: string): string {
    return value === AUTO_LOCALE ? t.targetLocaleAuto : (localeNames[value] ?? value);
  }

  function errorText(error: unknown): string {
    return error instanceof ApiError ? error.message : String(error);
  }

  async function refresh(): Promise<void> {
    try {
      const [channelList, targetList] = await Promise.all([
        api.get<{ channels: ChannelInfo[] }>("/admin/notifier/channels"),
        api.get<{ targets: NotifyTarget[] }>("/admin/notifier/targets"),
      ]);
      channels = channelList.channels;
      targets = targetList.targets;
      loaded = true;
    } catch {
      toast.error(t.targetsLoadFailed);
    }
  }

  function openAdd(): void {
    editing = null;
    name = "";
    channel = channels[0]?.type ?? "telegram";
    enabled = true;
    values = {};
    locale = AUTO_LOCALE;
    dialogOpen = true;
  }

  function openEdit(target: NotifyTarget): void {
    editing = target;
    name = target.name;
    channel = target.channel;
    enabled = target.enabled;
    values = { ...target.settings };
    locale = target.settings.locale || AUTO_LOCALE;
    dialogOpen = true;
  }

  function secretPlaceholder(key: string): string {
    return editing?.secrets[key] ? t.secretSaved : t.secretMissing;
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    busy = true;
    // A blank secret keeps the stored one; other fields are sent as they are.
    const settings: Record<string, string> = {};
    for (const field of fields) {
      const value = (values[field.key] ?? "").trim();
      if (field.kind === "secret" && !value) continue;
      settings[field.key] = field.kind === "switch" ? String(value === "true") : value;
    }
    settings.locale = locale === AUTO_LOCALE ? "" : locale;
    try {
      if (editing) {
        await api.patch(`/admin/notifier/targets/${editing.id}`, { name: name.trim(), enabled, settings });
      } else {
        await api.post("/admin/notifier/targets", { name: name.trim(), channel, enabled, settings });
      }
      dialogOpen = false;
      toast.success(t.targetSaved);
      await refresh();
    } catch (error) {
      toast.error(fmt(t.targetSaveFailed, { error: errorText(error) }));
    } finally {
      busy = false;
    }
  }

  async function sendTest(target: NotifyTarget): Promise<void> {
    busy = true;
    try {
      const result = await api.post<{ ok: boolean; error?: string }>(`/admin/notifier/targets/${target.id}/test`);
      if (result.ok) toast.success(fmt(t.targetTestSent, { name: target.name }));
      else toast.error(fmt(t.targetTestFailed, { name: target.name, error: result.error ?? "" }));
    } catch (error) {
      toast.error(fmt(t.targetTestFailed, { name: target.name, error: errorText(error) }));
    } finally {
      busy = false;
    }
  }

  async function remove(): Promise<void> {
    if (!removing) return;
    busy = true;
    try {
      await api.del(`/admin/notifier/targets/${removing.id}`);
      removeOpen = false;
      toast.success(t.targetRemoved);
      await refresh();
    } catch {
      toast.error(t.targetRemoveFailed);
    } finally {
      busy = false;
    }
  }

  // Load once on mount; untrack keeps the state refresh() touches from re-running it.
  $effect(() => {
    untrack(() => void refresh());
  });
</script>

<div class="flex flex-col gap-3" data-testid="notify-targets">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div class="flex min-w-0 items-center gap-1">
      <h3 class="flex items-center gap-2 text-base font-semibold"><LabelIcon icon={BellRingIcon} size="section" />{t.targetsTitle}</h3>
      <InfoHint label={t.targetsTitle} text={t.targetsDescription} />
    </div>
    <Button size="sm" disabled={busy || !loaded} onclick={openAdd}><Plus class="size-4" /> {t.targetAdd}</Button>
  </div>

  <DataTable
    {columns}
    rows={targets}
    getKey={(row) => row.id}
    bind:sort
    bind:page
    perPage={15}
    empty={t.targetsEmpty}
    ariaLabel={t.targetsTitle}
  >
    {#snippet row(target, ctx)}
      <Table.Cell class="font-medium whitespace-normal [overflow-wrap:anywhere]">{target.name}</Table.Cell>
      <Table.Cell>
        <span class="flex flex-wrap items-center gap-1.5">
          {channelName(target.channel)}
          {#if target.settings.interactive === "true"}
            <Badge variant="outline" data-testid="notify-target-interactive"><LabelIcon icon={MousePointerClickIcon} />{t.interactiveBadge}</Badge>
          {/if}
        </span>
      </Table.Cell>
      <Table.Cell class={ctx.cellClass("enabled")}>
        <Badge variant={target.enabled ? "secondary" : "outline"}><LabelIcon icon={target.enabled ? CircleCheckIcon : CircleMinusIcon} />{target.enabled ? t.targetOn : t.targetOff}</Badge>
      </Table.Cell>
      <Table.Cell class="text-right">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button {...props} variant="ghost" size="icon" aria-label={`${t.actions}: ${target.name}`} disabled={busy}>
                <EllipsisIcon class="size-4" />
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end">
            <DropdownMenu.Item onSelect={() => sendTest(target)}><PopupIcon icon={Send} /> {t.targetTest}</DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => openEdit(target)}><PopupIcon icon={Pencil} /> {t.edit}</DropdownMenu.Item>
            <DropdownMenu.Item
              variant="destructive"
              onSelect={() => {
                removing = target;
                removeOpen = true;
              }}
            ><PopupIcon icon={Trash2} /> {t.remove}</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </Table.Cell>
    {/snippet}
  </DataTable>
</div>

<Dialog.Root bind:open={dialogOpen}>
  <Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={BellRing} /> {editing ? t.targetEdit : t.targetAdd}</Dialog.Title>
      <Dialog.Description>{channelHint(channel)}</Dialog.Description>
    </Dialog.Header>
    <form class="flex flex-col gap-3" onsubmit={save} data-testid="notify-target-form">
      <div class="flex flex-col gap-1.5">
        <Label for="notify-target-name">{t.targetName}</Label>
        <Input id="notify-target-name" bind:value={name} maxlength={80} required autocomplete="off" />
      </div>
      <div class="flex flex-col gap-1.5">
        <Label for="notify-target-channel">{t.targetChannel}</Label>
        <Select.Root type="single" bind:value={channel} disabled={editing !== null}>
          <Select.Trigger id="notify-target-channel" class="w-full">{channelName(channel)}</Select.Trigger>
          <Select.Content>
            {#each channels as entry (entry.type)}
              <Select.Item value={entry.type} label={channelName(entry.type)}>{channelName(entry.type)}</Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      {#each fields as field (`${channel}.${field.key}`)}
        {#if field.kind === "switch"}
          <div class="flex flex-col gap-1.5" data-testid={`notify-field-${field.key}`}>
            <div class="flex items-center justify-between gap-3">
              <div class="flex items-center gap-1">
                <Label for={`notify-field-${field.key}`}>{fieldLabel(channel, field.key)}</Label>
                {#if field.key === "interactive"}
                  <InfoHint label={fieldLabel(channel, field.key)} text={t.interactiveHelp} descriptionId="notify-interactive-help" />
                {/if}
              </div>
              <Switch
                id={`notify-field-${field.key}`}
                aria-describedby={field.key === "interactive" ? "notify-interactive-help notify-interactive-note" : undefined}
                checked={values[field.key] === "true"}
                onCheckedChange={(checked) => (values[field.key] = checked ? "true" : "")}
              />
            </div>
            {#if field.key === "interactive"}
              <p id="notify-interactive-note" class="text-muted-foreground text-xs">{t.interactiveNote}</p>
              {#if values.interactive === "true" && editing?.interactive}
                {@const status = editing.interactive}
                <p class="text-xs" data-testid="notify-interactive-status">
                  {#if !status.available}
                    <span class="text-status-danger">{t.interactiveNeedsJobs}</span>
                  {:else if status.lastError}
                    <span class="text-status-danger">{fmt(t.interactiveError, { error: status.lastError })}</span>
                  {:else if status.lastPolledAt}
                    {fmt(t.interactiveActive, { time: formatDateTime(status.lastPolledAt) })}
                  {:else}
                    {t.interactiveWaiting}
                  {/if}
                </p>
              {/if}
            {/if}
          </div>
        {:else}
        <div class="flex flex-col gap-1.5">
          <Label for={`notify-field-${field.key}`}>{fieldLabel(channel, field.key)}</Label>
          {#if field.kind === "secret"}
            <Input
              id={`notify-field-${field.key}`}
              type="password"
              autocomplete="off"
              maxlength={field.maxLength}
              placeholder={secretPlaceholder(field.key)}
              required={field.required && !editing?.secrets[field.key]}
              bind:value={values[field.key]}
            />
          {:else}
            <Input
              id={`notify-field-${field.key}`}
              type={field.kind === "url" ? "url" : "text"}
              inputmode={field.kind === "list" ? "email" : undefined}
              autocomplete="off"
              maxlength={field.maxLength}
              required={field.required}
              bind:value={values[field.key]}
            />
          {/if}
        </div>
        {/if}
      {/each}
      <div class="flex flex-col gap-1.5">
        <div class="flex items-center gap-1">
          <Label for="notify-target-locale">{t.targetLocale}</Label>
          <InfoHint label={t.targetLocale} text={t.targetLocaleHelp} descriptionId="notify-target-locale-help" />
        </div>
        <Select.Root type="single" bind:value={locale}>
          <Select.Trigger id="notify-target-locale" class="w-full" aria-describedby="notify-target-locale-help">{localeName(locale)}</Select.Trigger>
          <Select.Content>
            <Select.Item value={AUTO_LOCALE} label={localeName(AUTO_LOCALE)}>{localeName(AUTO_LOCALE)}</Select.Item>
            {#each [...new Set([...LOCALES, ...(locale === AUTO_LOCALE ? [] : [locale])])] as code (code)}
              <Select.Item value={code} label={localeName(code)}>{localeName(code)}</Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      <div class="flex items-center justify-between gap-3">
        <Label for="notify-target-enabled">{t.targetEnabled}</Label>
        <Switch id="notify-target-enabled" bind:checked={enabled} />
      </div>
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (dialogOpen = false)}>{t.cancel}</Button>
        <Button type="submit" disabled={busy || !name.trim()}>{t.save}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={removeOpen}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={Trash2} /> {fmt(t.targetRemoveTitle, { name: removing?.name ?? "" })}</Dialog.Title>
      <Dialog.Description>{t.targetRemoveDescription}</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (removeOpen = false)}>{t.cancel}</Button>
      <Button variant="destructive" disabled={busy} onclick={remove}>{t.remove}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
