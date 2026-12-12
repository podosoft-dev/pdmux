/**
 * What a failed run or step says: its message first, a catalogue sentence when it has none, and the
 * code (which workflow authors branch on) after it as a detail. Never the code alone.
 */
export function failureWords(
  failure: { message: string | null; code: string | null },
  noReason: string,
): { text: string; detail: string | null } {
  return { text: failure.message || noReason, detail: failure.code || null };
}
