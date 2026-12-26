<script lang="ts">
  /** The settings window, an edit panel and a pane's output, the real ones, to lie over the chat (`window.popups`). */
  import { TerminalHistory } from "@pdmux/ui";
  import { FLEET_SETTING_FALLBACK } from "../../src/lib/dashboard/fleet-settings";
  import EditPanel from "../../src/lib/popups/edit-panel.svelte";
  import SettingsDialog from "../../src/lib/settings/settings-dialog.svelte";
  import { provideSettings } from "../../src/lib/settings/settings-state.svelte";

  const settings = provideSettings();
  const data = { fleet: FLEET_SETTING_FALLBACK, fleetOk: true, canManage: true, desktopStatus: { local: false, connected: false } };
  let panel = $state(false);
  let output = $state(false);
  Object.assign(window, { popups: { settings: () => settings.show("fleet"), panel: () => (panel = true), output: () => (output = true) } });
</script>

<SettingsDialog data={data as never} />
<EditPanel bind:open={panel} title="An edit panel"><p>One thing to change.</p></EditPanel>
<!-- Deep in the page, as a pane draws it: nothing is added to the body itself. -->
<div>{#if output}<TerminalHistory lines={["one line of output"]} onClose={() => (output = false)} />{/if}</div>
