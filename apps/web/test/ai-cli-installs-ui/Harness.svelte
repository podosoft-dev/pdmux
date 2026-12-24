<script lang="ts">
  /** The settings window with the tab of the AI programs. */
  import SettingsDialog from "../../src/lib/settings/settings-dialog.svelte";
  import { provideSettings } from "../../src/lib/settings/settings-state.svelte";
  import { FLEET_SETTING_FALLBACK } from "../../src/lib/dashboard/fleet-settings";
  import { Toaster } from "../../src/lib/components/ui/sonner/index.js";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";

  const query = new URLSearchParams(location.search);
  provideSettings().show("aiPrograms");
  const data = { fleet: FLEET_SETTING_FALLBACK, fleetOk: true, canManage: !query.has("operator"), desktopStatus: { local: query.has("desktop"), connected: false } };
</script>

<Tooltip.Provider>
  <main class="bg-background text-foreground min-h-dvh min-w-0"><SettingsDialog {data} /></main>
</Tooltip.Provider>
<Toaster />
