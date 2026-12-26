/**
 * The list of every session's chat (`chat-list.svelte`): what a row says, how a later answer of the
 * server joins the rows held, and the address of the chosen session. Pure: the components place it.
 */
import { startsNoteLine } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { NoteTimes } from "#lib/notes/note-times.js";
import { endWords } from "#lib/notes/thread-model.js";
import { chatKey, isMyEnd } from "./model";
import type { ChatLine, SessionRow, Waiting } from "./types";

export interface PreviewCopy {
  list: Messages["chatList"];
  notes: Messages["notes"];
  wake: string;
}

export interface Preview {
  /** Before the words: who left a note. */
  who: string | null;
  text: string;
  /** An AI waits for an answer: the only line in the attention colour. */
  waiting: boolean;
}

function waitingText(waiting: Waiting, copy: Messages["chatList"]): string {
  const template = waiting.kind === "question" ? copy.waitsQuestion : waiting.kind === "plan" ? copy.waitsPlan : copy.waitsApproval;
  return fmt(template, { text: waiting.text });
}

function lineOf(line: ChatLine, copy: PreviewCopy): Preview {
  // pdmux's own sentence arrives as the user's prompt and nobody wrote it.
  if (line.kind === "prompt" && startsNoteLine(line.text)) return { who: null, text: copy.wake, waiting: false };
  if (line.kind !== "note" || !line.from) return { who: null, text: line.text, waiting: false };
  return { who: isMyEnd(line.from) ? copy.list.me : endWords(line.from, copy.notes).name, text: line.text, waiting: false };
}

/** A row's second line: what a search found, else what waits, else the newest message. */
export function previewOf(row: Pick<SessionRow, "waiting" | "last" | "found">, copy: PreviewCopy): Preview | null {
  if (row.found) return lineOf(row.found, copy);
  if (row.waiting) return { who: null, text: waitingText(row.waiting, copy.list), waiting: true };
  return row.last ? lineOf(row.last, copy) : null;
}

export interface Segment {
  text: string;
  hit: boolean;
}

/** `text` cut where the searched words are, ignoring case. */
export function marks(text: string, q: string): Segment[] {
  const wanted = q.replace(/\s+/g, " ").trim();
  if (!wanted) return [{ text, hit: false }];
  const pattern = new RegExp(`(${wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "iu");
  return text.split(pattern).map((part, index) => ({ text: part, hit: index % 2 === 1 })).filter((part) => part.text !== "");
}

/** How many characters may stand before the first match: one line of a narrow column must still show it. */
const BEFORE_MATCH = 8;

/** `text` from shortly before the searched words, so that a row's one line does not cut them off. */
export function fromMatch(text: string, q: string): string {
  const all = marks(text, q);
  if (!all.some((part) => part.hit)) return text;
  const before = [...(all[0]!.hit ? "" : all[0]!.text)];
  if (before.length <= BEFORE_MATCH * 2) return text;
  return `…${[...text].slice(before.length - BEFORE_MATCH).join("")}`;
}

/** The clock today, the word for yesterday, else the date. */
export function rowTime(at: string, now: number, times: NoteTimes, yesterday: string): string {
  if (times.day(at) === times.day(new Date(now).toISOString())) return times.clock(at);
  if (times.day(at) === times.day(new Date(now - 86_400_000).toISOString())) return yesterday;
  return times.date(at);
}

/** When the row's newest message is from; a chat with none yet has when it began. */
export const rowAt = (row: Pick<SessionRow, "last" | "conversations">): string | null => row.last?.at ?? row.conversations[0]?.createdAt ?? null;

/**
 * The first page read again, joined with the rows held beyond it. The fresh page is the truth down to
 * its last row; what was read further than that stays, so the list does not shrink under a person.
 */
export function mergeRefreshed(held: readonly SessionRow[], fresh: readonly SessionRow[], next: string | null): SessionRow[] {
  const edge = fresh.filter((row) => !row.waiting).at(-1);
  if (next === null || !edge) return [...fresh];
  const known = new Set(fresh.map((row) => chatKey(row)));
  const limit = rowAt(edge) ?? "";
  const older = held
    .filter((row) => !known.has(chatKey(row)) && (rowAt(row) ?? "") <= limit)
    // Older than the page and not in it: whatever it waited for is answered.
    .map((row) => (row.waiting ? { ...row, waiting: null } : row));
  return [...fresh, ...older];
}

/**
 * The row of a session that ran when the rows of `asOf` were read and has ended since. ⚠ NOT ANY ENDED ROW WITH ITS
 * ID: tmux gives a number again, and those that ended before are other sessions.
 */
export function becameOf(row: SessionRow, fresh: readonly SessionRow[], asOf: string): SessionRow | undefined {
  if (row.ended) return undefined;
  return fresh.find(
    (one) =>
      one.ended && one.hostId === row.hostId && one.backend === row.backend && one.sessionKey === row.sessionKey &&
      (one.endedAt ? asOf !== "" && one.endedAt > asOf : row.conversations.some((chat) => chat.id === one.chat)),
  );
}

/** A following page, without the rows that are held already. */
export function mergeNext(held: readonly SessionRow[], page: readonly SessionRow[]): SessionRow[] {
  const known = new Set(held.map((row) => chatKey(row)));
  return [...held, ...page.filter((row) => !known.has(chatKey(row)))];
}

export interface SessionAddress {
  hostId: string;
  backend: "tmux" | "native";
  sessionKey: string;
  endedAt?: string;
  chat?: string;
}

/** `?session=<host>/<backend>/<key>`, with `ended` or `chat` for a session that ended. */
export function sessionQuery(ref: SessionAddress): URLSearchParams {
  const query = new URLSearchParams({ session: `${ref.hostId}/${ref.backend}/${ref.sessionKey}` });
  if (ref.endedAt) query.set("ended", ref.endedAt);
  if (ref.chat) query.set("chat", ref.chat);
  return query;
}

export function sessionOf(query: Pick<URLSearchParams, "get">): SessionAddress | null {
  const match = /^([^/]+)\/(tmux|native)\/(.+)$/.exec(query.get("session") ?? "");
  if (!match) return null;
  const [, hostId, backend, sessionKey] = match;
  const endedAt = query.get("ended");
  const chat = query.get("chat");
  return {
    hostId: hostId!, backend: backend as SessionAddress["backend"], sessionKey: sessionKey!,
    ...(endedAt ? { endedAt } : {}), ...(chat ? { chat } : {}),
  };
}
