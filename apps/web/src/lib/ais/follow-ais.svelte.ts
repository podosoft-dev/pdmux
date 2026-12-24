import { useSettings } from "#lib/settings/settings-state.svelte.js";
import { loadAis, type AiRow } from "./ais.js";

/**
 * Keeps the AIs an open editor offers as they are: they are changed in the settings window over the same page, which a step
 * whose AI is missing links to, so they are read again when that window closes. What cannot be read then stays as it was.
 */
export function followAis(editor: () => { ais: readonly AiRow[] | null } | null): void {
  const settings = useSettings();
  $effect(() => {
    if (!settings?.open) return;
    return () => void loadAis(fetch).then((rows) => {
      const open = editor();
      if (rows && open) open.ais = rows;
    });
  });
}
