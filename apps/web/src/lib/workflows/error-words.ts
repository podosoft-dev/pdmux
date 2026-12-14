/**
 * What a failed run or step says: its message first, a catalogue sentence when it has none, and the
 * code (which workflow authors branch on) after it as a detail. Never the code alone.
 *
 * A code the engine itself writes for a clean-up that was closed (`sentences`) is not one an author
 * branches on, and its message is English only: the catalogue's sentence in the reader's language
 * replaces both, with no code beside it. A code the product knows (`known`) is said by its catalogue
 * sentence instead of the server's English message, and keeps the code after it as a detail.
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
  return { text: sentence ?? (failure.message || noReason), detail: code || null };
}

/** The sentence a step's row carries beside its name: the catalogue's for an engine code, else its message. */
export function stepSaid(step: { message: string | null; code: string | null }, sentences: Readonly<Record<string, string>>): string | null {
  return (step.code ? sentences[step.code] : undefined) ?? step.message ?? null;
}
