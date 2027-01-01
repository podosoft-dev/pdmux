<script lang="ts">
  import { RAIL_GAP } from "#lib/dashboard/rail.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import UserAvatar from "#lib/components/user-avatar.svelte";
  import UserMenuItems from "#lib/dashboard/components/user-menu-items.svelte";
  import UserIcon from "@lucide/svelte/icons/user";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import LogInIcon from "@lucide/svelte/icons/log-in";
  import { desktopConnection, signedInToServer, type DesktopStatusView } from "#lib/desktop.js";
  import { useDesktopSession } from "#lib/desktop/session.svelte.js";
  import { getI18n } from "#lib/i18n/index.js";
  let { variant = "rail" }: { desktopStatus?: DesktopStatusView; user?: unknown; canManage?: boolean; variant?: "rail" | "head" } = $props();
  // The phone home has no rail: its avatar sits in the page head, opens downward, and also
  // carries the settings the rail's gear gives. Same as the web menu's `head`.
  const head = $derived(variant === "head");
  const settings = useSettings();
  const i18n = getI18n();
  const session = useDesktopSession()!;
  const signedIn = $derived(signedInToServer(session.status));
  const user = $derived(signedIn ? session.status.user : null);
  const admin = $derived(user?.role?.split(",").map(role => role.trim()).includes("admin") ?? false);
  function openAccount(page: "account" | "admin"): void {
    void session.run(async () => { await desktopConnection()?.open(page); });
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class={["rounded-full", head && "size-11"]} title={user?.name ?? (signedIn ? i18n.t.desktop.profile.signedIn : i18n.t.desktop.profile.signedOut)} aria-label={i18n.t.dash.userMenu} data-testid="shell-user">{#if user}<UserAvatar {user} class="size-6" />{:else}<span class="bg-muted flex size-6 items-center justify-center rounded-full"><UserIcon class="size-4" /></span>{/if}</Button>{/snippet}</DropdownMenu.Trigger>
  <DropdownMenu.Content align="end" side={head ? "bottom" : "right"} sideOffset={head ? 4 : RAIL_GAP} class="w-64" data-testid="shell-user-menu">
    <!-- The web menu's list (`user-menu-items.svelte`) with the desktop's own actions: the account
         opens in the browser, signing out disconnects from the server, and a sign-in when nobody is. -->
    <UserMenuItems
      user={user ?? null}
      unnamed={signedIn ? i18n.t.desktop.profile.signedIn : undefined}
      {admin}
      busy={session.busy}
      onAccount={() => openAccount("account")}
      onAdmin={() => openAccount("admin")}
      onSignOut={() => void session.run(async () => { await desktopConnection()?.disconnect(); })}
    >
      {#snippet signedOut()}
        <DropdownMenu.Label class="text-muted-foreground font-normal">{i18n.t.desktop.profile.signedOut}</DropdownMenu.Label>
        <DropdownMenu.Item disabled={session.busy} onSelect={() => void session.signIn()} data-testid="shell-user-signin"><LogInIcon class="mr-2 size-4" />{i18n.t.desktop.profile.signIn}</DropdownMenu.Item>
      {/snippet}
      {#snippet extra()}
        {#if head && settings}
          <DropdownMenu.Item onSelect={() => settings.show()} data-testid="shell-user-settings"><SettingsIcon class="mr-2 size-4" /> {i18n.t.shellNav.settings}</DropdownMenu.Item>
        {/if}
      {/snippet}
    </UserMenuItems>
  </DropdownMenu.Content>
</DropdownMenu.Root>
