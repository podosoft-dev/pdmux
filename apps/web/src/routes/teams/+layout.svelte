<script lang="ts">
  import HouseIcon from "@lucide/svelte/icons/house";
  import type { Snippet } from "svelte";
  import AccountMenu from "#lib/components/account-menu.svelte";
  import ImpersonationBanner from "#lib/components/impersonation-banner.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import LanguageSwitch from "#lib/components/language-switch.svelte";
  import SiteFooter from "#lib/components/site-footer.svelte";
  import ThemeToggle from "#lib/components/theme-toggle.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Toaster } from "#lib/components/ui/sonner/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { LayoutData } from "./$types";

  let { data, children }: { data: LayoutData; children: Snippet } = $props();
  const i18n = getI18n();
</script>

<div class="flex min-h-svh flex-col">
  <header class="flex h-14 items-center gap-2 border-b px-4">
    <Button href="/" variant="ghost" class="tap-target"><LabelIcon icon={HouseIcon} />{i18n.t.nav.home}</Button>
    <div class="flex-1"></div>
    <LanguageSwitch />
    <ThemeToggle />
    <AccountMenu user={data.user} class="tap-target" />
  </header>
  <main class="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 p-4 sm:p-6">
    {#if data.impersonating && data.user}
      <ImpersonationBanner email={data.user.email} class="rounded-md" />
    {/if}
    {@render children()}
  </main>
  <SiteFooter />
</div>
<Toaster />
