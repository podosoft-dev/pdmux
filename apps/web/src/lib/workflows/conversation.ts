/**
 * The conversation a step's AI had, for the open step of the run page. It is read from the host when a person asks for it and is
 * kept nowhere but in the page that shows it.
 */
import { conversationPlaces, type Conversation, type ConversationEntry, type ConversationPart, type ConversationPlace } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";

import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { keepAsking, type LivePage } from "./live-output";
import { shownLines } from "./run-model";

/** `GET /workflows/runs/:runId/steps/:stepId/conversation`. */
export interface StepConversationView extends Partial<ConversationPart> {
  version: string;
  unchanged?: true;
}

/**
 * How the page asks for one: the step, an earlier attempt by its number or null, and the version it has. With `before` it asks for the
 * part that ends where one it has begins, and for no version.
 */
export type AskConversation = (stepId: string, attempt: number | null, since: string | null, before?: number) => Promise<StepConversationView>;

export interface ConversationShown {
  /** Its newest part, as it was read last; null before the first answer. */
  conversation: ConversationPart | null;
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

const partOf = ({ entries = [], startMissing = false, broken = 0, unknown = 0, from = 0 }: StepConversationView): ConversationPart => ({ entries, startMissing, broken, unknown, from });
/** Another page of the same person, or this one a moment ago: no problem to tell anybody. */
const cameTooSoon = (error: unknown): boolean => error instanceof ApiError && error.statusCode === 429;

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
      put({ version: view.version, problem: null, goesOn, ...(view.unchanged ? {} : { conversation: partOf(view) }) });
      return goesOn ? CONVERSATION_EVERY_MS : null;
    } catch (error) {
      if (stopped()) return null;
      if (cameTooSoon(error)) return CONVERSATION_SOON_MS;
      const { code, passes } = problemOf(error);
      put({ problem: code, goesOn: goesOn && passes });
      return goesOn && passes ? CONVERSATION_EVERY_MS : null;
    }
  }, page);
}

/** The server's word for a file that is not the one the parts before were read from. */
export const CONVERSATION_CHANGED = "CONVERSATION_CHANGED";

/**
 * Asks once for an earlier part, and again after a moment where the server says it was too soon. Null when nobody waits for it any
 * more; a problem in the server's code where there is none to show.
 */
export async function earlierPart(ask: () => Promise<StepConversationView>, stopped: () => boolean): Promise<ConversationPart | { problem: string } | null> {
  while (!stopped()) {
    try {
      const view = await ask();
      return stopped() ? null : partOf(view);
    } catch (error) {
      if (stopped()) return null;
      if (!cameTooSoon(error)) return { problem: problemOf(error).code };
      await new Promise((done) => setTimeout(done, CONVERSATION_SOON_MS));
    }
  }
  return null;
}

type Copy = Messages["workflows"]["runView"]["conversation"];

/** What was left out of a conversation, counted: a sentence for each kind of line that is not in it. */
export function countedText({ broken, unknown }: Pick<Conversation, "broken" | "unknown">, copy: Copy): string[] {
  return [...(broken > 0 ? [fmt(copy.broken, { count: broken })] : []), ...(unknown > 0 ? [fmt(copy.unknown, { count: unknown })] : [])];
}

/** What came of asking for an earlier part, in words: how many entries it had, whether it was the first one, or why there is none. */
export function earlierText(came: { added: number } | { problem: string } | null, fromStart: boolean, copy: Copy): string {
  if (came === null) return "";
  if ("problem" in came) return problemText(came.problem, copy);
  const added = came.added > 0 ? fmt(copy.earlierAdded, { count: came.added }) : copy.earlierNone;
  return fromStart ? `${added} ${copy.fromStart}` : added;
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
  if (entry.kind === "gap") return { id: entry.id, kind: "gap", who: "", subagent: false, at: null, text: entry.longLine ? copy.longLine : copy.gap, cut: false, others: 0, tool: null };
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
