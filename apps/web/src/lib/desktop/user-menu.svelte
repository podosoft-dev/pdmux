<script lang="ts">
  import { RAIL_GAP } from "#lib/dashboard/rail.js";
  import { onMount, untrack } from "svelte";
  import { invalidateAll } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import UserAvatar from "#lib/components/user-avatar.svelte";
  import UserMenuItems from "#lib/dashboard/components/user-menu-items.svelte";
  import UserIcon from "@lucide/svelte/icons/user";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import LogInIcon from "@lucide/svelte/icons/log-in";
  import { desktopConnection, type DesktopStatusView } from "#lib/desktop.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { getI18n } from "#lib/i18n/index.js";
  let { desktopStatus, variant = "rail" }: { desktopStatus: DesktopStatusView; user?: unknown; canManage?: boolean; variant?: "rail" | "head" } = $props();
  // The phone home has no rail: its avatar sits in the page head, opens downward, and also
  // carries the settings the rail's gear gives. Same as the web menu's `head`.
  const head = $derived(variant === "head");
  const settings = useSettings();
  const i18n = getI18n();
  const shell = useShellState();
  let status = $state(untrack(() => desktopStatus));
  const user = $derived(status.connected ? status.user : null);
  const admin = $derived(user?.role?.split(",").map(role => role.trim()).includes("admin") ?? false);
  let loginOpen = $state(false);
  let busy = $state(false);
  let failed = $state(false);
  let code = $state("");
  let refreshing = false;
  async function refresh(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      const response = await fetch("/api/desktop/status");
      if (!response.ok) return;
      const next = await response.json() as DesktopStatusView;
      const changed = next.connected !== status.connected || next.user?.id !== status.user?.id || next.scopeId !== status.scopeId || next.serverUrl !== status.serverUrl;
      status = next;
      if (status.connected && status.user) { loginOpen = false; code = ""; }
      if (changed) { await invalidateAll(); await shell.feed.refresh(); }
    } catch { /* A local restart does not replace the last known account with an anonymous one. */ }
    finally { refreshing = false; }
  }
  onMount(() => {
    void refresh();
    const interval = setInterval(() => { void refresh(); }, 3_000);
    const unsubscribe = desktopConnection()?.onChanged?.(() => { void refresh(); });
    return () => { clearInterval(interval); unsubscribe?.(); };
  });
  async function run(action: () => Promise<unknown>): Promise<void> {
    busy = true; failed = false;
    try { await action(); await refresh(); }
    catch { failed = true; toast.error(i18n.t.desktop.failed); }
    finally { busy = false; }
  }
  async function signIn(): Promise<void> {
    loginOpen = true;
    await run(async () => { const bridge = desktopConnection(); if (!bridge) throw new Error("Desktop login unavailable"); await bridge.connect(); });
  }
  async function closeLogin(): Promise<void> {
    if (busy) return;
    loginOpen = false; code = "";
    if (!status.connected) await run(async () => { await desktopConnection()?.disconnect(); });
  }
  function openAccount(page: "account" | "admin"): void {
    void run(async () => { await desktopConnection()?.open(page); });
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class={["rounded-full", head && "size-11"]} title={user?.name ?? i18n.t.desktop.profile.signedOut} aria-label={i18n.t.dash.userMenu} data-testid="shell-user">{#if user}<UserAvatar {user} class="size-6" />{:else}<span class="bg-muted flex size-6 items-center justify-center rounded-full"><UserIcon class="size-4" /></span>{/if}</Button>{/snippet}</DropdownMenu.Trigger>
  <DropdownMenu.Content align="end" side={head ? "bottom" : "right"} sideOffset={head ? 4 : RAIL_GAP} class="w-64" data-testid="shell-user-menu">
    <!-- The web menu's list (`user-menu-items.svelte`) with the desktop's own actions: the account
         opens in the browser, signing out disconnects from the server, and a sign-in when nobody is. -->
    <UserMenuItems
      user={user ?? null}
      {admin}
      {busy}
      onAccount={() => openAccount("account")}
      onAdmin={() => openAccount("admin")}
      onSignOut={() => void run(async () => { await desktopConnection()?.disconnect(); })}
    >
      {#snippet signedOut()}
        <DropdownMenu.Label class="text-muted-foreground font-normal">{i18n.t.desktop.profile.signedOut}</DropdownMenu.Label>
        <DropdownMenu.Item disabled={busy} onSelect={signIn} data-testid="shell-user-signin"><LogInIcon class="mr-2 size-4" />{i18n.t.desktop.profile.signIn}</DropdownMenu.Item>
      {/snippet}
      {#snippet extra()}
        {#if head && settings}
          <DropdownMenu.Item onSelect={() => settings.show()} data-testid="shell-user-settings"><SettingsIcon class="mr-2 size-4" /> {i18n.t.shellNav.settings}</DropdownMenu.Item>
        {/if}
      {/snippet}
    </UserMenuItems>
  </DropdownMenu.Content>
</DropdownMenu.Root>
<Dialog.Root open={loginOpen} onOpenChange={open => { if (!open) void closeLogin(); }}>
  <Dialog.Content showCloseButton={false} class="sm:max-w-lg" onInteractOutside={event => event.preventDefault()} onEscapeKeydown={event => { if (busy) event.preventDefault(); }} data-testid="desktop-login-dialog">
    <Dialog.Header><Dialog.Title>{i18n.t.desktop.profile.browserTitle}</Dialog.Title><Dialog.Description>{i18n.t.desktop.profile.browserHelp}</Dialog.Description></Dialog.Header>
    {#if failed}<p class="text-status-danger text-sm" role="alert">{i18n.t.desktop.failed}</p>{/if}
    <div class="grid gap-2"><Label for="profile-auth-code">{i18n.t.desktop.code}</Label><Input id="profile-auth-code" bind:value={code} autocomplete="off" disabled={busy} /></div>
    <Dialog.Footer><Button variant="outline" disabled={busy} onclick={closeLogin}>{i18n.t.settingsDialog.cancel}</Button>{#if failed}<Button disabled={busy} onclick={signIn}>{i18n.t.desktop.profile.openBrowser}</Button>{:else}<Button disabled={busy || code.length < 32} onclick={() => run(async () => { await desktopConnection()?.authenticate(code); })}>{i18n.t.desktop.complete}</Button>{/if}</Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
