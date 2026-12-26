import { paneOutputOpen, watchPaneOutput } from "@pdmux/ui";

/**
 * What the popups drawn straight into the body carry: the settings, the edit panel, a confirm and the file viewer
 * their own mark, any other dialog or sheet its slot. `covered.test.ts` finds a popup that carries none.
 */
export const COVERING = ["[data-pdmux-popup]", "[data-slot='dialog-content']", "[data-slot='sheet-content']"] as const;
const OVER = COVERING.join(", ");

/** Whether a popup lies over the page: what is under it is not being read. */
export class Covered {
  now = $state(false);

  watch(): () => void {
    const look = (): void => {
      this.now = paneOutputOpen() || document.querySelector(OVER) !== null;
    };
    look();
    const seen = new MutationObserver(look);
    // The body's own children only: a terminal changes the page under them all the time.
    seen.observe(document.body, { childList: true });
    // A pane's output lies over the page from inside its pane, so it says itself when it opens and closes.
    const stopOutput = watchPaneOutput(look);
    return () => {
      seen.disconnect();
      stopOutput();
    };
  }
}
