<script lang="ts">
  /**
   * The settings window's AI tab: the AIs and lists that workflows choose by name, then the programs those AIs run in.
   *
   * An editor of either is drawn in place of the whole tab (nothing opens over this window but a confirm), so the other
   * part is hidden while one is open, not taken away: it keeps what it loaded.
   */
  import AiProgramsPanel from "./ai-programs.svelte";
  import AisPanel from "./ais.svelte";

  let { canManage }: { canManage: boolean } = $props();
  let editing = $state<"ais" | "programs" | null>(null);
  /** A program that was defined or deleted here is one an AI can or cannot name from now on. */
  let programsChanged = $state(0);
</script>

<div class={editing === "ais" ? "h-full" : ""} hidden={editing === "programs"}><AisPanel {canManage} {programsChanged} onEditing={(on) => (editing = on ? "ais" : null)} /></div>
<div class={editing === "programs" ? "h-full" : ""} hidden={editing === "ais"}><AiProgramsPanel {canManage} onEditing={(on) => (editing = on ? "programs" : null)} onChanged={() => (programsChanged += 1)} /></div>
