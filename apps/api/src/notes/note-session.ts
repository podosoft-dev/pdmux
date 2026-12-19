/** A session, as notes key it. */
export interface NoteSessionRef {
  hostId: string;
  backend: "native" | "tmux";
  sessionKey: string;
}

/** The key the rate limit counts a session sender by. */
export function sessionSenderKey(ref: NoteSessionRef): string {
  return `session:${ref.hostId}/${ref.backend}/${ref.sessionKey}`;
}

const SESSION_SENDER = /^session:([^/]+)\/(native|tmux)\/(.+)$/s;

/** The session a `sessionSenderKey` names, or null for any other sender's key. */
export function sessionOfSenderKey(key: string | null): NoteSessionRef | null {
  const match = SESSION_SENDER.exec(key ?? "");
  return match ? { hostId: match[1] ?? "", backend: match[2] as "native" | "tmux", sessionKey: match[3] ?? "" } : null;
}
