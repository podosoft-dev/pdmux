import { createHmac } from "node:crypto";
import { authSecret } from "../auth/auth-environment";
import type { KeyBackedSession } from "../auth/key-surface";

/**
 * What this server calls itself to a desktop one person is signed in to (`GET /desktop/context`), so that the
 * desktop knows it again at another address, and knows another server at this one.
 *
 * Made from the authentication secret: every server already has one of its own and keeps it through a move, an
 * update and a restore, and a copy made for tests should have another. ⚠ A NEW SECRET IS A NEW SERVER for the
 * desktops, AND SO IS ANY CHANGE OF THE TEXT BELOW: they start with the layouts the server has.
 *
 * The person's id is in it, so only their own sessions see their value. ⚠ IT IS A CLAIM, NOT A PROOF: whoever saw the
 * value can say it too. Undefined, as from a server before it: for an API key, and where the secret is not one of
 * this server's own (none set, or the placeholder of the example file), because then every such server has the same.
 */
export function serverIdentity(session: KeyBackedSession & { user: { id: string } }): string | undefined {
  const own = process.env.BETTER_AUTH_SECRET?.trim();
  if (session.apiKey || !own || own.startsWith("change-me-")) return undefined;
  // JSON keeps the parts apart whatever is in them.
  return createHmac("sha256", authSecret()).update(JSON.stringify(["pdmux.desktop.server-identity", 1, session.user.id])).digest("hex");
}
