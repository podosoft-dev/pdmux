/**
 * The conversation a step's AI had, for the open step of the run page. It is read from the host when a person asks for it and is
 * kept nowhere but in the page that shows it.
 */
import { conversationPlaces, type Conversation, type ConversationEntry, type ConversationPlace } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";

import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { keepAsking, type LivePage } from "./live-output";
import { shownLines } from "./run-model";

/** `GET /workflows/runs/:runId/steps/:stepId/conversation`. */
export interface StepConversationView extends Partial<Conversation> {
  version: string;
  unchanged?: true;
}

/** How the page asks for one: the step, an earlier attempt by its number or null, and the version it has. */
export type AskConversation = (stepId: string, attempt: number | null, since: string | null) => Promise<StepConversationView>;

export interface ConversationShown {
  /** What was read last; null before the first answer. */
  conversation: Conversation | null;
  version: string | null;
  /** Why the last question got no conversation, in the server's code. */
  problem: string | null;
  /** The page asks again by itself. */
  goesOn: boolean;
}

export const NOT_READ: ConversationShown = { conversation: null, version: null, problem: null, goesOn: true };

export const CONVERSATION_EVERY_MS = 5_000;
/** The server lets the same question through every two seconds: one that came too early is put again after that. */
export const CONVERSATION_SOON_MS = 2_500;

/** What may be better in a moment: the host comes back, the file is made. Any other refusal says the same however often it is asked. */
const MAY_PASS: ReadonlySet<string> = new Set(["HOST_OFFLINE", "HOST_FILES_BUSY", "CONVERSATION_MISSING", "CONVERSATION_NO_ANSWER", "CONVERSATION_UNREADABLE"]);
const FAILED = "FAILED";

function problemOf(error: unknown): { code: string; passes: boolean } {
  if (!(error instanceof ApiError)) return { code: FAILED, passes: true };
  return { code: error.code, passes: MAY_PASS.has(error.code) || error.statusCode >= 500 };
}

/** Whether a problem is worth a button to ask once more. */
export const mayPass = (problem: string): boolean => problem === FAILED || MAY_PASS.has(problem);

/**
 * Reads a conversation, and while it `goesOn` asks again every five seconds whether there is more. What was read stays on the page
 * when a later question fails.
 */
export function followConversation(
  ask: (since: string | null) => Promise<StepConversationView>,
  show: (shown: ConversationShown) => void,
  page: LivePage,
  { goesOn, from }: { goesOn: boolean; from: ConversationShown },
): () => void {
  let shown: ConversationShown = { ...from, goesOn };
  const put = (next: Partial<ConversationShown>): void => {
    shown = { ...shown, ...next };
    show(shown);
  };
  return keepAsking(async (stopped) => {
    try {
      const view = await ask(shown.version);
      if (stopped()) return null;
      const { version, unchanged, entries = [], startMissing = false, broken = 0, unknown = 0 } = view;
      put({ version, problem: null, goesOn, ...(unchanged ? {} : { conversation: { entries, startMissing, broken, unknown } }) });
      return goesOn ? CONVERSATION_EVERY_MS : null;
    } catch (error) {
      if (stopped()) return null;
      // Another page of the same person, or this one a moment ago: no problem to tell anybody.
      if (error instanceof ApiError && error.statusCode === 429) return CONVERSATION_SOON_MS;
      const { code, passes } = problemOf(error);
      put({ problem: code, goesOn: goesOn && passes });
      return goesOn && passes ? CONVERSATION_EVERY_MS : null;
    }
  }, page);
}

type Copy = Messages["workflows"]["runView"]["conversation"];

/** What was left out of a conversation, counted: a sentence for each kind of line that is not in it. */
export function countedText({ broken, unknown }: Pick<Conversation, "broken" | "unknown">, copy: Copy): string[] {
  return [...(broken > 0 ? [fmt(copy.broken, { count: broken })] : []), ...(unknown > 0 ? [fmt(copy.unknown, { count: unknown })] : [])];
}

/** Why there is no conversation, or no newer one, in words. */
export function problemText(problem: string, copy: Copy): string {
  return (copy.problems as Readonly<Record<string, string>>)[problem] ?? copy.problems.FAILED;
}

/**
 * The conversation the open step offers, the newest it names, and those of earlier attempts that were another one: a command that
 * looks again and again at the same conversation offers it once.
 */
export function conversationsOf(step: { nodeType: string; output: Record<string, unknown> | null }): { newest: ConversationPlace | null; others: ReadonlySet<number> } {
  const places = conversationPlaces(step);
  const newest = places.at(-1) ?? null;
  return { newest, others: new Set(places.filter((place) => place.path !== newest?.path).map((place) => place.attempt)) };
}

/**
 * The entries a box shows when new ones come. ⚠ SOMEBODY WHO SCROLLED UP IS READING: what was only added below them moves nothing,
 * but a conversation that lost its first entries would slide under their eyes. They keep it until they are back at the end.
 */
export function entriesToShow(held: Conversation | null, next: Conversation, atEnd: boolean): Conversation {
  if (held === null || atEnd) return next;
  return held.entries.length === 0 || next.entries[0]?.id === held.entries[0]?.id ? next : held;
}

/** What is drawn of an entry: its text with what would hide or turn it around shown as codes, and who it is from. */
export interface EntryView {
  id: string;
  kind: ConversationEntry["kind"];
  who: string;
  subagent: boolean;
  at: string | null;
  text: string;
  cut: boolean;
  others: number;
  tool: { name: string; input: string; line: string; result: string | null; failed: boolean; inputCut: boolean } | null;
}

export function entryView(entry: ConversationEntry, copy: Copy): EntryView {
  if (entry.kind === "gap") return { id: entry.id, kind: "gap", who: "", subagent: false, at: null, text: copy.gap, cut: false, others: 0, tool: null };
  const { id, kind, subagent, at, others } = entry;
  if (entry.kind === "tool") {
    const input = shownLines(entry.input);
    const name = entry.name === null ? copy.toolUnknown : shownLines(entry.name);
    const result = entry.result === null ? null : shownLines(entry.result);
    return { id, kind, who: copy.tool, subagent, at, others, text: "", cut: entry.resultCut, tool: { name, input, line: input.replace(/\s+/g, " ").trim(), result, failed: entry.failed, inputCut: entry.inputCut } };
  }
  const who = entry.kind === "answer" ? copy.answer : entry.program ? copy.program : copy.prompt;
  return { id, kind, who, subagent, at, others, text: shownLines(entry.text), cut: entry.cut, tool: null };
}
