import { toast } from "svelte-sonner";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { workflowsApi } from "./api";
import { answeredBy, workflowError } from "./wording";

/**
 * Answer an approval with one of its options, the way the approval card does: the answer is the
 * decision (no second confirmation), success and failure are toasts, and an approval somebody else
 * answered first is gone either way. Returns whether the approval left the list.
 *
 * The home page's inline answers use it (2026-12 redesign); `approval-card.svelte` keeps its own
 * copy of the same steps until the workflow screens move to this.
 */
export async function answerApproval(stepId: string, option: { id: string; label: string }, copy: Messages["workflows"], locale: string): Promise<boolean> {
  try {
    await workflowsApi.decide(stepId, option.id);
    toast.success(fmt(copy.approval.answered, { option: option.label }));
    return true;
  } catch (cause) {
    toast.error(workflowError(cause, copy, locale));
    return answeredBy(cause, locale) !== null;
  }
}
