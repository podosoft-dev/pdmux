/** Says once that a message came: over the pane that shows its session, else as a notice. */
import { chatRef } from "./model";
import { mergePreview, previewText, routeArrival, type ArrivalPlace, type Preview } from "./notice-model";
import { openArrival } from "./open-chat";
import type { PanePreviews } from "./pane-previews.svelte";
import { toldOf } from "./told";
import type { Arrival } from "./chat-inbox.svelte";
import type { ChatSource } from "./chat-source";

export interface Telling {
  source: Pick<ChatSource, "inbox" | "chat">;
  previews: PanePreviews;
  /** `paneShows` asks for the pane on screen; one too small for the card is none (`PanePreviews.draws`). */
  place: () => Omit<ArrivalPlace, "watching">;
  /** The window is visible and has the focus: only then has the person been told. */
  inFront: () => boolean;
  /** A notice for a session no pane shows. One per session: the next replaces it (`key`). */
  notify: (key: string, preview: Preview, open: () => void) => void;
}

export const windowInFront = (): boolean => document.visibilityState === "visible" && document.hasFocus();

export function tellArrivals(arrivals: readonly Arrival[], { source, previews, place, inFront, notify }: Telling): void {
  const ledger = toldOf(source.inbox);
  for (const came of arrivals) {
    const { paneShows, listed } = place();
    const route = routeArrival(came.key, { listed, paneShows: (key) => paneShows(key) && previews.draws(key), watching: source.inbox.watching });
    if (route === "nothing") continue;
    const { row } = came;
    const ref = chatRef({ hostId: row.hostId, backend: row.backend, ...(row.backend === "native" ? { sessionId: row.sessionKey } : { tmuxId: row.sessionKey }) })!;
    let arrival = came;
    if (route === "pane") previews.put(came.key, came);
    else {
      // An ask the personal notification has told already is not told again; a message that came with it is.
      if (came.waiting && ledger.byNotification(ref)) arrival = { ...came, waiting: null };
      const preview = mergePreview(undefined, arrival);
      if (!previewText(preview)) continue;
      notify(arrival.key, preview, () => openArrival(source.chat, preview));
    }
    if (!inFront()) continue;
    const line = arrival.message?.line ?? null;
    if (arrival.waiting) ledger.toldInApp(ref, "ask");
    // The card of an ask has the ask's words: a note that came with it was counted, not shown.
    else if (line) {
      ledger.shown(ref, line);
      ledger.toldInApp(ref, line.kind === "note" ? "note" : "answer");
    }
  }
}
