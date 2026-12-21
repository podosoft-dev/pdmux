<script lang="ts">
  /**
   * Personal notices on this device (docs/NOTIFICATIONS.md): one switch for the device, a row per
   * kind, the terminal bell, a test button, and in a browser the permission state.
   *
   * Applied as they are changed, like the General tab (contract §6 rule 4): the window's footer
   * says so and has Close only. Kept per device in local storage, under the signed-in account.
   */
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import BellIcon from "@lucide/svelte/icons/bell";
  import SendIcon from "@lucide/svelte/icons/send";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { NOTICE_SETTING_KINDS, type NoticeSettingKind } from "#lib/notifications/notice-settings.js";
  import { noticeSettingsFor } from "#lib/notifications/notice-settings.svelte.js";
  import {
    browserPermission,
    desktopNotices,
    presentNotice,
    requestBrowserPermission,
    type BrowserPermission,
  } from "#lib/notifications/notice-sink.js";

  const i18n = getI18n();
  const copy = $derived(i18n.t.personalNotices);
  const desktop = desktopNotices();
  const userId = (page.data as { user?: { id?: string } }).user?.id ?? "anonymous";
  const store = noticeSettingsFor(userId, desktop !== undefined);
  const settings = $derived(store.value);
  let permission = $state<BrowserPermission>("unsupported");
  let desktopSupported = $state(true);
  let testing = $state(false);
  /** The person tried to turn notifications on in this window (the click that asks the browser). */
  let tried = $state(false);

  onMount(() => {
    permission = browserPermission();
    void desktop?.status().then((status) => {
      if (typeof status === "object" && status !== null && "supported" in status) desktopSupported = status.supported === true;
    }).catch(() => undefined);
  });

  /** Turning notifications on in a browser is the click that may ask for permission. */
  async function setEnabled(on: boolean): Promise<void> {
    if (on && !desktop && permission !== "granted") {
      tried = true;
      permission = await requestBrowserPermission();
      if (permission !== "granted") return;
    }
    store.set({ ...settings, enabled: on });
  }

  function setKind(kind: NoticeSettingKind, on: boolean): void {
    store.set({ ...settings, kinds: { ...settings.kinds, [kind]: on } });
  }

  async function test(): Promise<void> {
    testing = true;
    try {
      const shown = await presentNotice(
        { id: `test-${crypto.randomUUID()}`, title: copy.testTitle, body: copy.testBody, path: "/" },
        () => undefined,
      );
      if (shown) toast.success(copy.testSent);
      else toast.error(copy.testFailed);
    } finally {
      testing = false;
    }
  }

  const blocked = $derived(desktop ? !desktopSupported : permission === "denied" || permission === "unsupported");
  // A blocked browser is a problem only for someone who wants notifications: the switch is on, or
  // they just tried to turn it on. Otherwise it is a quiet fact, and "not asked yet" says nothing.
  const urgent = $derived(permission === "denied" && (settings.enabled || tried));
  const showPermission = $derived(permission !== "default" || tried);
  const permissionKind = $derived(permission === "granted" ? "success" : urgent ? "danger" : "idle");
</script>

<div class="grid gap-4 p-4 sm:p-6" data-testid="notification-settings" data-pdmux-notice-platform={desktop ? "desktop" : "browser"}>
  <Card.Root><Card.Content class="grid gap-4">
    <div class="flex items-center gap-3">
      <Label for="notice-device" class="min-w-0 flex-1 text-sm font-medium"><LabelIcon icon={BellIcon} size="section" />{copy.device}</Label>
      <Switch
        class="tap-area"
        id="notice-device"
        checked={settings.enabled}
        disabled={blocked}
        onCheckedChange={(on) => void setEnabled(on)}
        data-testid="notice-device"
      />
    </div>
    {#if !desktop && showPermission}
      <div class="border-border grid gap-1.5 border-t pt-4" data-testid="notice-permission" data-permission={permission} data-urgent={urgent}>
        <div class="flex items-center gap-2">
          <span class="text-ui font-medium">{copy.permission.title}</span>
          <StatusChip kind={permissionKind}>{copy.permission.state[permission]}</StatusChip>
        </div>
        <p class={["text-xs", urgent ? "text-status-danger" : "text-muted-foreground"]} role={urgent ? "alert" : undefined}>{copy.permission[permission]}</p>
      </div>
    {:else if !desktopSupported}
      <p class="text-status-danger text-xs" role="alert" data-testid="notice-unsupported">{copy.unsupportedDesktop}</p>
    {/if}
  </Card.Content></Card.Root>

  <Card.Root><Card.Content class="grid gap-0">
    <h3 class="text-ui pb-2 font-medium">{copy.kindsTitle}</h3>
    <ul class="divide-border divide-y" data-testid="notice-kinds">
      {#each NOTICE_SETTING_KINDS as kind (kind)}
        <!-- The label says the whole condition: a line or a circled i in every row would be the list. -->
        <li class="flex items-center gap-3 py-3 pointer-coarse:min-h-12" data-notice-kind={kind}>
          <Label for={`notice-kind-${kind}`} class="text-ui min-w-0 flex-1">{copy.kinds[kind].label}</Label>
          <Switch
            class="tap-area"
            id={`notice-kind-${kind}`}
            checked={settings.kinds[kind]}
            disabled={!settings.enabled}
            onCheckedChange={(on) => setKind(kind, on)}
            data-testid={`notice-kind-${kind}`}
          />
        </li>
        {#if kind === "program"}
          <li class="flex items-center gap-3 py-3 ps-4 pointer-coarse:min-h-12" data-notice-kind="bell">
            <div class="flex min-w-0 flex-1 items-center gap-1">
              <Label for="notice-bell" class="text-ui min-w-0">{copy.bell}</Label>
              <span class="-my-3 inline-flex"><InfoHint label={copy.bell} text={copy.bellHelp} descriptionId="notice-bell-help" /></span>
            </div>
            <Switch
              class="tap-area"
              id="notice-bell"
              aria-describedby="notice-bell-help"
              checked={settings.bell}
              disabled={!settings.enabled || !settings.kinds.program}
              onCheckedChange={(on) => store.set({ ...settings, bell: on })}
              data-testid="notice-bell"
            />
          </li>
        {/if}
      {/each}
    </ul>
  </Card.Content></Card.Root>

  <div class="flex flex-wrap items-center gap-3">
    <Button variant="outline" class="pointer-coarse:h-11" disabled={!settings.enabled || testing} onclick={() => void test()} data-testid="notice-test">
      <LabelIcon icon={SendIcon} />{copy.test}
    </Button>
  </div>
</div>
