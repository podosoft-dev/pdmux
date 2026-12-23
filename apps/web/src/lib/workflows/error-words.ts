import { readNotYet } from "@pdmux/core";

/** Codes that say how a run was ended by a person or by time: the state chip already says it, so no code word follows the sentence. */
const ENDING_CODES: ReadonlySet<string> = new Set(["CANCELLED", "RUN_ENDED", "START_REJECTED", "START_APPROVAL_EXPIRED", "OWNER_UNAUTHORIZED", "OWNER_AUTHORITY_REDUCED"]);

/**
 * What a person's name may not carry into a sentence, whatever is around it: controls, the marks that reorder text
 * (direction overrides, embeddings, isolates), and everything that draws nothing (zero-width space, soft hyphen,
 * the filler letters, the blank braille cell, tag characters, the invisible operators, combining grapheme joiner).
 */
const NAME_INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;
const JOINER = /^[\u200c\u200d]$/u;
const SELECTOR = /^[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]$/u;
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}\p{Extended_Pictographic}]/u;
const NAME_MAX = 80;

/**
 * A person's name as a sentence may hold it: cleaned (what draws nothing removed, white space collapsed), cut by code
 * point at `NAME_MAX`, and wrapped in a direction isolate so a right-to-left name cannot reorder the words around it.
 * A joiner is kept only between two visible characters (a family emoji, a Persian name with its half space), a
 * variation selector only after one; elsewhere they are dropped. Null when no visible character is left, so the
 * sentence that needs no name is said instead of an empty isolate.
 */
export function isolatedName(raw: string): string | null {
  const tokens = Array.from(raw.replace(NAME_INVISIBLE, "").replace(/\s+/gu, " ").trim());
  const kept: string[] = [];
  for (const [index, token] of tokens.entries()) {
    // The last character that draws something: a selector after an emoji does not hide the emoji from a joiner after it.
    const last = kept.findLast((entry) => !SELECTOR.test(entry));
    if (JOINER.test(token)) {
      const next = tokens[index + 1];
      if (last !== undefined && VISIBLE.test(last) && next !== undefined && VISIBLE.test(next)) kept.push(token);
    } else if (SELECTOR.test(token)) {
      if (kept.length > 0 && VISIBLE.test(kept.at(-1) ?? "")) kept.push(token);
    } else {
      kept.push(token);
    }
  }
  const cut = kept.slice(0, NAME_MAX);
  while (cut.length > 0 && (JOINER.test(cut.at(-1) ?? "") || cut.at(-1) === " ")) cut.pop();
  if (!cut.some((token) => VISIBLE.test(token))) return null;
  return `\u2068${cut.join("")}\u2069`;
}

/**
 * What a failed run or step says: its message first, a catalogue sentence when it has none, and the
 * code (which workflow authors branch on) after it as a detail. Never the code alone.
 *
 * A code the engine itself writes for a clean-up that was closed (`sentences`) is not one an author
 * branches on, and its message is English only: the catalogue's sentence in the reader's language
 * replaces both, with no code beside it. A code the product knows (`known`) is said by its catalogue
 * sentence instead of the server's English message, and keeps the code after it as a detail, except
 * a run's ending (`ENDING_CODES`).
 */
export function failureWords(
  failure: { message: string | null; code: string | null },
  noReason: string,
  sentences: Readonly<Record<string, string>> = {},
  known: Readonly<Record<string, string>> = {},
): { text: string; detail: string | null } {
  const code = failure.code;
  if (code && Object.hasOwn(sentences, code)) return { text: sentences[code] ?? "", detail: null };
  const kindKey = code === null ? null : unansweredKindKey(code, failure.message);
  const notYet = code === "TEMPLATE_MISSING" ? notYetWords(failure.message, known.TEMPLATE_MISSING_NOT_YET) : null;
  if (notYet !== null) return { text: notYet, detail: code };
  const sentence = kindKey !== null && Object.hasOwn(known, kindKey) ? known[kindKey] : code !== null && Object.hasOwn(known, code) ? known[code] : undefined;
  const text = code !== null && Object.hasOwn(NAMED_IN_MESSAGE, code) ? namedWords(code, failure.message, known) ?? failure.message ?? noReason : (sentence ?? (failure.message || noReason));
  const quiet = sentence !== undefined && code !== null && ENDING_CODES.has(code);
  return { text, detail: quiet ? null : code || null };
}

/**
 * A command in a repeat group that reads a step which has not run yet: `sentence` with the setting, the value and the group the
 * message names (`readNotYet` reads what the engine's own builder wrote). Null for any other message.
 */
export function notYetWords(message: string | null, sentence: string | undefined): string | null {
  const found = readNotYet(message);
  if (!found || sentence === undefined) return null;
  return sentence.replace("{setting}", () => found.setting).replace("{value}", () => found.path).replace("{group}", () => found.group);
}

/**
 * A question nobody answered (`QUESTION_UNANSWERED`) is worded by its kind, which only the engine's English message
 * names: `permission` and `plan` have sentences of their own (`QUESTION_UNANSWERED_PERMISSION`, `_PLAN`), any other
 * kind reads as a question.
 */
function unansweredKindKey(code: string, message: string | null): string | null {
  if (code !== "QUESTION_UNANSWERED") return null;
  if (/\bpermission\b/iu.test(message ?? "")) return `${code}_PERMISSION`;
  if (/\bplan\b/iu.test(message ?? "")) return `${code}_PLAN`;
  return null;
}

/**
 * The codes whose sentence names something only the message records: who cancelled (`Cancelled by <name>`, written
 * by the engine), the setting a command was refused for, and the value a condition could not read as a number (`… and "<value>" is not one`, written by
 * `compareCondition` of `@pdmux/core`, after the step's name on a run).
 */
const NAMED_IN_MESSAGE: Readonly<Record<string, { pattern: RegExp; placeholder: string }>> = {
  EXEC_INVALID: { pattern: /The command does not fit what a host takes \(([^()]+)\), so it was not sent$/u, placeholder: "{setting}" },
  CANCELLED: { pattern: /^Cancelled by ([\s\S]*)$/u, placeholder: "{name}" },
  NOT_A_NUMBER: { pattern: /compare numbers, and "([\s\S]*)" is not one$/u, placeholder: "{value}" },
};

/**
 * The kind is the code; only the name comes out of the message, because no other place records it. With no name,
 * the sentence that needs none (`<CODE>_UNNAMED`).
 */
function namedWords(code: string, message: string | null, known: Readonly<Record<string, string>>): string | null {
  const { pattern, placeholder } = NAMED_IN_MESSAGE[code] ?? { pattern: /$^/u, placeholder: "" };
  const name = isolatedName(pattern.exec(message ?? "")?.[1] ?? "");
  const sentence = name === null ? known[`${code}_UNNAMED`] : known[code];
  return sentence === undefined ? null : sentence.replace(placeholder, name ?? "");
}

/** The sentence a step's row carries beside its name: the catalogue's for an engine code, else its message. */
export function stepSaid(step: { message: string | null; code: string | null }, sentences: Readonly<Record<string, string>>, known: Readonly<Record<string, string>> = {}): string | null {
  if (step.message === null && (!step.code || (!Object.hasOwn(sentences, step.code) && !Object.hasOwn(known, step.code)))) return null;
  return failureWords(step, "", sentences, known).text;
}
