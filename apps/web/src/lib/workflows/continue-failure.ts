/**
 * Why a continue was refused, said inside its own dialog next to the button that asked (a toast
 * there covers that button on a tablet). A refusal because another run works on the same issue
 * names the issue and links to that run, so the person can see what to wait for.
 */
import { ApiError } from "@podosoft/podokit-api-client";
import { cutText } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { workflowError } from "./wording";

type Copy = Messages["workflows"];

export interface ContinueFailure {
  text: string;
  /** The run that holds the issue, when the refusal names it: the dialog links to it. */
  runId: string | null;
}

/** An issue key is text from a tracker: drawn as text, without what would hide or reorder it, and bounded. */
const SUBJECT_MAX = 120;
const UNSHOWN = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/** A run id as the API makes them; anything else is not put into an address. */
export const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function subjectText(value: unknown): string {
  if (typeof value !== "string") return "";
  const clean = value.replace(UNSHOWN, "").replace(LONE_SURROGATE, "").trim();
  return Array.from(clean).length > SUBJECT_MAX ? `${cutText(clean, SUBJECT_MAX)}…` : clean;
}

export function continueFailureWords(cause: unknown, copy: Copy): ContinueFailure {
  if (!(cause instanceof ApiError) || cause.code !== "CONTINUE_SUBJECT_HELD") return { text: workflowError(cause, copy), runId: null };
  const details: unknown = cause.details;
  const record = typeof details === "object" && details !== null ? (details as Record<string, unknown>) : {};
  const subject = subjectText(record.subject);
  const runId = typeof record.runId === "string" && RUN_ID.test(record.runId) ? record.runId : null;
  return { text: subject ? fmt(copy.runView.continueHeld, { subject }) : copy.errors.CONTINUE_SUBJECT_HELD, runId };
}
