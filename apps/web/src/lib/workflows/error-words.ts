/**
 * What a failed run or step says: its message first, a catalogue sentence when it has none, and the
 * code (which workflow authors branch on) after it as a detail. Never the code alone.
 *
 * A code the engine itself writes for a clean-up that was closed (`sentences`) is not one an author
 * branches on, and its message is English only: the catalogue's sentence in the reader's language
 * replaces both, with no code beside it.
 */
export function failureWords(
  failure: { message: string | null; code: string | null },
  noReason: string,
  sentences: Readonly<Record<string, string>> = {},
): { text: string; detail: string | null } {
  const sentence = failure.code ? sentences[failure.code] : undefined;
  if (sentence) return { text: sentence, detail: null };
  return { text: failure.message || noReason, detail: failure.code || null };
}

/** The sentence a step's row carries beside its name: the catalogue's for an engine code, else its message. */
export function stepSaid(step: { message: string | null; code: string | null }, sentences: Readonly<Record<string, string>>): string | null {
  return (step.code ? sentences[step.code] : undefined) ?? step.message ?? null;
}
