import type { SignInCaller } from "../fleet/credential-grant";
import type { SignInKeyGone } from "../host-credentials/device-sign-ins";
import { keyNow, type KeysNow } from "./key-now";
import type { KeyPermissionsService } from "./key-permissions.service";

/**
 * Whether the key that started a sign-in may still do so: what the doors ask (`KeyPermissionsService.held`), and the key
 * itself, which no request verifies here. A permission that was given anew meanwhile counts. Throws when it cannot be read.
 */
export async function signInKeyGone({ userId, key }: SignInCaller, { permissions, ...keys }: KeysNow & { permissions: Pick<KeyPermissionsService, "held"> }): Promise<SignInKeyGone | null> {
  if (!key) return null;
  const now = await keyNow(key.id, userId, keys);
  if (!now) return "KEY_GONE";
  return (await permissions.held(now)).some(({ name }) => name === key.used.name) ? null : "KEY_PERMISSION_GONE";
}
