/** What the Cloudflare card says when a request fails, chosen by `error.code` only. */
import type { Messages } from "#lib/i18n/messages.js";
import { errorCode } from "./api";
import { codeMessage } from "./wording";

export function cloudflareFailure(cause: unknown, t: Messages): string {
  const code = errorCode(cause);
  if (code === "CLOUDFLARE_IN_USE") return t.dash.cloudflare.error.inUse;
  if (code === "FORBIDDEN") return t.dash.error.forbidden;
  if (code === "NETWORK_ERROR") return t.dash.error.offline;
  if (code === "TEXT_NOT_STORABLE" || code === "TEXT_TOO_COMPLEX") return codeMessage(code, t);
  return t.dash.cloudflare.error.generic;
}
