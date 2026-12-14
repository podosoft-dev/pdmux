/** The session note calls the browser makes; paths live here, not in components. */
import { api } from "#lib/api.js";
import type { NoteCount, NoteRead, NoteSessionRef, NoteView } from "./types";

export const notesApi = {
  counts: async (): Promise<NoteCount[]> => (await api.get<{ sessions: NoteCount[] }>("/notes")).sessions,
  read: (ref: NoteSessionRef): Promise<NoteRead> => api.post<NoteRead>("/notes/read", ref),
  send: (ref: NoteSessionRef, text: string): Promise<{ note: NoteView }> => api.post<{ note: NoteView }>("/notes", { ...ref, text }),
  /** Every unread note of the session, the ones the list did not show included. */
  ackAll: (ref: NoteSessionRef): Promise<{ marked: number }> => api.post<{ marked: number }>("/notes/ack", { ...ref, all: true }),
  setAccepting: (ref: NoteSessionRef, accepting: boolean): Promise<{ accepting: boolean }> =>
    api.put<{ accepting: boolean }>("/notes/accepting", { ...ref, accepting }),
};
