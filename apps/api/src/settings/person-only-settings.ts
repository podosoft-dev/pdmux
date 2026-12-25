import { AppException } from "../common/app-exception";
import type { APP_FLAG_DEFAULTS } from "./app-flags";

/**
 * Which settings a signed-in person changes and no key does, over REST (`auth/key-limits.ts`) and MCP
 * (`mcp/fleet-gateway.ts`, `mcp/server-admin-tools.ts`) alike. ⚠ ONE LIST FOR BOTH, so neither accepts what the
 * other refuses.
 */

/** Sign-up is a sign-in setting: opening it lets anybody make an account, which a person decides. */
const PERSON_ONLY_SITE_SETTINGS: readonly string[] = ["allowSignup"];

/** Throws when a key asked to change one of them; nothing of the request may be saved then. */
export function assertKeySiteSettings(settings: Readonly<Record<string, string>>): void {
  const refused = PERSON_ONLY_SITE_SETTINGS.filter((name) => Object.hasOwn(settings, name));
  if (refused.length > 0) {
    throw new AppException("SITE_SETTING_PERSON_ONLY", `${refused.join(", ")} is changed by a person on the admin Settings page`, 400);
  }
}

/** The switches of `KEY_FLAGS` that a key only reads, and why. */
export const LOCKED_FLAGS: Readonly<Record<string, string>> = {
  mcpEnabled: "Turning it off closes the channel this call came in on; only a person on the admin Settings page changes it.",
};

/**
 * The application switches a key may know of, named one by one: a switch added to `APP_FLAG_DEFAULTS` stays out until
 * it is chosen here, and so do all of PodoKit's authentication switches. `teamSharing` is out on purpose: turning it
 * on lets team members reach hosts, terminals and workflows they do not own, which a person decides on the admin
 * Settings page, not a token.
 */
export const KEY_FLAGS = ["mcpEnabled", "automationEnabled", "workflowsEnabled"] as const satisfies readonly (keyof typeof APP_FLAG_DEFAULTS)[];

/** The switches a key may change. */
export function settableFlags(): string[] {
  return KEY_FLAGS.filter((name) => !Object.hasOwn(LOCKED_FLAGS, name));
}
