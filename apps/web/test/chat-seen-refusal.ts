/** What `PUT /chat/seen` refuses (`ChatSeenDto` and `chat.http.ts`), for the harness servers. */
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const KNOWN = ["chat", "hostId", "backend", "sessionKey", "endedAt", "at", "notesAt", "answersAt"];

/** The times one mark gives. */
export const seenTimes = (body: unknown): string[] => {
  const { at, notesAt, answersAt } = body as Record<string, string | undefined>;
  return [at, notesAt, answersAt].filter((time) => time !== undefined);
};

/** `readable` are the hosts whose sessions this person can read. Null: the mark is taken. */
export function seenRefusal(body: unknown, readable: readonly string[]): { status: number; code: string } | null {
  const given = (body ?? {}) as Record<string, unknown>;
  const invalid = { status: 400, code: "VALIDATION_ERROR" };
  const named = [given.hostId, given.backend, given.sessionKey].filter((part) => part !== undefined).length;
  if (Object.keys(given).some((key) => !KNOWN.includes(key))) return invalid;
  const own = given.notesAt !== undefined || given.answersAt !== undefined;
  if (given.at !== undefined ? own : !own) return invalid;
  if (seenTimes(given).some((time) => typeof time !== "string" || !MOMENT.test(time))) return invalid;
  if (given.endedAt !== undefined && (typeof given.endedAt !== "string" || !MOMENT.test(given.endedAt))) return invalid;
  if (given.chat !== undefined ? named > 0 || given.endedAt !== undefined : named < 3) return invalid;
  if (given.chat === undefined && !readable.includes(given.hostId as string)) return { status: 404, code: "CHAT_SESSION_NOT_FOUND" };
  return null;
}
