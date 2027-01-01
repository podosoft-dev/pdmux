<script lang="ts">
  /**
   * The account menu's items, ONE list for the web and the desktop app (2026-12 redesign). Who is
   * signed in, the theme, the account, the console, signing out and which pdmux this is — in this
   * order. Each shell supplies what its items DO: the web navigates and signs out of this server;
   * the desktop app opens the account in the browser and disconnects from its server. The desktop
   * adds a sign-in item when nobody is connected (`signedOut`).
   *
   * ⚠ NO NAVIGATION IN HERE. The rail is always on screen and holds the places and the gear.
   */
  import type { Snippet } from "svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import LogOutIcon from "@lucide/svelte/icons/log-out";
  import ShieldIcon from "@lucide/svelte/icons/shield";
  import UserIcon from "@lucide/svelte/icons/user";
  import UsersIcon from "@lucide/svelte/icons/users";
  import { getI18n } from "#lib/i18n/index.js";
  import { APP_VERSION } from "#lib/version.js";
  import ProfileIdentity from "./profile-identity.svelte";
  import ShellUserTheme from "./shell-user-theme.svelte";
  import type { SessionUser } from "../../../app.d.ts";

  let {
    user,
    unnamed,
    admin,
    identity = true,
    busy = false,
    itemClass = "",
    signedOut,
    extra,
    onAccount,
    onAdmin,
    onTeams,
    onSignOut,
  }: {
    /** `null` in the desktop app before it is connected to a server. */
    user: Pick<SessionUser, "name" | "email" | "image"> | null;
    /** Said instead of the name when somebody is signed in and it is not known who (the server is away). */
    unnamed?: string;
    admin: boolean;
    /** The identity label; the phone's account row already shows it. */
    identity?: boolean;
    busy?: boolean;
    itemClass?: string;
    /** What the menu offers when nobody is signed in (the desktop app's sign-in). */
    signedOut?: Snippet;
    /** Items of the shell's own, first among the person's (the phone home's settings). */
    extra?: Snippet;
    onAccount: () => void;
    onAdmin: () => void;
    /** The person's teams, when the server has teams. Left out, the menu has no Teams item. */
    onTeams?: () => void;
    onSignOut: () => void;
  } = $props();

  const i18n = getI18n();
</script>

{#if user}
  {#if identity}
    <!-- A `Label`, not an `Item`: it answers a question, nothing here is clickable. -->
    <DropdownMenu.Label class="flex items-center gap-2 py-1.5 font-normal" data-testid="shell-user-identity">
      <ProfileIdentity {user} />
    </DropdownMenu.Label>
    <DropdownMenu.Separator />
  {/if}
{:else if unnamed}
  <DropdownMenu.Label class="text-muted-foreground font-normal" data-testid="shell-user-identity">{unnamed}</DropdownMenu.Label>
  <DropdownMenu.Separator />
{:else if signedOut}
  {@render signedOut()}
  <DropdownMenu.Separator />
{/if}
<ShellUserTheme {itemClass} />
<DropdownMenu.Separator />
{#if user || unnamed}
  {@render extra?.()}
  <DropdownMenu.Item class={itemClass} disabled={busy} onSelect={onAccount} data-testid="shell-user-account">
    <UserIcon class="mr-2 size-4" /> {i18n.t.nav.account}
  </DropdownMenu.Item>
  {#if onTeams}
    <DropdownMenu.Item class={itemClass} disabled={busy} onSelect={onTeams} data-testid="shell-user-teams">
      <UsersIcon class="mr-2 size-4" /> {i18n.t.nav.teams}
    </DropdownMenu.Item>
  {/if}
  {#if admin}
    <DropdownMenu.Item class={itemClass} disabled={busy} onSelect={onAdmin} data-testid="shell-user-admin">
      <ShieldIcon class="mr-2 size-4" /> {i18n.t.dash.adminConsole}
    </DropdownMenu.Item>
  {/if}
  <DropdownMenu.Separator />
  <DropdownMenu.Item class={itemClass} disabled={busy} onSelect={onSignOut} data-testid="shell-user-signout">
    <LogOutIcon class="mr-2 size-4" /> {i18n.t.nav.signOut}
  </DropdownMenu.Item>
  <DropdownMenu.Separator />
{/if}
<!-- Which pdmux this is: the SERVER's version, not any host's. A proper noun and a SemVer, so no key. -->
<DropdownMenu.Label class="text-muted-foreground py-1 text-xs font-normal" data-testid="shell-user-version">
  PDMux v{APP_VERSION}
</DropdownMenu.Label>
