<script lang="ts">
  /**
   * Folds the workflow list column from a workflow page's header. The terminal toolbar's list
   * button and this one share the shell's saved `sidebarOpen` (`ShellState.toggleList`); shown
   * only where the column can be drawn (1200px and up, outside the overlay range).
   */
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import { Button } from "#lib/components/ui/button/index.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { getI18n } from "#lib/i18n/index.js";

  const shell = useShellState();
  const i18n = getI18n();
  const label = $derived(i18n.t.workflows.listColumn.toggle);
</script>

<Button
  variant={shell.layout.sidebarOpen ? "secondary" : "ghost"}
  size="icon"
  class="hidden size-8 shrink-0 min-[1200px]:inline-flex"
  aria-label={label}
  title={label}
  aria-pressed={shell.layout.sidebarOpen}
  data-testid="workflow-list-toggle"
  onclick={() => shell.toggleList()}
>
  <PanelLeftIcon class="size-4" aria-hidden="true" />
</Button>
