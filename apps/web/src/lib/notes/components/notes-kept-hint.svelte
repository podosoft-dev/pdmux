<script lang="ts">
  /** Under the field of the notes' retention: what saving the typed days does (`keepMeaning`). */
  import { getI18n } from "#lib/i18n/index.js";
  import { keepMeaning } from "../keep-meaning";

  let { typed, saved }: { typed: string; saved: number } = $props();
  const i18n = getI18n();
  const words = $derived(keepMeaning(Number(typed), saved, i18n.t.notes));

  /** The line appears under a field at the window's end; it is read before Save, so it comes into view. */
  function shown(line: HTMLElement): void {
    line.scrollIntoView({ block: "nearest" });
  }
</script>

<div aria-live="polite" class="empty:hidden">{#if words}<p class="text-xs leading-4" {@attach shown} data-testid="fleet-notes-kept">{words}</p>{/if}</div>
