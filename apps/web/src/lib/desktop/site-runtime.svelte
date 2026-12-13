<script lang="ts">
  import { page } from "$app/state";
  import { ModeWatcher } from "mode-watcher";
  import { site } from "#lib/site.svelte.js";
  $effect.pre(() => site.init({ name: "PDMux" }));

  // As in the web runtime (`#lib/components/site-runtime.svelte`), which this replaces in the
  // desktop build: the server writes <html lang> into the first page, and a language changed in
  // the window (the settings window, the shell's language button) sets it here. Without it the
  // text changed and the document kept the first page's language.
  const locale = $derived((page.data as { locale?: string }).locale);
  $effect(() => {
    if (locale) document.documentElement.lang = locale;
  });
</script>

<svelte:head><title>PDMux</title></svelte:head>

<ModeWatcher lightClassNames={["light"]} />
