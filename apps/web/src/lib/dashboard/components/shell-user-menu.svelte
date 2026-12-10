<script lang="ts">
  /**
   * Who is signed in, and the menu of where else to go.
   *
   * TWO TRIGGERS, ONE MENU. In the host column's footer it is a row — avatar, name, address —
   * the shape shadcn's Sidebar (NavUser), Coolify and Notion give the signed-in user (2026-12-10:
   * the column was redesigned on review). While that column is hidden on a desktop dashboard the
   * toolbar carries the 32px avatar instead (0.17.21), so the menu is one click away either way.
   *
   * ⚠ THE ROW ONCE COST ~52px of a column that held nothing but host cards, which is why it
   * became an avatar. The column now opens with a menu and a sticky footer, so the row sits in
   * that footer and does not push a card down.
   *
   * WHY IT IS NOT PodoKit's `sidebar-user-menu.svelte`: that component is built from
   * shadcn's `Sidebar.*` primitives, which read a `Sidebar.Provider` context this shell
   * does not have (our sidebar is `@pdmux/ui`'s viewport-bound column, not the platform
   * console's collapsible one). Rendering it here would throw. It is a `managed` file,
   * so it is neither edited nor forked — the pieces that carry no context (the avatar)
   * are reused, and the trigger is rebuilt from the same dropdown primitive with the
   * same routes and the same message keys.
   */
  import { goto } from "$app/navigation";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import ProfileIdentity from "./profile-identity.svelte";
  import UserAvatar from "#lib/components/user-avatar.svelte";
  import LogOutIcon from "@lucide/svelte/icons/log-out";
  import ShieldIcon from "@lucide/svelte/icons/shield";
  import UserIcon from "@lucide/svelte/icons/user";
  import ShellNavigationMenu from "./shell-navigation-menu.svelte";
  import { api } from "#lib/api.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { APP_VERSION } from "#lib/version.js";
  import type { SessionUser } from "../../../app.d.ts";

  let {
    user,
    variant = "avatar",
  }: {
    user: SessionUser;
    canManage: boolean;
    desktopStatus?: import("#lib/desktop.js").DesktopStatusView;
    /**
     * `row`: the footer of the host column (avatar, name and address, the shadcn Sidebar's user
     * row), opening upwards. `avatar`: the dashboard toolbar's 32px trigger, used while that
     * column is hidden.
     */
    variant?: "avatar" | "row";
  } = $props();

  const i18n = getI18n();

  /**
   * The way into the platform console — the only one left, now that the account page's
   * standalone header is gone.
   *
   * Same predicate PodoKit's own sidebar uses (`app-sidebar.svelte`), so "administrator"
   * means one thing in this app. It is presentation only: a member who types `/admin`
   * still meets PodoKit's guard.
   */
  const isAdmin = $derived(user.role === "admin");

  async function signOut(): Promise<void> {
    await api.auth.signOut();
    await goto("/", { invalidateAll: true });
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <!-- `size="icon"` and `rounded-full`: it sits between the language and theme
           switches, so it matches their 32px box, and the round frame is what says
           "this one is a person" in a row of square glyph buttons.

           `title` carries the name because the name no longer has a place on screen —
           a pointer can still ask who this is without opening anything. The label is
           the translated one, since a screen reader needs to know it is a MENU; the
           name it announces comes from the identity block once the menu is open. -->
      {#if variant === "row"}
        <!-- The whole row is the trigger. The label stays the menu's name; the visible name
             and address are what a sighted person reads, and the menu repeats them. -->
        <Button
          {...props}
          variant="ghost"
          class="hover:bg-sidebar-accent h-auto min-w-0 flex-1 justify-start gap-2 px-1.5 py-1.5 font-normal"
          title={user.name}
          aria-label={i18n.t.dash.userMenu}
          data-testid="shell-user"
        >
          <ProfileIdentity {user} />
        </Button>
      {:else}
        <Button
          {...props}
          variant="ghost"
          size="icon"
          class="rounded-full"
          title={user.name}
          aria-label={i18n.t.dash.userMenu}
          data-testid="shell-user"
        >
          <UserAvatar {user} class="size-6" />
        </Button>
      {/if}
    {/snippet}
  </DropdownMenu.Trigger>
  <!-- From the footer row it opens upwards and as wide as the row, like shadcn's NavUser; from
       the toolbar's avatar it hangs below and aligns to its end, inside the window. -->
  <DropdownMenu.Content
    align={variant === "row" ? "start" : "end"}
    side={variant === "row" ? "top" : "bottom"}
    class={variant === "row" ? "w-(--bits-dropdown-menu-anchor-width) min-w-56" : "w-56"}
    data-testid="shell-user-menu"
  >
    <!-- The identity the trigger gave up. It is a `Label`, not an `Item`: it answers a
         question, nothing here is clickable. -->
    <DropdownMenu.Label class="flex items-center gap-2 py-1.5 font-normal" data-testid="shell-user-identity">
      <ProfileIdentity {user} />
    </DropdownMenu.Label>
    <DropdownMenu.Separator />
    <ShellNavigationMenu />
    <DropdownMenu.Separator />
    <DropdownMenu.Item onSelect={() => goto("/account")} data-testid="shell-user-account">
      <UserIcon class="mr-2 size-4" /> {i18n.t.nav.account}
    </DropdownMenu.Item>
    {#if isAdmin}
      <DropdownMenu.Item onSelect={() => goto("/admin")} data-testid="shell-user-admin">
        <ShieldIcon class="mr-2 size-4" /> {i18n.t.dash.adminConsole}
      </DropdownMenu.Item>
    {/if}
    <DropdownMenu.Separator />
    <DropdownMenu.Item onSelect={signOut} data-testid="shell-user-signout">
      <LogOutIcon class="mr-2 size-4" /> {i18n.t.nav.signOut}
    </DropdownMenu.Item>
    <!-- Which pdmux this is. It belongs here rather than on a card because it is the
         SERVER's version, not any host's — a host's agent has its own, and the two
         are released independently.

         No i18n key: the content is a proper noun and a SemVer, so there is nothing
         to translate and a key would only add four identical strings. `Label` and
         not `Item` because it answers a question rather than doing anything —
         nothing here is clickable. -->
    <DropdownMenu.Separator />
    <DropdownMenu.Label
      class="text-muted-foreground py-1 text-xs font-normal"
      data-testid="shell-user-version"
    >
      PDMux v{APP_VERSION}
    </DropdownMenu.Label>
  </DropdownMenu.Content>
</DropdownMenu.Root>
