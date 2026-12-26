import type { Summary, Target } from "#lib/conversations/model.js";
import type { NoteEnd } from "#lib/notes/types.js";

/** A session with what names it once it ended (`sessionName`). */
export type NamedSession = Target & { endedAt?: string | null; chat?: string | null };

/** How far a person has seen a session: its notes and its AI's answers, each by the time of the newest one shown. */
export interface SeenTimes {
  notesAt?: string;
  answersAt?: string;
}

/** What the chat routes answer (`apps/api/src/chat`): a session's notes and its AI chats, as one person sees them. */

export type ChatRef = Target;

/** One message as one line of text: a list row's last message, or a preview. */
export interface ChatLine {
  kind: "note" | "prompt" | "answer";
  id: string;
  at: string;
  text: string;
  /** A note's own: which way it went for this session, and its ends. */
  direction?: "received" | "sent";
  from?: NoteEnd;
  to?: NoteEnd;
}

/** The question or approval a session's AI waits for. `id` is another for every time it asks. */
export interface Waiting {
  id: string;
  kind: string;
  text: string;
}

/** A session with something this person has not seen, or whose AI waits for an answer. */
export interface UnseenRow extends ChatRef {
  hostLabel: string;
  name: string;
  ended: boolean;
  endedAt: string | null;
  /** What names an ended session when nothing says when it ended: its newest AI chat. Null on every other row. */
  chat: string | null;
  /** Notes it received that this person has not seen; the ones they left themselves are not among them. */
  notes: number;
  /** AI answers this person has not seen. */
  answers: number;
  waiting: Waiting | null;
  /** The newest unseen message; null when the AI only waits. */
  last: ChatLine | null;
}

/** A session in the list; `last` is its newest message, seen or not. */
export interface SessionRow extends UnseenRow {
  /** With a search: the newest message it found. */
  found?: ChatLine;
  /** The session's AI chats, newest first. */
  conversations: Summary[];
}

export type ChatShow = "all" | "new" | "ai" | "notes";

export interface UnseenAnswer {
  sessions: UnseenRow[];
  /** There are more ended sessions than these. */
  more?: boolean;
  /** The server's time of the answer. */
  asOf: string;
}

export interface SessionsPage {
  sessions: SessionRow[];
  next: string | null;
  asOf: string;
}

/**
 * The session a chat is opened for. A tmux id is used again, so an ended one is named by when it ended
 * (`endedAt`) or, where nothing says when, by its newest AI chat (`chat`). With neither it runs.
 */
export interface ChatTarget extends ChatRef {
  name: string;
  host: string | null;
  endedAt?: string;
  chat?: string;
  /**
   * Set when its id became another session's while it was open: which of the sessions with that id it is
   * (`ChatPanel.life`). It is there to be read; nothing is read, written or pinned by the id any more.
   */
  life?: number;
}
