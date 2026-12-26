import { Raw, type FindOperator } from "typeorm";

import type { MuxActivity } from "@pdmux/protocol";

import type { DispatchRequest, SessionDispatch } from "./session-dispatch.entity";
import type { DispatchAction, DispatchVia } from "./session-dispatch.service";

/**
 * A person's message in a conversation, given to the AI CLI by its own means (`muxActivity.takesPrompts`,
 * `agentDispatch.inlet`), or typed where the CLI has none. It is a dispatch row like any other, with two differences: it waits up to an hour for the CLI
 * to take it, holding nothing meanwhile, and its text stays until the conversation's record has it
 * (`conversations/outgoing.ts`).
 */

/** The code of a message its writer took back: the one end that leaves nothing to show. */
export const TAKEN_BACK = "TAKEN_BACK";

/** Answers that change only with the session or its agent: the next try waits for that instead of a back-off. */
export const HELD_CODES: ReadonlySet<string> = new Set(["INLET_LATER", "INLET_GONE", "HOST_OFFLINE"]);

/** `->>` reads the same from PostgreSQL's jsonb and from SQLite's text. */
const requestWhere = (sql: (column: string) => string, parameters: Record<string, unknown> = {}): FindOperator<never> => Raw(sql, parameters) as FindOperator<never>;
const isMessage = (column: string): string => `${column} ->> 'inlet' IS NOT NULL`;

/** Rows of such messages, and the rest. */
export const INLET_ROW = requestWhere(isMessage);
export const NOT_INLET_ROW = requestWhere((column) => `${column} ->> 'inlet' IS NULL`);
/** Messages that left their chat (`DispatchRequest.cleared`), and those that did not. */
export const CLEARED_ROW = requestWhere((column) => `(${isMessage(column)} AND ${column} ->> 'cleared' IS NOT NULL)`);
export const UNCLEARED_ROW = requestWhere((column) => `(${isMessage(column)} AND ${column} ->> 'cleared' IS NULL)`);

/** The messages of these conversations: those still in the chat, unless `cleared` ones count too; with `text`, those whose words are there. */
export function messagesOf(conversations: readonly string[], { text = false, cleared = false } = {}): FindOperator<never> {
  return requestWhere((column) => [
    `(${isMessage(column)}`,
    ...(cleared ? [] : [`${column} ->> 'cleared' IS NULL`]),
    ...(text ? [`${column} ->> 'text' IS NOT NULL`] : []),
    `${column} -> 'conversationGuard' ->> 'id' IN (:...conversations))`,
  ].join(" AND "), { conversations: [...conversations] });
}

export function isInlet(row: Pick<SessionDispatch, "request">): boolean {
  return row.request?.inlet === true;
}

/** How a message goes out. */
export interface OutgoingGo {
  /** The CLI's own conversation, as the chat has it at this moment. */
  cliId: string | null;
  /** The CLI has no way in, or has been without it too long to wait for it: the message is typed. */
  typed: boolean;
}

/** What becomes of a message now: `later` keeps it waiting, `refuse` ends it, `go` hands it over. */
export type OutgoingLook = { later: string } | { refuse: string; message: string } | { go: OutgoingGo };

export interface OutgoingPort {
  look(row: SessionDispatch): Promise<OutgoingLook>;
  /** What a chat shows of the row changed. */
  changed(row: SessionDispatch): void;
}

/**
 * The request as recorded: `inlet` stays only on what a person wrote in a conversation. ⚠ A NOTE'S WAKE AND A WORKFLOW'S
 * STEP NEVER HAVE IT, whatever they were handed: their words are not a person's.
 */
export function inletKept(action: DispatchAction, request: DispatchRequest, via: DispatchVia): DispatchRequest {
  const { inlet, as, requestId, typed, cleared: _cleared, recordedAs: _recordedAs, ...rest } = request;
  const byPerson = (via === "web" || via === "mcp") && as !== undefined;
  const written = action === "send" && request.submit === true && request.conversationGuard?.id !== undefined;
  return inlet === true && byPerson && written ? { ...rest, inlet, as, ...(requestId ? { requestId } : {}), ...(typed === true ? { typed } : {}) } : rest;
}

/** Whether the message is typed (`DispatchRequest.typed`). */
export function isTyped(row: Pick<SessionDispatch, "request">): boolean {
  return row.request?.typed === true;
}

/** What the agent answers before it writes anything: the AI is not free, or the agent cannot tell. */
const NOT_NOW: ReadonlySet<string> = new Set(["NOT_READY", "NOT_JUDGED"]);
/**
 * What the agent's guards answer before EACH write, the paste and the Enter behind it: the pane is in copy mode, somebody
 * typed, the screen moved, another program is in front.
 */
const GUARDS: ReadonlySet<string> = new Set([
  "TMUX_PANE_IN_MODE", "SEND_INPUT_CHANGED", "SEND_OUTPUT_CHANGED", "SEND_PASTE_IN_PROGRESS", "SEND_FOREGROUND_CHANGED", "SEND_FOREGROUND_UNKNOWN",
  "SESSION_INPUT_BUSY",
]);
const SESSION_OVER: ReadonlySet<string> = new Set(["SESSION_NOT_FOUND", "SESSION_MAY_BE_ANOTHER"]);

/**
 * What an answer about a typed message means for it: it waits on, it ends and nobody knows whether its text is there, or
 * null for what the code says by itself.
 *
 * ⚠ A GUARD'S CODE ALONE DOES NOT SAY WHETHER THE TEXT WENT IN. The look that comes with it does: the agent pastes only
 * into an idle AI, and presses Enter only once it saw the text in the box, which reads draft (or busy) and never idle.
 */
export function typedEnd(code: string, activity: Pick<MuxActivity, "state"> | null | undefined): "waits" | "unknown" | null {
  if (NOT_NOW.has(code)) return "waits";
  // The session's engine took the text and did not say that it wrote it.
  if (code === "SEND_TIMEOUT") return "unknown";
  if (activity?.state === "idle") return GUARDS.has(code) ? "waits" : null;
  return GUARDS.has(code) || code === "CONVERSATION_CHANGED" ? "unknown" : null;
}

/** The code a typed message ends with: the chat has words for a session that is over. */
export function typedCode(code: string): string {
  return SESSION_OVER.has(code) ? "CONVERSATION_INACTIVE" : code;
}

/** The request of a message that left its chat: without its text, and marked so. `recordedAs`: the record's message that is this one. */
export function clearedRequest(request: DispatchRequest | null, recordedAs?: string): DispatchRequest {
  const { text: _text, ...rest } = request ?? {};
  return { ...rest, cleared: true, ...(recordedAs ? { recordedAs } : {}) };
}

/** The request of a message that is still in its chat after all. */
export function unclearedRequest(request: DispatchRequest | null): DispatchRequest {
  const { cleared: _cleared, recordedAs: _recordedAs, ...rest } = request ?? {};
  return rest;
}
