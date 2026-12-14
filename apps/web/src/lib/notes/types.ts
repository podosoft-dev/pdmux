/** What `GET /notes` and `POST /notes/read` answer (`docs/SESSION-NOTES.md`). */

/** A session as the notes routes name it: the host, the backend, then its id. */
export interface NoteSessionRef {
  hostId: string;
  backend: "native" | "tmux";
  sessionId?: string;
  tmuxId?: string;
}

/** One session's unread count, and whether a person turned its notes off. */
export interface NoteCount {
  hostId: string;
  backend: "native" | "tmux";
  sessionKey: string;
  unread: number;
  muted: boolean;
}

export interface NoteView {
  id: string;
  from: { kind: "person" | "session" | "run" | "pdmux"; name: string };
  kind: "text" | "overlap";
  text: string;
  createdAt: string;
  read: boolean;
}

export interface NoteRead {
  notes: NoteView[];
  unread: number;
  more: number;
  accepting: boolean;
}
