/**
 * What a program in a terminal copied (OSC 52), put on this browser's clipboard.
 *
 * The host sends it to the one screen a person has just used, and the relay drops it when nobody
 * has typed or used the mouse in that pane lately, so nothing here asks whether it may.
 *
 * ⚠ A BROWSER MAY REFUSE. The text arrives after a round trip to the host, outside the gesture that
 * caused it, and Safari takes a clipboard write only inside one. A refused copy is not dropped
 * silently: the notice has a button, and pressing it is the gesture.
 *
 * ⚠ THE TEXT IS NEVER SHOWN OR LOGGED. It is whatever the person selected.
 */
import { writeClipboard } from "@pdmux/ui";
import { toast } from "svelte-sonner";
import type { Messages } from "#lib/i18n/messages.js";

/** One notice at a time, for the newest copy. */
const TOAST = "terminal-program-copy";
/** Long enough to look up from the terminal and reach the button. */
const SHOWN_MS = 15_000;

/** The relay's `onClipboard`. `words` is read per notice, so a locale switch reaches the next one. */
export function programCopy(words: () => Messages, write: (text: string) => Promise<boolean> = writeClipboard): (text: string) => Promise<void> {
  let newest = 0;
  return async function copy(text: string): Promise<void> {
    const turn = ++newest;
    const done = await write(text);
    // A newer copy has its own answer.
    if (turn !== newest) return;
    if (done) {
      toast.dismiss(TOAST);
      return;
    }
    const pane = words().pdmux.pane;
    toast.warning(pane.programCopyRefused, {
      id: TOAST,
      duration: SHOWN_MS,
      // Sonner draws the button 24px high, too small for a finger.
      classes: { actionButton: "h-8! px-3! pointer-coarse:h-11! pointer-coarse:px-4!" },
      action: { label: pane.programCopy, onClick: () => void copy(text) },
    });
  };
}
