/** Codes that say how a run was ended by a person or by time: the state chip already says it, so no code word follows the sentence. */
const ENDING_CODES: ReadonlySet<string> = new Set(["CANCELLED", "RUN_ENDED", "START_REJECTED", "START_APPROVAL_EXPIRED"]);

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
  const sentence = code !== null && Object.hasOwn(known, code) ? known[code] : undefined;
  // "Cancelled by <name>": the name is the person's, the rest is the catalogue's.
  const who = /^Cancelled by ([\s\S]+)$/.exec(failure.message ?? "")?.[1] ?? "";
  const text = sentence?.replace("{name}", who) ?? (failure.message || noReason);
  const quiet = sentence !== undefined && code !== null && ENDING_CODES.has(code);
  return { text, detail: quiet ? null : code || null };
}

/** The sentence a step's row carries beside its name: the catalogue's for an engine code, else its message. */
export function stepSaid(step: { message: string | null; code: string | null }, sentences: Readonly<Record<string, string>>): string | null {
  return (step.code ? sentences[step.code] : undefined) ?? step.message ?? null;
}
