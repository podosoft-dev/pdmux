<script lang="ts">
  /**
   * The settings window (contract §6 rule 4): settings only, and nothing opens over it but a confirm.
   *
   * ⚠ HOSTS ARE NOT HERE ANY MORE. The hosts tab carried a table, a host page and four dialogs that
   * opened over the window; hosts are a page of the shell now (`/hosts`, `HostEditor`).
   *
   * ⚠ THE FOOTER SAYS WHETHER THE TAB HAS A DRAFT. A tab whose fields are a draft (general,
   * terminal, host defaults) shows Cancel and Save; Save writes every draft and closes, Cancel and
   * Escape drop them. A tab whose changes apply as they are made (tokens, AI programs, HTTP
   * connections, the desktop's connection and folders) says so and has Close only — a Save
   * button there saved nothing and read as if its edits were waiting for it.
   *
   * On a phone the window fills the screen: the tab list first, then one tab with a back button.
   */
  import { untrack } from "svelte";
  import { invalidateAll } from "$app/navigation";
  import { SvelteSet } from "svelte/reactivity";
  import { Dialog as DialogPrimitive } from "bits-ui";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import SlidersIcon from "@lucide/svelte/icons/sliders-horizontal";
  import BellIcon from "@lucide/svelte/icons/bell";
  import TerminalIcon from "@lucide/svelte/icons/square-terminal";
  import ServerCogIcon from "@lucide/svelte/icons/server-cog";
  import KeyIcon from "@lucide/svelte/icons/key-round";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import PlugIcon from "@lucide/svelte/icons/plug";
  import KeySquareIcon from "@lucide/svelte/icons/key-square";
  import CloudIcon from "@lucide/svelte/icons/cloud";
  import WrenchIcon from "@lucide/svelte/icons/wrench";
  import XIcon from "@lucide/svelte/icons/x";
  import InfoIcon from "@lucide/svelte/icons/info";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import { getI18n } from "#lib/i18n/index.js";
  import InfoHint, { type HintText } from "#lib/dashboard/components/info-hint.svelte";
  import TerminalSettings from "#lib/desktop/terminal-settings.svelte";
  import { FOOTER_BUTTON, SCRIM } from "#lib/popups/popup-classes.js";
  import GeneralSettings from "./general-settings.svelte";
  import NotificationSettings from "./notification-settings.svelte";
  import AdvancedSettings from "./advanced-settings.svelte";
  import FleetPanel from "./panels/fleet.svelte";
  import AccessPanel from "./panels/access.svelte";
  import AiProgramsPanel from "./panels/ai-programs.svelte";
  import HttpConnectionsPanel from "./panels/http-connections.svelte";
  import HostCredentialsPanel from "./panels/host-credentials.svelte";
  import ConnectionPanel from "./panels/connection.svelte";
  import { useSettings, type SettingsTab } from "./settings-state.svelte.js";
  import { fleetPanelData, settingsRead } from "./settings-data.js";
  import type { SettingsShellData, FleetPanelData, ConnectionPanelData } from "./types.js";

  let { data }: { data: SettingsShellData } = $props();
  const settings = useSettings()!;
  const i18n = getI18n();
  const visited = new SvelteSet<SettingsTab>();
  let fleetLocal = $state<FleetPanelData | null>(null);
  let fleetServer = $state<FleetPanelData | null>(null);
  let connection = $state<ConnectionPanelData | null>(null);
  let failed = $state(false);
  let saveFailed = $state(false);
  interface Item { id: SettingsTab; label: string; icon: typeof SlidersIcon; draft: boolean; help?: HintText }
  /**
   * `draft`: the tab's fields wait for Save. The others apply as they are made.
   * `help`: what the tab is for, behind the circled i beside its title in the window's head.
   */
  const items = $derived<Item[]>([
    { id: "general" as const, label: i18n.t.desktop.preferences.general, icon: SlidersIcon, draft: false },
    { id: "notifications" as const, label: i18n.t.personalNotices.tab, icon: BellIcon, draft: false, help: i18n.t.personalNotices.operator },
    { id: "terminal" as const, label: i18n.t.desktop.preferences.terminal, icon: TerminalIcon, draft: true, help: data.desktopStatus.local ? i18n.t.desktop.preferences.scope : i18n.t.settingsDialog.browserScope },
    { id: "fleet" as const, label: i18n.t.dash.fleet.title, icon: ServerCogIcon, draft: true, help: [i18n.t.dash.fleet.subtitle, data.desktopStatus.local ? i18n.t.desktop.settings.separate : i18n.t.dash.fleet.scopeNote] },
    { id: "access" as const, label: i18n.t.dash.mcpTokens.title, icon: KeyIcon, draft: false, help: i18n.t.dash.mcpTokens.blurb },
    { id: "aiPrograms" as const, label: i18n.t.aiPrograms.title, icon: SparklesIcon, draft: false, help: i18n.t.aiPrograms.description },
    { id: "httpConnections" as const, label: i18n.t.httpConnections.title, icon: PlugIcon, draft: false, help: i18n.t.httpConnections.description },
    // Only for who may read them: the server refuses everybody else, and the desktop app has none.
    ...(data.canManage && !data.desktopStatus.local ? [{ id: "hostCredentials" as const, label: i18n.t.hostCredentials.title, icon: KeySquareIcon, draft: false, help: i18n.t.hostCredentials.description }] : []),
    ...(data.desktopStatus.local ? [
      { id: "connection" as const, label: i18n.t.desktop.title, icon: CloudIcon, draft: false, help: i18n.t.desktop.localDescription },
      { id: "advanced" as const, label: i18n.t.desktop.preferences.advanced, icon: WrenchIcon, draft: false },
    ] : []),
  ]);
  const current = $derived(items.find((item) => item.id === settings.active) ?? items[0]);
  $effect(() => {
    if (settings.open && !items.some(item => item.id === settings.active)) settings.select("general");
    if (!data.desktopStatus.local && settings.target !== "local") settings.target = "local";
  });
  $effect(() => {
    const key = `${data.desktopStatus.connected}:${data.desktopStatus.serverUrl}:${data.desktopStatus.scopeId}:${data.desktopStatus.user?.id}`;
    untrack(() => { if (fleetServer && key !== `${fleetServer.desktopStatus.connected}:${fleetServer.desktopStatus.serverUrl}:${fleetServer.desktopStatus.scopeId}:${fleetServer.desktopStatus.user?.id}`) fleetServer = null; });
  });

  $effect(() => {
    if (settings.open) {
      const active = settings.active;
      untrack(() => { visited.add(active); failed = false; saveFailed = false; });
    } else untrack(() => { visited.clear(); fleetLocal = null; fleetServer = null; connection = null; });
  });
  $effect(() => {
    if (!settings.open || settings.active !== "fleet") return;
    const target = settings.target;
    const server = data.desktopStatus.serverUrl;
    const scope = data.desktopStatus.scopeId;
    const connected = data.desktopStatus.connected;
    const abort = new AbortController();
    untrack(() => {
      // Refuse cached server drafts after account/workspace changes.
      if (target === "server" && fleetServer && (fleetServer.desktopStatus.serverUrl !== server || fleetServer.desktopStatus.scopeId !== scope || fleetServer.desktopStatus.connected !== connected)) fleetServer = null;
      if (target === "local" ? fleetLocal : fleetServer) return;
      void fleetPanelData(data, target, abort.signal).then(value => { if (!abort.signal.aborted) { if (target === "server") fleetServer = value; else fleetLocal = value; } }).catch(() => { if (!abort.signal.aborted) failed = true; });
    });
    return () => abort.abort();
  });
  async function refreshConnection(): Promise<void> {
    const status = await settingsRead<ConnectionPanelData["status"]>("/desktop/status");
    const agents = await settingsRead<ConnectionPanelData["agents"]>("/desktop/agents");
    connection = { status, agents };
    if (status.connected !== data.desktopStatus.connected || status.serverUrl !== data.desktopStatus.serverUrl || status.scopeId !== data.desktopStatus.scopeId) {
      fleetServer = null;
      await invalidateAll();
    }
  }
  $effect(() => {
    if (settings.open && settings.active === "connection") untrack(() => { void refreshConnection().catch(() => { failed = true; }); });
  });
  /** Save writes every draft (a field changed on another tab too) and closes. */
  async function save(): Promise<void> {
    saveFailed = false;
    try {
      if (!await settings.save()) return;
      settings.close();
    } catch { saveFailed = true; }
  }
</script>

<Dialog.Root open={settings.open} onOpenChange={open => { if (!open && !settings.busy) settings.close(); }}>
  <Dialog.Portal>
    <Dialog.Overlay class={SCRIM} data-pdmux-popup-scrim="settings" />
    <DialogPrimitive.Content
      class="bg-background text-foreground ring-foreground/10 fixed top-1/2 left-1/2 z-50 flex h-[min(40rem,calc(100dvh-2rem))] w-[min(58rem,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-xl text-ui shadow-lg ring-1 outline-none max-[899px]:inset-0 max-[899px]:h-dvh max-[899px]:w-full max-[899px]:translate-x-0 max-[899px]:translate-y-0 max-[899px]:rounded-none max-[899px]:ring-0"
      data-testid="settings-dialog"
      data-pdmux-popup="settings"
      data-pdmux-settings-view={settings.picked ? "tab" : "list"}
      onEscapeKeydown={event => { if (settings.busy) event.preventDefault(); }}
      onInteractOutside={event => event.preventDefault()}
    >
      <Dialog.Description class="sr-only">{i18n.t.settingsDialog.description}</Dialog.Description>
      <Tabs.Root orientation="vertical" value={settings.active} onValueChange={value => settings.select(value as SettingsTab)} class="flex min-h-0 min-w-0 flex-1 flex-row gap-0 max-[899px]:flex-col" data-testid="settings-tabs">
        <!-- The tab list: a column at desktop widths, the whole screen on a phone until a tab is picked. -->
        <div class={["bg-surface border-line-soft flex w-52 shrink-0 flex-col border-e max-[899px]:w-full max-[899px]:flex-1 max-[899px]:border-e-0", settings.picked ? "max-[899px]:hidden" : ""]} data-testid="settings-nav">
          <div class="border-line-soft hidden h-12 shrink-0 items-center gap-2 border-b ps-4 pe-2 max-[899px]:flex">
            <Dialog.Title class="min-w-0 flex-1 truncate text-base font-semibold">{i18n.t.settingsDialog.title}</Dialog.Title>
            <Button variant="ghost" size="icon" class="size-11" onclick={() => settings.close()} disabled={settings.busy} aria-label={i18n.t.settingsDialog.close} data-testid="settings-close-list"><XIcon class="size-4" /></Button>
          </div>
          <Tabs.List class="m-0 h-auto w-full flex-col items-stretch justify-start gap-0.5 bg-transparent p-2" aria-label={i18n.t.settingsDialog.title}>
            {#each items as item (item.id)}
              <Tabs.Trigger
                value={item.id}
                onclick={() => settings.select(item.id)}
                class="text-ui data-[state=active]:bg-state-selected hover:bg-state-hover h-8 flex-none justify-start gap-2 rounded-md px-2 font-normal data-[state=active]:font-medium data-[state=active]:shadow-none max-[899px]:h-11 max-[899px]:text-sm max-[899px]:data-[state=active]:bg-transparent"
                data-testid={`settings-tab-${item.id}`}
              >
                <item.icon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate text-start">{item.label}</span>
                <ChevronRightIcon class="text-muted-foreground hidden size-4 shrink-0 max-[899px]:block" aria-hidden="true" />
              </Tabs.Trigger>
            {/each}
          </Tabs.List>
        </div>
        <section class={["flex min-h-0 min-w-0 flex-1 flex-col", settings.picked ? "" : "max-[899px]:hidden"]} aria-labelledby="settings-tab-title" data-testid="settings-pane">
          <header class="border-line-soft flex h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2 max-[899px]:ps-1">
            <Button variant="ghost" size="icon" class="hidden size-11 max-[899px]:inline-flex" onclick={() => settings.unpick()} aria-label={i18n.t.settingsDialog.back} data-testid="settings-back"><ChevronLeftIcon class="size-4" /></Button>
            <div class="flex min-w-0 flex-1 items-center gap-1">
              <h2 id="settings-tab-title" class="min-w-0 truncate text-base font-semibold" data-testid="settings-tab-title">{current?.label}</h2>
              <!-- Keyed by the tab: an explanation left open does not turn into the next tab's. An editor drawn in
                   place of the tab's list has its own title and explanation. -->
              {#key current?.id}{#if current?.help && !settings.subpage}<InfoHint label={current.label} text={current.help} />{/if}{/key}
            </div>
            <Button variant="ghost" size="icon" class="pointer-coarse:size-11" onclick={() => settings.close()} disabled={settings.busy} aria-label={i18n.t.settingsDialog.close} data-testid="settings-close"><XIcon class="size-4" /></Button>
          </header>
          <div class="min-h-0 min-w-0 flex-1 overflow-hidden">
            {#each items as item (item.id)}
              <Tabs.Content value={item.id} class="m-0 h-full min-h-0 min-w-0 overflow-y-auto data-[state=inactive]:hidden" data-testid={`settings-content-${item.id}`}>
                {#if visited.has(item.id)}
                  {#if item.id === "general"}<GeneralSettings />
                  {:else if item.id === "notifications"}<NotificationSettings />
                  {:else if item.id === "terminal"}<div class="p-4 sm:p-6"><TerminalSettings local={data.desktopStatus.local} /></div>
                  {:else if item.id === "fleet"}
                    {#each [fleetLocal, fleetServer] as panel, index (index)}{#if panel}<div class="h-full" hidden={(index === 1 ? "server" : "local") !== settings.target}><FleetPanel data={{ ...panel, desktopStatus: data.desktopStatus }} onTarget={target => { settings.target = target; }} /></div>{/if}{/each}
                    {#if settings.target === "local" ? !fleetLocal : !fleetServer}{@render loading()}{/if}
                  {:else if item.id === "access"}<AccessPanel />
                  {:else if item.id === "aiPrograms"}<AiProgramsPanel canManage={data.canManage} />
                  {:else if item.id === "httpConnections"}<HttpConnectionsPanel canManage={data.canManage} />
                  {:else if item.id === "hostCredentials"}<HostCredentialsPanel />
                  {:else if item.id === "connection"}{#if connection}<ConnectionPanel data={connection} refresh={refreshConnection} onConnectionChange={() => { fleetServer = null; }} />{:else}{@render loading()}{/if}
                  {:else if item.id === "advanced"}<AdvancedSettings />{/if}
                {/if}
              </Tabs.Content>
            {/each}
          </div>
          {#if !settings.subpage}
          <footer class="border-line-soft flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-5 py-3 max-[899px]:px-4 max-[899px]:pb-[calc(0.75rem+env(safe-area-inset-bottom))]" data-testid="settings-footer" data-pdmux-popup-footer data-pdmux-settings-footer={current?.draft ? "draft" : "immediate"}>
            {#if saveFailed}<p class="text-status-danger w-full text-ui" role="alert">{i18n.t.settingsDialog.failed}</p>{/if}
            {#if current?.draft}
              <Button variant="outline" class={FOOTER_BUTTON} onclick={() => settings.close()} disabled={settings.busy} data-testid="settings-cancel" data-pdmux-popup-button="cancel">{i18n.t.settingsDialog.cancel}</Button>
              <Button class={FOOTER_BUTTON} onclick={() => void save()} disabled={!settings.dirty || !settings.valid || settings.busy} data-testid="settings-save" data-pdmux-popup-button="primary">{settings.busy ? i18n.t.settingsDialog.saving : i18n.t.settingsDialog.save}</Button>
            {:else}
              <p class="text-muted-foreground me-auto flex min-w-0 items-center gap-1.5 text-xs" data-testid="settings-immediate"><InfoIcon class="size-3.5 shrink-0" aria-hidden="true" />{i18n.t.settingsDialog.immediate}</p>
              <Button variant="outline" class="max-[899px]:h-11" onclick={() => settings.close()} disabled={settings.busy} data-testid="settings-done" data-pdmux-popup-button="cancel">{i18n.t.settingsDialog.done}</Button>
            {/if}
          </footer>
          {/if}
        </section>
      </Tabs.Root>
    </DialogPrimitive.Content>
  </Dialog.Portal>
</Dialog.Root>
{#snippet loading()}<p class="p-6 text-ui" role={failed ? "alert" : "status"}>{failed ? i18n.t.settingsDialog.loadFailed : i18n.t.settingsDialog.loading}</p>{/snippet}
