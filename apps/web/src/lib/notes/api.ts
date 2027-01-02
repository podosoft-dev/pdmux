/** The session note calls the browser makes; paths live here, not in components. */
import { untrack } from "svelte";
import { api } from "#lib/api.js";
import { getI18n } from "#lib/i18n/index.js";
import type { NudgeDispatch } from "./note-nudge";
import type { HistoryFilters, HistoryPage, NoteCount, NotePage, NoteSessionRef } from "./types";

/** `?a=1&b=2` of the values that are there, or nothing. */
function query(values: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value) search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
}

/**
 * The screen's language, which the server reads pdmux's own notices and a search in. ⚠ NOT TRACKED: an
 * effect that starts a read would run again with every new page data, and the panel's empties the draft.
 * `rereadInLanguage` is what reads again when the language changes.
 */
const locale = (): string => untrack(() => getI18n().locale);

export const notesApi = {
  counts: async (): Promise<NoteCount[]> => (await api.get<{ sessions: NoteCount[] }>("/notes")).sessions,
  /** What a session received and sent. `endedAt` names one that is over, and `at` the one that ran then: its tmux id may be another's now.
   * `limit`: as many notes at most, or as many as the server gives. `since`: also what changed under the page (`revs`).
   * ⚠ A SERVER UP TO 0.34.1 REFUSES BOTH (`SizedReads`). */
  session: (ref: NoteSessionRef & { at?: string; endedAt?: string }, cursor?: string, limit?: number, since?: string): Promise<NotePage> =>
    api.get<NotePage>(`/notes/session${query({ ...ref, cursor, limit, since, locale: locale() })}`),
  history: (filters: HistoryFilters, cursor?: string): Promise<HistoryPage> => api.get<HistoryPage>(`/notes/history${query({ ...filters, cursor, locale: locale() })}`),
  /** `requestId`: the server takes it once (`NOTE_DUPLICATE`). ⚠ ONE UP TO 0.34.1 REFUSES IT (`tag-send.svelte.ts`). */
  send: (ref: NoteSessionRef, text: string, requestId?: string): Promise<unknown> => api.post("/notes", { ...ref, text, ...(requestId ? { requestId } : {}) }),
  /** Every unread note of the session, the ones the list did not show included. */
  ackAll: (ref: NoteSessionRef): Promise<{ marked: number }> => api.post<{ marked: number }>("/notes/ack", { ...ref, all: true }),
  setAccepting: (ref: NoteSessionRef, accepting: boolean): Promise<{ accepting: boolean }> =>
    api.put<{ accepting: boolean }>("/notes/accepting", { ...ref, accepting }),
  /** Has pdmux type its one sentence about the notes into the session. Answers once it knows what came of it, or after 20 seconds. */
  nudge: async (ref: NoteSessionRef): Promise<NudgeDispatch> => (await api.post<{ dispatch: NudgeDispatch }>("/notes/nudge", ref)).dispatch,
  /** What became of one that had no answer yet. */
  dispatch: async (id: string): Promise<NudgeDispatch> => (await api.get<{ dispatch: NudgeDispatch }>(`/terminal/dispatches/${encodeURIComponent(id)}`)).dispatch,
};
