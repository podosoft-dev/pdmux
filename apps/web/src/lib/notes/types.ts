/** What the note routes answer (`docs/SESSION-NOTES.md`). */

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

/**
 * One end of a note: who left it, or the session it was left for. `key` is the same on every note of
 * that end, whatever it was called then, and another for anybody else of its name.
 */
export type NoteEnd =
  | {
      kind: "session";
      hidden: false;
      key: string;
      /** Null together, for a session whose host was removed. */
      hostId: string | null;
      hostLabel: string | null;
      backend: "native" | "tmux" | null;
      sessionKey: string | null;
      name: string;
      ended: boolean;
      /** When it ended. With the key it names one session: a tmux id is used again. */
      endedAt: string | null;
    }
  /** A session on a host this person cannot see. It has no key: how many there are is not told. */
  | { kind: "session"; hidden: true }
  | { kind: "person" | "run" | "pdmux"; key: string; name: string };

export interface Note {
  id: string;
  from: NoteEnd;
  to: NoteEnd;
  kind: "text" | "overlap";
  /** As it was left; pdmux's overlap notice in the language the read asked for, where the server has it. */
  text: string;
  createdAt: string;
  readAt: string | null;
  /** Null while unread, and for a note read before the server kept who read it. */
  readBy: "session" | "person" | null;
  /** Whether the session can still receive it; false for a note kept for people alone. */
  deliverable: boolean;
}

/** A note as `GET /notes/session` gives it: which way it went, for the session asked about. */
export interface SessionNote extends Note {
  direction: "received" | "sent";
}

/** A page of notes, newest first. */
export interface NotePage {
  notes: SessionNote[];
  /** The cursor of the next older page, or null at the end. */
  next: string | null;
  /** Days a note is kept for people; 0 keeps it only while a session can receive it. */
  retentionDays: number;
  /** When the session these notes are of ended; null while it runs. */
  endedAt: string | null;
  /** The server's time of this answer: `at` of a later read that stays with this session. */
  asOf: string;
}

/** The notes between two ends: the last one, how many, and how many wait unread. */
export interface NoteExchange {
  last: Note;
  notes: number;
  unread: number;
  /** Whether the last note is one the search found; an older one is when not. */
  foundInLast: boolean;
}

/** A page of exchanges, the one whose last note is newest first. */
export interface ExchangePage {
  exchanges: NoteExchange[];
  next: string | null;
  retentionDays: number;
}

export type HistorySession = Extract<NoteEnd, { kind: "session"; hidden: false }>;

export interface HistoryFilters {
  q?: string;
  read?: "read" | "unread";
  fromHost?: string;
  toHost?: string;
  fromSession?: string;
  toSession?: string;
}

export interface HistoryPage {
  notes: Note[];
  next: string | null;
  retentionDays: number;
  /** Choices span the whole visible history. Only the first page carries them. */
  fromSessions: HistorySession[];
  toSessions: HistorySession[];
}
