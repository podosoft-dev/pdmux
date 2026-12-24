<script lang="ts">
  /**
   * The way to every exchange of notes: the fixed row under the desktop's session list, and the last
   * row of the phone's session sheet. The caller gives the row its height and its inset.
   */
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import { NOTES_PATH } from "#lib/dashboard/shell-paths.js";
  import { getI18n } from "#lib/i18n/index.js";

  let { current = false, class: className = "", onclick }: { current?: boolean; class?: string; onclick?: () => void } = $props();
  const i18n = getI18n();
</script>

<a
  href={NOTES_PATH}
  class={["text-ui focus-visible:ring-ring/50 flex w-full items-center gap-2 outline-none focus-visible:ring-2", current ? "bg-state-selected font-medium" : "hover:bg-state-hover", className]}
  aria-current={current ? "page" : undefined}
  {onclick}
  data-testid="all-notes-link"
>
  <StickyNoteIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" /><span class="min-w-0 truncate">{i18n.t.conversationNav.title}</span>
</a>
