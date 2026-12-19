<script lang="ts">
  /** The page of every exchange and the panel of one session's notes, as the shell mounts them, over what the spec answers. */
  import NotesPage from "../../src/routes/(shell)/terminals/notes/+page.svelte";
  import SessionNotesPanel from "../../src/lib/notes/components/session-notes-panel.svelte";
  import NotesKeptHint from "../../src/lib/notes/components/notes-kept-hint.svelte";
  import { useShellState } from "./shell.svelte.ts";

  const query = new URLSearchParams(location.search);
  const part = query.get("part") ?? "page";
  const shell = useShellState();
  if (part === "panel") {
    shell.notePanel.show({ ref: { hostId: "11111111-1111-4111-8111-111111111111", backend: "tmux", tmuxId: "$3" }, name: query.get("name") ?? "checkout-api", host: "build-01" });
  }
  let typed = $state("30");
</script>

{#if part === "page"}
  <main class={["bg-background text-foreground h-dvh min-w-0", shell.notePanel.open ? "min-[1200px]:pe-[480px]" : ""]} data-testid="part"><NotesPage params={{}} data={{} as never} form={null} /></main>
{:else if part === "kept"}
  <main class="p-4" data-testid="part"><input aria-label="days" bind:value={typed} /><NotesKeptHint {typed} saved={30} /></main>
{:else}
  <main class="bg-background h-dvh" data-testid="part"></main>
{/if}
<SessionNotesPanel />
