<script lang="ts">
  import { goto } from "$app/navigation";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import { useShellState } from "../shell-state.svelte.js";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { getI18n } from "#lib/i18n/index.js";
  /**
   * `workflows` is false in the desktop shell: its local API does not load the workflow
   * module (docs/WORKFLOWS.md §1), so the entry would lead to a screen with nothing on it.
   */
  let { workflows = true }: { workflows?: boolean } = $props();
  const settings = useSettings();
  const shell = useShellState();
  const i18n = getI18n();
</script>
<DropdownMenu.Item onSelect={() => settings?.show()} data-testid="shell-user-settings"><SettingsIcon class="mr-2 size-4" />{i18n.t.settingsDialog.title}</DropdownMenu.Item>

<DropdownMenu.Item onSelect={() => shell.sessionsOpen = true} data-testid="shell-user-sessions"><TerminalIcon class="mr-2 size-4" />{i18n.t.sessionManager.title}</DropdownMenu.Item>

{#if workflows}
  <DropdownMenu.Item onSelect={() => goto("/workflows")} data-testid="shell-user-workflows"><WorkflowIcon class="mr-2 size-4" />{i18n.t.workflows.nav}</DropdownMenu.Item>
{/if}
