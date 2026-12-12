<script lang="ts">
  /**
   * Who is signed in, and what belongs to the person: the theme, the account, the console,
   * signing out and which pdmux this is.
   *
   * TWO TRIGGERS, ONE MENU. At desktop widths it is the avatar at the foot of the rail and opens to
   * its right. On a phone it is the row in the column's footer (avatar, name and address, the shape
   * of shadcn's NavUser) and opens upwards.
   *
   * ⚠ NO NAVIGATION IN HERE (2026-12 redesign, B). The menu used to repeat Settings, Sessions and
   * Workflows while the column's menu was hidden. The rail is always on screen now and holds the
   * places and the settings gear, so the menu keeps only what nothing beside it offers. The desktop
   * shell's menu (`lib/desktop/user-menu.svelte`, swapped in by a build alias) has the same parts.
   * The language stays a one-tap globe beside the trigger: someone who lands in a language they
   * cannot read finds a globe without reading a menu.
   *
   * WHY IT IS NOT PodoKit's `sidebar-user-menu.svelte`: that component is built from
   * shadcn's `Sidebar.*` primitives, which read a `Sidebar.Provider` context this shell
   * does not have (our sidebar is `@pdmux/ui`'s viewport-bound column, not the platform
   * console's collapsible one). Rendering it here would throw. It is a `managed` file,
   * so it is neither edited nor forked — the pieces that carry no context (the avatar)
   * are reused, and the trigger is rebuilt from the same dropdown primitive with the
   * same routes and the same message keys.
   */
  import { RAIL_GAP } from "../rail.js";
  import { goto } from "$app/navigation";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import ProfileIdentity from "./profile-identity.svelte";
  import UserMenuItems from "./user-menu-items.svelte";
  import { signOut } from "#lib/sign-out.js";
  import UserAvatar from "#lib/components/user-avatar.svelte";
  import ChevronsUpDownIcon from "@lucide/svelte/icons/chevrons-up-down";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { SessionUser } from "../../../app.d.ts";

  let {
    user,
    variant = "rail",
  }: {
    user: SessionUser;
    canManage: boolean;
    desktopStatus?: import("#lib/desktop.js").DesktopStatusView;
    /**
     * `row`: the phone column's footer (avatar, name and address), opening upwards. `rail`: the
     * 32px avatar at the foot of the desktop rail, opening to its right. `head`: the phone home's
     * top right (2026-12 review): a 44px avatar opening downwards, and the menu also holds the
     * settings the rail's gear gives elsewhere.
     */
    variant?: "row" | "rail" | "head";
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
  const row = $derived(variant === "row");
  const head = $derived(variant === "head");
  const settings = useSettings();

  /** A finger needs 44px; a pointer keeps shadcn's row. */
  const ITEM = "pointer-coarse:min-h-11";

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
      {#if row}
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
          <!-- What says "this opens a menu", as on shadcn's NavUser: the row is not a link. -->
          <ChevronsUpDownIcon class="text-muted-foreground ms-auto size-4 shrink-0" aria-hidden="true" />
        </Button>
      {:else}
        <Button
          {...props}
          variant="ghost"
          size="icon"
          class={["rounded-full", head && "size-11"]}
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
       the rail's avatar it opens to the right of the RAIL (not of the avatar, which sits 12px inside
       it), its end on the avatar, inside the window. -->
  <DropdownMenu.Content
    align={row ? "start" : "end"}
    side={row ? "top" : head ? "bottom" : "right"}
    sideOffset={row || head ? 4 : RAIL_GAP}
    class={row ? "w-(--bits-dropdown-menu-anchor-width) min-w-56" : "w-56"}
    data-testid="shell-user-menu"
  >
    {#if head && settings}
      <!-- The phone home has no rail, so its avatar also opens the settings the rail's gear gives. -->
      <DropdownMenu.Item class={ITEM} onSelect={() => settings.show()} data-testid="shell-user-settings">
        <SettingsIcon class="mr-2 size-4" /> {i18n.t.shellNav.settings}
      </DropdownMenu.Item>
      <DropdownMenu.Separator />
    {/if}
    <!-- The one menu (`user-menu-items.svelte`); the desktop app draws the same list. The phone's
         account row shows the identity already, so the menu does not repeat it there. -->
    <UserMenuItems
      {user}
      admin={isAdmin}
      identity={!row}
      itemClass={ITEM}
      onAccount={() => goto("/account")}
      onAdmin={() => goto("/admin")}
      onSignOut={() => void signOut()}
    />
  </DropdownMenu.Content>
</DropdownMenu.Root>
