<script lang="ts">
  /**
   * What a person allows one of their API keys to do beyond its access level, for a limited time: which of their keys
   * have such a permission and until when, taking one back, and giving some.
   *
   * It applies at once, unlike the fields of this window. A server without the feature (the desktop app's own) draws nothing.
   */
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import SelectName from "#lib/components/select-name.svelte";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { errorCode, keyPermissionsApi } from "#lib/dashboard/api.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import type { KeyPermissionList, KeyPermissionName, KeyTier } from "#lib/dashboard/types.js";
  import { causeMessage } from "#lib/dashboard/wording.js";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";

  const i18n = getI18n();
  const copy = $derived(i18n.t.keyPermissions);
  /** What a permission leaves behind after it is taken back, for those that leave something. */
  const stays = $derived(copy.confirm.stays as Partial<Record<KeyPermissionName, string>>);
  const TIERS: readonly KeyTier[] = ["read", "write", "admin"];
  const USUAL_DAYS = 7;

  let list = $state<KeyPermissionList | null>(null);
  let phase = $state<"loading" | "ready" | "failed" | "none">("loading");
  let keyId = $state("");
  let chosen = $state<KeyPermissionName[]>([]);
  let days = $state(String(USUAL_DAYS));
  let busy = $state(false);
  let taking = $state<{ id: string; name: KeyPermissionName; key: string } | null>(null);

  const holders = $derived(list?.keys.filter(({ permissions }) => permissions.length > 0) ?? []);
  const usable = $derived(list?.keys.filter((key) => key.usable) ?? []);
  const key = $derived(usable.find(({ id }) => id === keyId) ?? null);
  const enough = (tier: KeyTier): boolean => key !== null && key.tier !== null && TIERS.indexOf(key.tier) >= TIERS.indexOf(tier);
  /** Of what is ticked, what this key can have: the ticks stay when another key is chosen. */
  const giving = $derived(list?.permissions.filter(({ name, tier }) => chosen.includes(name) && enough(tier)).map(({ name }) => name) ?? []);

  async function load(): Promise<void> {
    try {
      const answer = await keyPermissionsApi.list();
      list = answer;
      phase = "ready";
      if (!answer.keys.some((one) => one.usable && one.id === keyId)) keyId = answer.keys.find((one) => one.usable)?.id ?? "";
    } catch (cause) {
      phase = errorCode(cause) === "KEY_PERMISSIONS_UNAVAILABLE" ? "none" : "failed";
    }
  }
  onMount(() => void load());

  const failure = (cause: unknown): string => (copy.errors as Record<string, string>)[errorCode(cause) ?? ""] ?? causeMessage(cause, i18n.t);

  /** The list is read again after a refusal as well: it is most often refused because something changed meanwhile. */
  async function change(work: () => Promise<unknown>, done: string): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      await work();
      toast.success(done);
      return true;
    } catch (cause) {
      toast.error(failure(cause));
      return false;
    } finally {
      await load();
      busy = false;
    }
  }

  async function give(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!key || giving.length === 0) return;
    const asked = { keyId: key.id, permissions: giving, days: Number(days) };
    if (await change(() => keyPermissionsApi.give(asked), fmt(copy.given, { name: key.name }))) chosen = [];
  }

  async function takeBack(): Promise<void> {
    if (!taking) return;
    const { id, key: name } = taking;
    await change(() => keyPermissionsApi.takeBack(id), fmt(copy.taken, { name }));
    taking = null;
  }

  function tick(name: KeyPermissionName, on: boolean): void {
    chosen = on ? [...chosen, name] : chosen.filter((one) => one !== name);
  }
</script>

{#if phase !== "none"}
  <Card.Root class="shrink-0" data-testid="key-permissions">
    <Card.Header>
      <Card.Title class="flex items-center gap-1">{copy.title}<InfoHint label={copy.title} text={[copy.about, copy.ends]} /></Card.Title>
    </Card.Header>
    <Card.Content class="grid gap-5">
      {#if phase === "loading"}
        <p class="text-muted-foreground text-sm">{copy.loading}</p>
      {:else if phase === "failed" || !list}
        <div class="flex flex-wrap items-center gap-3">
          <p class="text-status-danger text-sm" role="alert">{copy.unread}</p>
          <Button class="tap-target" variant="outline" size="sm" onclick={() => void load()}>{copy.again}</Button>
        </div>
      {:else if !list.enabled}
        <p class="text-muted-foreground text-sm" data-testid="key-permissions-off">{copy.keysOff}</p>
      {:else}
        {#if holders.length > 0}
          <ul class="grid gap-4" data-testid="key-permissions-now">
            {#each holders as holder (holder.id)}
              <li class="grid gap-1">
                <div class="flex min-w-0 items-baseline gap-2">
                  <span class="min-w-0 text-sm font-medium wrap-anywhere">{holder.name}</span>
                  {#if !holder.usable}<StatusChip>{copy.keyEnded}</StatusChip>{/if}
                </div>
                <ul class="divide-border divide-y">
                  {#each holder.permissions as held (held.id)}
                    {@const ended = Date.parse(held.expiresAt) <= Date.now()}
                    <li class="flex items-center gap-3 py-1" data-testid="key-permission-held">
                      <div class="min-w-0 flex-1 text-sm">
                        <span class={ended ? "text-muted-foreground" : ""}>{copy.name[held.name]}</span>
                        <span class="text-muted-foreground block text-xs">{fmt(ended ? copy.endedAt : copy.until, { time: formatDateTime(held.expiresAt, { short: true }) })}</span>
                      </div>
                      {#if ended}<StatusChip>{copy.ended}</StatusChip>{/if}
                      <Button class="tap-target shrink-0" variant="ghost" size="sm" disabled={busy} aria-label={fmt(copy.takeBackOne, { permission: copy.name[held.name], name: holder.name })}
                        onclick={() => (taking = { id: held.id, name: held.name, key: holder.name })}>{copy.takeBack}</Button>
                    </li>
                  {/each}
                </ul>
              </li>
            {/each}
          </ul>
        {/if}

        {#if !list.mayGive}
          <p class="text-muted-foreground text-sm" data-testid="key-permissions-not-admin">{copy.notAdmin}</p>
        {:else if usable.length === 0}
          <p class="text-muted-foreground text-sm" data-testid="key-permissions-no-key">{copy.noKey}</p>
        {:else}
          <form class="grid gap-4" onsubmit={give} data-testid="key-permissions-form">
            <div class="flex min-w-0 flex-col gap-1.5">
              <Label for="key-permissions-key">{copy.key}</Label>
              <Select.Root type="single" bind:value={keyId}>
                <Select.Trigger id="key-permissions-key" class="tap-target w-full" title={key?.name} data-testid="key-permissions-key">
                  <SelectName text={key ? fmt(copy.keyOption, { name: key.name, tier: key.tier ? i18n.t.apiKeys.tiers[key.tier] : "" }) : ""} />
                </Select.Trigger>
                <Select.Content>
                  {#each usable as one (one.id)}
                    <Select.Item value={one.id} label={one.name}>
                      <SelectName wrap text={fmt(copy.keyOption, { name: one.name, tier: one.tier ? i18n.t.apiKeys.tiers[one.tier] : "" })} />
                    </Select.Item>
                  {/each}
                </Select.Content>
              </Select.Root>
            </div>

            <fieldset class="grid gap-1">
              <legend class="mb-1 text-sm font-medium">{copy.which}</legend>
              {#each list.permissions as { name, tier } (name)}
                {@const allowed = enough(tier)}
                <Label class={["items-start gap-3 py-2 font-normal", allowed ? "" : "cursor-not-allowed"]} data-testid={`key-permission-${name}`}>
                  <Checkbox class="mt-0.5" disabled={!allowed || busy} checked={allowed && chosen.includes(name)} onCheckedChange={(on) => tick(name, on === true)} />
                  <span class="grid min-w-0 gap-0.5 leading-snug">
                    <span class={["text-sm font-medium", allowed ? "" : "text-muted-foreground"]}>{copy.name[name]}</span>
                    <span class="text-muted-foreground text-xs leading-normal">{copy.risk[name]}</span>
                    {#if !allowed}<span class="text-xs leading-normal" data-testid="key-permission-needs">{fmt(copy.needs, { tier: i18n.t.apiKeys.tiers[tier] })}</span>{/if}
                  </span>
                </Label>
              {/each}
            </fieldset>

            <div class="flex flex-wrap items-end gap-3">
              <div class="flex flex-col gap-1.5">
                <Label for="key-permissions-days">{copy.period}</Label>
                <Select.Root type="single" bind:value={days}>
                  <Select.Trigger id="key-permissions-days" class="tap-target w-36" data-testid="key-permissions-days">{fmt(copy.days, { days: Number(days) })}</Select.Trigger>
                  <Select.Content>
                    {#each list.days as one (one)}<Select.Item value={String(one)}>{fmt(copy.days, { days: one })}</Select.Item>{/each}
                  </Select.Content>
                </Select.Root>
              </div>
              <Button class="tap-target" type="submit" variant="outline" disabled={busy || giving.length === 0} data-testid="key-permissions-give">{copy.give}</Button>
            </div>
          </form>
        {/if}
      {/if}
    </Card.Content>
  </Card.Root>
{/if}

<ConfirmFrame
  bind:open={() => taking !== null, (next) => { if (!next && !busy) taking = null; }}
  title={fmt(copy.confirm.title, { permission: taking ? copy.name[taking.name] : "" })}
  description={fmt(copy.confirm.what, { name: taking?.key ?? "" })}
  testId="key-permission-take-back"
  {busy}
>
  {#if taking?.name === "hosts:credentials"}<p class="text-status-danger text-sm">{copy.confirm.leaked}</p>{/if}
  {#if taking && stays[taking.name]}<p class="text-status-danger text-sm" data-testid="key-permission-stays">{stays[taking.name]}</p>{/if}
  <ConfirmActions label={copy.takeBack} {busy} testId="key-permission-take-back-confirm" onCancel={() => (taking = null)} onConfirm={() => void takeBack()} />
</ConfirmFrame>
