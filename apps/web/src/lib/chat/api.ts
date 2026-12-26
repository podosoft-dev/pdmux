/** The chat calls the browser makes; paths live here, not in components. */
import { untrack } from "svelte";
import { api } from "#lib/api.js";
import { getI18n } from "#lib/i18n/index.js";
import { sessionName } from "./model";
import type { ChatRef, ChatShow, NamedSession, SeenTimes, SessionRow, SessionsPage, UnseenAnswer } from "./types";

function query(values: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value) search.set(key, value);
  const text = search.toString();
  return text ? `?${text}` : "";
}

/** The language pdmux's own notices are read in. ⚠ NOT TRACKED, for the reason `notes/api.ts` gives. */
const locale = (): string => untrack(() => getI18n().locale);

export const chatApi = {
  /** Read on every notice: the sessions with something this person has not seen, or whose AI waits. */
  unseen: (): Promise<UnseenAnswer> => api.get<UnseenAnswer>(`/chat/unseen${query({ locale: locale() })}`),
  sessions: (options: { q?: string; show?: ChatShow; cursor?: string } = {}): Promise<SessionsPage> =>
    api.get<SessionsPage>(`/chat/sessions${query({ ...options, locale: locale() })}`),
  /** One session's row, or null while it has no message. With `endedAt`, the session that ended then; with `chat`, the one that AI chat is of. */
  session: (ref: (ChatRef & { endedAt?: string; chat?: string }) | { chat: string }): Promise<{ session: SessionRow | null; asOf: string }> =>
    api.get(`/chat/session${query({ ...("hostId" in ref ? sessionName(ref) : ref), locale: locale() })}`),
  /** This person has seen the session's notes and answers up to these times. Says nothing about what the session read. */
  seen: (ref: NamedSession, upTo: SeenTimes): Promise<{ seenAt: string }> => api.put<{ seenAt: string }>("/chat/seen", { ...sessionName(ref), ...upTo }),
  seenAll: (at: string): Promise<{ since: string }> => api.put<{ since: string }>("/chat/seen-all", { at }),
};
