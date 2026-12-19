import type { NoteSessionRef } from "./types";

/** A session whose notes a person asked to see. */
export interface NotePanelTarget {
  ref: NoteSessionRef;
  name: string;
  host: string | null;
}

/**
 * Which session's notes the panel shows. One panel for the shell, as the host editor's: the session
 * list's menu, the phone's sheet and the page of every exchange open the same one.
 */
export class NotePanel {
  open = $state(false);
  /** Kept while the panel closes, so its name does not go before it does. */
  target = $state.raw<NotePanelTarget | null>(null);

  show(target: NotePanelTarget): void {
    this.target = target;
    this.open = true;
  }
}
