import { identityFromRecord, recordUsable, type ApiKeyIdentity, type ApiKeyRecord } from "../auth/api-key-policy";

/** How a key is looked at outside a request, where nothing has verified it. */
export interface KeysNow {
  /** Whether personal API keys are turned on at all. */
  keysOn(): Promise<boolean>;
  find(keyId: string): Promise<ApiKeyRecord | null>;
  now?: () => number;
}

/** This person's key as it is now; null when it was deleted, turned off or has run out. Throws when it cannot be read. */
export async function keyNow(keyId: string, userId: string | null, { keysOn, find, now = Date.now }: KeysNow): Promise<ApiKeyIdentity | null> {
  const record = (await keysOn()) ? await find(keyId) : null;
  const key = record && recordUsable(record, new Date(now())) ? identityFromRecord(record) : null;
  return key?.userId === userId ? key : null;
}
