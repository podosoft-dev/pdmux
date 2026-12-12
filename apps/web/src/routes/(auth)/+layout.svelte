<script lang="ts">
  import LanguageSwitch from "#lib/components/language-switch.svelte";
  import SiteFooter from "#lib/components/site-footer.svelte";
  import { site } from "#lib/site.svelte.js";
  let { children } = $props();
  // The configured site name; the product name until an admin sets one.
  const productName = $derived(site.value.name || "pdmux");
</script>

<div class="bg-muted/30 relative flex min-h-svh flex-col p-6">
  <div class="absolute right-4 top-4">
    <LanguageSwitch />
  </div>
  <div class="flex flex-1 items-center justify-center">
    <div class="w-full max-w-sm">
      <!-- The same mark the shell's rail draws (the favicon), with the product name. -->
      <div class="mb-6 flex items-center justify-center gap-2.5" data-testid="auth-brand">
        <img src="/favicon.svg" alt="" width="32" height="32" class="dark:ring-line-soft size-8 rounded-md dark:ring-1" />
        <span class="text-base font-semibold">{productName}</span>
      </div>
      {@render children()}
    </div>
  </div>
  <SiteFooter />
</div>
