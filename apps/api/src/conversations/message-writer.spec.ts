import { describe, expect, it } from "bun:test";

import type { ApiKeyRecord } from "../auth/api-key-policy";
import type { HeldPermission } from "../key-permissions/key-permissions.service";
import { writerStands } from "./message-writer";

const key: ApiKeyRecord = { id: "key-1", referenceId: "pat", enabled: true, permissions: { access: ["write"] } };
const use = { id: "p", name: "conversations:use", expiresAt: new Date() } as HeldPermission;

describe("[TC-PDCOORD-347] who wrote a waiting message", () => {
  /** What is answered for `pat`, through a key or signed in, with one thing changed. */
  const stands = (keyId: string | undefined, { place = true, record = key as ApiKeyRecord | null, held = [use], keysOn = true } = {}): Promise<boolean> =>
    writerStands({ userId: "pat", scope: "org-a", ...(keyId ? { keyId } : {}) }, {
      authority: { ceilingFor: async () => (place ? "operate" : null) }, permissions: { held: async () => held }, keysOn: async () => keysOn, find: async () => record,
    });

  it("[TC-PDCOORD-347] must still have a place in the scope, and the key must be theirs, usable and allowed to chat", async () => {
    expect([await stands(undefined), await stands("key-1")]).toEqual([true, true]);
    expect([await stands(undefined, { place: false }), await stands("key-1", { place: false })]).toEqual([false, false]);
    const other = { ...use, name: "runs:override" } as HeldPermission;
    for (const lost of [{ record: null }, { record: { ...key, enabled: false } }, { record: { ...key, referenceId: "sam" } }, { held: [] }, { held: [other] }, { keysOn: false }]) {
      expect([lost, await stands("key-1", lost)]).toEqual([lost, false]);
    }
    // Signed in, no key's end is theirs.
    expect(await stands(undefined, { record: null, keysOn: false })).toBe(true);
  });
});
