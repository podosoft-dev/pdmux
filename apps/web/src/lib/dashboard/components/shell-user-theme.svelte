<script lang="ts">
  /**
   * The app theme inside the account menu: light, dark or the system's. The web menu and the
   * desktop shell's menu draw the same group, so the two menus have one structure.
   *
   * It writes the store the managed theme switch writes: `setMode` keeps the choice in this
   * browser and `appearance-sync.svelte` carries it to the user's other devices.
   */
  import { setMode, userPrefersMode } from "mode-watcher";
  import type { LucideIcon } from "@lucide/svelte";
  import MonitorIcon from "@lucide/svelte/icons/monitor";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import SunIcon from "@lucide/svelte/icons/sun";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { getI18n } from "#lib/i18n/index.js";

  /** Classes for each choice, so a finger gets the menu's 44px row. */
  let { itemClass = "" }: { itemClass?: string } = $props();
  const i18n = getI18n();

  type Theme = "light" | "dark" | "system";
  const THEMES = [
    { value: "light", icon: SunIcon },
    { value: "dark", icon: MoonIcon },
    { value: "system", icon: MonitorIcon },
  ] as const satisfies readonly { value: Theme; icon: LucideIcon }[];
  function chooseTheme(value: string): void {
    if (value === "light" || value === "dark" || value === "system") setMode(value);
  }
</script>

<DropdownMenu.Group data-testid="shell-user-theme">
  <DropdownMenu.Label class="text-muted-foreground py-1 text-xs font-normal">{i18n.t.desktop.preferences.appTheme}</DropdownMenu.Label>
  <DropdownMenu.RadioGroup value={userPrefersMode.current ?? "system"} onValueChange={chooseTheme}>
    {#each THEMES as theme (theme.value)}
      <DropdownMenu.RadioItem value={theme.value} class={itemClass} data-testid={`shell-user-theme-${theme.value}`}>
        <!-- `mr-2`, as the other items: every label in the menu starts at one x. -->
        <PopupIcon icon={theme.icon} class="mr-2" /> {i18n.t.theme[theme.value]}
      </DropdownMenu.RadioItem>
    {/each}
  </DropdownMenu.RadioGroup>
</DropdownMenu.Group>
