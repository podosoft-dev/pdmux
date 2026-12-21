<script lang="ts">
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { setMode } from "mode-watcher";
  import SunIcon from "@lucide/svelte/icons/sun";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import MonitorIcon from "@lucide/svelte/icons/monitor";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  const i18n = getI18n();
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label={i18n.t.theme.toggle} data-testid="theme-toggle">
        <SunIcon class="size-4 dark:hidden" />
        <MoonIcon class="hidden size-4 dark:block" />
      </Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="end">
    <DropdownMenu.Item onSelect={() => setMode("light")}><PopupIcon icon={SunIcon} /> {i18n.t.theme.light}</DropdownMenu.Item>
    <DropdownMenu.Item onSelect={() => setMode("dark")}><PopupIcon icon={MoonIcon} /> {i18n.t.theme.dark}</DropdownMenu.Item>
    <DropdownMenu.Item onSelect={() => setMode("system")}><PopupIcon icon={MonitorIcon} /> {i18n.t.theme.system}</DropdownMenu.Item>
  </DropdownMenu.Content>
</DropdownMenu.Root>
