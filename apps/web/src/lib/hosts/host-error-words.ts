/** What the host page says when a request it made fails, chosen by `error.code` only. */
import { errorCode } from "#lib/dashboard/api.js";
import { causeMessage } from "#lib/dashboard/wording.js";
import type { Messages } from "#lib/i18n/messages.js";

export function hostErrorMessage(cause: unknown, t: Messages): string {
  if (errorCode(cause) === "HOST_SERVICE_NOT_FOUND") return t.dash.error.notFound;
  return causeMessage(cause, t);
}
