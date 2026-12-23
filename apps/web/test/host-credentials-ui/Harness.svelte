<script lang="ts">
  /** The settings window with the credentials tab, and the pages where a host's tags are set or a host is deleted. */
  import SettingsDialog from "../../src/lib/settings/settings-dialog.svelte";
  import { provideSettings } from "../../src/lib/settings/settings-state.svelte";
  import { FLEET_SETTING_FALLBACK } from "../../src/lib/dashboard/fleet-settings";
  import { provideHostEditor } from "../../src/lib/hosts/host-editor.svelte";
  import HostEditPanel from "../../src/lib/hosts/host-edit-panel.svelte";
  import HostsPage from "../../src/lib/hosts/hosts-page.svelte";
  import { provideHostRows, type ShellHostRow } from "../../src/lib/dashboard/host-rows.svelte";
  import { provideVmPower, VmPowerController } from "../../src/lib/vm/power-controller.svelte";
  import { getI18n } from "../../src/lib/i18n/index.js";
  import { Toaster } from "../../src/lib/components/ui/sonner/index.js";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";
  import { FLEET } from "./fleet";
  import { hosts } from "./shell";

  const query = new URLSearchParams(location.search);
  const part = query.get("part") ?? "settings";
  const settings = provideSettings();
  if (part === "settings") settings.show("hostCredentials");
  const editor = provideHostEditor();
  const i18n = getI18n();
  provideVmPower(new VmPowerController({ refresh: async () => undefined, messages: () => i18n.t, canManage: () => true }));
  provideHostRows(() => hosts.map((view) => ({ view, host: { id: view.id, name: view.label }, agents: [], resources: { cpuPct: 22, memPct: 41, diskPct: 63, load1: 1.2, cores: 8, uptimeSec: 86400 }, history: null, services: [], prefs: {}, collapsed: false, panes: [], activity: null }) as unknown as ShellHostRow));
  if (part === "edit") editor.edit(FLEET.find(({ label }) => label === (query.get("host") ?? "plain-31"))!.id);
  if (part === "add") editor.add();
  const data = { fleet: FLEET_SETTING_FALLBACK, fleetOk: true, canManage: !query.has("operator"), desktopStatus: { local: query.has("desktop"), connected: false } };
</script>

<Tooltip.Provider>
  <main class="bg-background text-foreground min-h-dvh min-w-0">
    {#if part === "settings"}<SettingsDialog {data} />{:else if part === "hosts"}<HostsPage data={data as never} />{:else}<HostEditPanel {editor} />{/if}
  </main>
</Tooltip.Provider>
<Toaster />
