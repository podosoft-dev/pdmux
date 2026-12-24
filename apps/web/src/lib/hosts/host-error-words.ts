/** What the host page says when a request it made fails, chosen by `error.code` only. */
import { errorCode } from "#lib/dashboard/api.js";
import { causeMessage } from "#lib/dashboard/wording.js";
import type { Messages } from "#lib/i18n/messages.js";

export function hostErrorMessage(cause: unknown, t: Messages): string {
  const code = errorCode(cause);
  if (code === "HOST_SERVICE_NOT_FOUND") return t.dash.error.notFound;
  if (code === "EXPOSURE_HOSTNAME_TAKEN") return t.dash.cloudflare.error.hostnameTaken;
  return causeMessage(cause, t);
}

/** Why a host could not be handed to another account. */
export function moveErrorMessage(cause: unknown, t: Messages): string {
  const code = errorCode(cause);
  if (code === "HOST_EXTERNAL_ACCESS_ACTIVE") return t.dash.hosts.moveExternalAccess;
  // Here both speak of what has to be done first, not of who may do it.
  if (code === "HOST_HOLDS_CREDENTIALS") return t.hostCredentials.moveHolds;
  if (code === "TAG_GRANTS_CREDENTIALS") return t.hostCredentials.moveTag;
  return causeMessage(cause, t);
}
