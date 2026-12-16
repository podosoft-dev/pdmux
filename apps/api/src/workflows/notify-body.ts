import { cutText } from "../common/text-cut";

/** The most of a sent notification's body a step keeps: the same as a dry run's `wouldSend` and an HTTP step's text. */
export const NOTIFY_BODY_KEPT = 16 * 1024;

/**
 * What a notify step that sent keeps of its body, so a run's page shows it whole where a chat service cut it short.
 * `truncated` is there only when the kept text is cut; a step with no message keeps nothing, as before.
 *
 * ⚠ THE BODY STAYS IN THE STEP'S OUTPUT. Output is what a read-tier key never sees and what no audit entry or log line
 * carries (`run-redaction.ts`); a body can hold text from an issue or a command, so it goes nowhere else.
 */
export function sentBody(message: string): { message?: string; truncated?: true } {
  if (message === "") return {};
  const kept = cutText(message, NOTIFY_BODY_KEPT);
  return kept.truncated ? { message: kept.text, truncated: true } : { message: kept.text };
}
