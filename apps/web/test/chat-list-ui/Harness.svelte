<script lang="ts">
  /** The page of every chat where the shell puts it: beside its rail on a wide screen, over its tabs on a phone. */
  import { MediaQuery } from "svelte/reactivity";
  import { SHELL_STACKED_QUERY } from "@pdmux/core";
  import ChatsPage from "../../src/routes/(shell)/terminals/conversations/+page.svelte";
  import ChatArrivals from "../../src/lib/chat/components/chat-arrivals.svelte";
  import { Toaster } from "../../src/lib/components/ui/sonner/index.js";
  import { provideHostRows } from "../../src/lib/dashboard/host-rows.svelte";
  import AllNotesLink from "../../src/lib/notes/components/all-notes-link.svelte";

  const query = new URLSearchParams(location.search);
  const entry = query.has("entry");
  /** With what the shell tells of an arrival. */
  const notices = query.has("notices");

  provideHostRows(() => []);
  const stacked = new MediaQuery(SHELL_STACKED_QUERY, false);
</script>

{#if notices}<ChatArrivals /><Toaster />{/if}
{#if entry}<div class="w-60"><AllNotesLink class="h-8 px-2" /></div>{/if}
<div class={["bg-background text-foreground flex h-dvh min-w-0", stacked.current && "flex-col"]}>
  {#if !stacked.current}<nav class="bg-sidebar border-line-soft w-14 shrink-0 border-e" aria-hidden="true"></nav>{/if}
  <main class="flex min-h-0 min-w-0 flex-1 flex-col"><ChatsPage params={{}} data={{} as never} form={null} /></main>
  {#if stacked.current}<nav class="border-line-soft h-13 shrink-0 border-t" aria-hidden="true"></nav>{/if}
</div>
