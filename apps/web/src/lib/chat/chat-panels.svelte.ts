import type { LayoutSet } from "#lib/dashboard/types.js";
import { ChatPanel } from "./chat-panel.svelte";

/**
 * The chat panels of a window, one for each person signed in to the desktop app, named by their set of layouts.
 *
 * ⚠ EACH PERSON HAS ONE. The desktop app signs in and out without loading the page again, and this computer's
 * sessions are everybody's: in one panel, what somebody wrote and had not sent stood in the box of whoever
 * signed in next. It is there again when its writer is. Signed out is a set of its own, so what was written
 * there is shown to nobody who signs in.
 */
export class ChatPanels {
  /** The panel of the person whose set is on screen. */
  current = $state.raw(new ChatPanel());
  private readonly others = new Map<LayoutSet | undefined, ChatPanel>();

  constructor(private set: LayoutSet | undefined) {}

  /** Somebody signed in or out: the panel left behind is closed and keeps only its boxes. The same person's stays as it is. */
  show(set: LayoutSet | undefined): void {
    if (set === this.set) return;
    this.others.set(this.set, this.current);
    this.current.leave();
    this.current.place = null;
    this.set = set;
    this.current = this.others.get(set) ?? new ChatPanel();
  }
}
