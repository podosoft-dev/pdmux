<script lang="ts">
  import { page } from "$app/state";
  import * as Sidebar from "#lib/components/ui/sidebar/index.js";
  import SidebarUserMenu from "./sidebar-user-menu.svelte";
  import HouseIcon from "@lucide/svelte/icons/house";
  import { getI18n } from "#lib/i18n/index.js";
  import { adminNavEntries } from "#lib/admin/nav.js";
  import type { SessionUser } from "../../app.d.ts";

  // `backLink` draws the back-to-home link in the footer. The admin layout
  // PodoKit generates now draws it in its header and passes false; a layout an
  // app has not brought up to date leaves it on, so the link never disappears.
  let {
    user,
    capabilities,
    backLink = true,
  }: { user: SessionUser; capabilities?: { auditLog?: boolean; organization?: boolean }; backLink?: boolean } = $props();
  const i18n = getI18n();

  const visible = $derived(adminNavEntries(capabilities, user.role));
</script>

<Sidebar.Root collapsible="icon">
  <Sidebar.Header>
    <div
      data-testid="sidebar-brand"
      class="flex h-10 items-center gap-2 overflow-hidden px-2 text-sm font-semibold whitespace-nowrap group-data-[collapsible=icon]:hidden"
    >
      {i18n.t.common.appName}
    </div>
  </Sidebar.Header>
  <Sidebar.Content>
    <Sidebar.Group>
      <Sidebar.Menu>
        {#each visible as item (item.href)}
          <Sidebar.MenuItem>
            <Sidebar.MenuButton isActive={page.url.pathname === item.href} tooltipContent={item.label(i18n.t)}>
              {#snippet child({ props })}
                <a href={item.href} {...props}>
                  <item.icon />
                  <span>{item.label(i18n.t)}</span>
                </a>
              {/snippet}
            </Sidebar.MenuButton>
          </Sidebar.MenuItem>
        {/each}
      </Sidebar.Menu>
    </Sidebar.Group>
  </Sidebar.Content>
  <Sidebar.Footer>
    {#if backLink}
      <Sidebar.Menu>
        <Sidebar.MenuItem>
          <Sidebar.MenuButton tooltipContent={i18n.t.nav.home}>
            {#snippet child({ props })}
              <a href="/" data-testid="admin-back-to-app" {...props}>
                <HouseIcon />
                <span>{i18n.t.nav.home}</span>
              </a>
            {/snippet}
          </Sidebar.MenuButton>
        </Sidebar.MenuItem>
      </Sidebar.Menu>
    {/if}
    <SidebarUserMenu {user} />
  </Sidebar.Footer>
</Sidebar.Root>
