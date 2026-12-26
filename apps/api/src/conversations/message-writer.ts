import type { OutgoingWriter } from "./outgoing";
import type { McpAuthorityService } from "../mcp/mcp-authority.service";
import { keyNow, type KeysNow } from "../key-permissions/key-now";
import type { KeyPermissionsService } from "../key-permissions/key-permissions.service";

/**
 * Whether the person who wrote a waiting message still has a place in the scope they wrote it in, and, where a key sent
 * it, the key is still theirs and still has `conversations:use`. A message can wait an hour, longer than either lasts.
 * Throws when it cannot be read.
 */
export async function writerStands(
  { userId, scope, keyId }: OutgoingWriter,
  { authority, permissions, ...keys }: KeysNow & { authority: Pick<McpAuthorityService, "ceilingFor">; permissions: Pick<KeyPermissionsService, "held"> },
): Promise<boolean> {
  if ((await authority.ceilingFor(userId, scope)) === null) return false;
  if (keyId === undefined) return true;
  const key = await keyNow(keyId, userId, keys);
  return key !== null && (await permissions.held(key)).some(({ name }) => name === "conversations:use");
}
