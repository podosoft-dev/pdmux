<script lang="ts">
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { NOTES_PATH } from "../shell-paths.js";

  /** `iconOnly`: the phone header's line has tags, a run or a notice to show, and they need the word's room. */
  let { phone = false, iconOnly = false }: { phone?: boolean; iconOnly?: boolean } = $props();
  const i18n = getI18n();
</script>

<Button
  href={`${NOTES_PATH}?view=history`}
  variant="ghost"
  size="sm"
  class={["shrink-0 gap-1.5 px-2", phone ? "text-muted-foreground h-11 min-w-11" : "h-8 min-w-8 pointer-coarse:h-11 pointer-coarse:min-w-11"]}
  aria-label={i18n.t.notes.all}
  title={i18n.t.notes.all}
  data-testid="terminal-note-history"
>
  <StickyNoteIcon class={phone ? "size-5" : "size-4"} aria-hidden="true" />
  <span class={iconOnly ? "hidden" : phone ? "hidden @min-[324px]/phonebar:inline" : "hidden @min-[43rem]/toolbar:inline"} data-pdmux-toolbar-word="panel">{i18n.t.notes.title}</span>
</Button>
