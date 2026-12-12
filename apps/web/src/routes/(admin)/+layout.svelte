<script lang="ts">
  import * as Sidebar from "#lib/components/ui/sidebar/index.js";
  import { Separator } from "#lib/components/ui/separator/index.js";
  import AdminSidebar from "#lib/components/admin-sidebar.svelte";
  import ImpersonationBanner from "#lib/components/impersonation-banner.svelte";
  import ThemeToggle from "#lib/components/theme-toggle.svelte";
  import LanguageSwitch from "#lib/components/language-switch.svelte";
  import { Toaster } from "#lib/components/ui/sonner/index.js";
  import * as Breadcrumb from "#lib/components/ui/breadcrumb/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import { page } from "$app/state";
  import { getI18n } from "#lib/i18n/index.js";
  import { adminNavEntries } from "#lib/admin/nav.js";
  import type { SessionUser } from "../../app.d.ts";

  let {
    children,
    data,
  }: {
    children: import("svelte").Snippet;
    data: { user: SessionUser; impersonating: boolean; capabilities: { auditLog?: boolean; organization?: boolean } };
  } = $props();
  const i18n = getI18n();

  // The menu entry the page belongs to names it in the breadcrumb.
  const current = $derived(
    adminNavEntries(data.capabilities, data.user.role)
      .filter((entry) => page.url.pathname === entry.href || page.url.pathname.startsWith(`${entry.href}/`))
      .sort((a, b) => b.href.length - a.href.length)[0],
  );
</script>

<Sidebar.Provider>
  <AdminSidebar user={data.user} capabilities={data.capabilities} backLink={false} />
  <Sidebar.Inset>
    {#if data.impersonating}
      <ImpersonationBanner email={data.user.email} />
    {/if}
    <header class="border-line-soft flex h-14 shrink-0 items-center gap-2 border-b pr-4 pl-3">
      <Sidebar.Trigger />
      <Separator orientation="vertical" class="mr-1 h-4" />
      <Breadcrumb.Root class="min-w-0 flex-1">
        <Breadcrumb.List class="text-ui flex-nowrap gap-1.5 sm:gap-1.5">
          <Breadcrumb.Item class="hidden sm:inline-flex">
            {#if current && current.href !== "/admin"}
              <Breadcrumb.Link href="/admin">{i18n.t.nav.console}</Breadcrumb.Link>
            {:else}
              <span>{i18n.t.nav.console}</span>
            {/if}
          </Breadcrumb.Item>
          {#if current}
            <Breadcrumb.Separator class="hidden sm:block" />
            <Breadcrumb.Item class="min-w-0">
              <Breadcrumb.Page class="truncate">{current.label(i18n.t)}</Breadcrumb.Page>
            </Breadcrumb.Item>
          {/if}
        </Breadcrumb.List>
      </Breadcrumb.Root>
      <LanguageSwitch />
      <ThemeToggle />
      <Button variant="ghost" href="/" data-testid="admin-back-to-app" class="text-ui">
        <ArrowLeftIcon />
        <span class="hidden sm:inline">{i18n.t.nav.home}</span>
        <span class="sr-only sm:hidden">{i18n.t.nav.home}</span>
      </Button>
    </header>
    <main class="flex-1 overflow-auto px-4 py-6 sm:px-6">
      {@render children()}
    </main>
  </Sidebar.Inset>
</Sidebar.Provider>
<Toaster />
