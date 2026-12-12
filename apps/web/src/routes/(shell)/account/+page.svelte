<script lang="ts">
  /**
   * The signed-in person's own account, inside the product shell.
   *
   * It used to be a standalone page with its own header (home button, language, theme)
   * and footer, so opening it from the sidebar menu made the fleet disappear — the same
   * complaint that moved host management into this group. Account is a product screen
   * for a signed-in user, so it renders in the right-hand area with the cards still on
   * the left, and the chrome the shell already provides is gone from here rather than
   * duplicated.
   *
   * The screen itself is PodoKit's `account-page.svelte` (managed): it is reused whole,
   * never edited or forked, so every auth feature it grows arrives here for free.
   */
  import AccountPage from "#lib/components/account-page.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import type { PageData } from "./$types";
  import UserIcon from "@lucide/svelte/icons/user";
  import PageHeading from "#lib/dashboard/components/page-heading.svelte";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();


  /**
   * The shell redirects anonymous visitors, so a session is guaranteed here — but the
   * managed loader's `user` is typed nullable (it is shared with the admin console's own
   * account route), so this narrows instead of asserting.
   */
  const account = $derived(data.user ? { ...data, user: data.user } : null);
</script>

<svelte:head><title>{i18n.t.nav.account} · PDMux</title></svelte:head>

<!-- The shell owns the viewport, so this column owns its own scrolling (ARCHITECTURE §7). -->
<div class="flex min-h-0 flex-col gap-4 overflow-y-auto p-6" data-testid="account-panel" data-pdmux-region="page">
  <PageHeading icon={UserIcon} title={i18n.t.account.title} />
  <!-- The forms read better at a measure than stretched across a wide column. The managed
       page's own header is hidden: the heading above already names it, with the shell's back
       button. Matched by its slot, not its markup, which PodoKit changed once already (an
       `h1` until 1.13, the shared page header since). -->
  <div class="w-full max-w-5xl [&_[data-slot=page-header]]:hidden">
    {#if account}<AccountPage data={account} />{/if}
  </div>
</div>
