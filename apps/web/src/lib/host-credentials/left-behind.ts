import { toast } from "svelte-sonner";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

/** After a host was deleted: names the credentials it did not give up in time. It stays until it is closed. */
export function sayLeftBehind(names: readonly string[], t: Messages): void {
  if (names.length > 0) toast.warning(fmt(t.hostCredentials.hostDelete.left, { names: names.join(", ") }), { duration: Number.POSITIVE_INFINITY });
}
