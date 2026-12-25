import { describe, expect, it } from "bun:test";
import { auditPageForKey } from "./audit-for-keys";
import type { AuditLogQuery, AuditLogView } from "./audit.service";

/** The shapes a stored credential has in the audit log, and the filter that could be asked for its name. */

const row = (id: string, more: Partial<AuditLogView>): AuditLogView => ({ id, action: "x.y", createdAt: "2026-01-01T00:00:00.000Z", ...more });
/** A log that answers one row at a time, filtered as the real one is. */
function log(rows: AuditLogView[]) {
  return {
    list: async ({ cursor, target }: AuditLogQuery = {}) => {
      const found = rows.filter((one) => !target || one.targetLabel === target);
      const at = Number(cursor ?? 0);
      return { entries: found.slice(at, at + 1), nextCursor: at + 1 < found.length ? String(at + 1) : null };
    },
  };
}
const shown = async (entry: AuditLogView, names = false): Promise<AuditLogView | undefined> => (await auditPageForKey(log([entry]), {}, names)).entries[0];

describe("the audit log for a key that may not know the stored credentials", () => {
  const stored = row("1", { targetType: "host-credential", targetId: "c-1", targetLabel: "deploy", metadata: { kind: "env", target: "DEPLOY_TOKEN", hosts: ["h-1"] } });
  const moved = row("2", { targetType: "host", targetLabel: "box", metadata: { tags: { before: [], after: ["a"] }, credentials: [{ change: "receives", hostId: "h-1", name: "deploy" }] } });
  const left = row("3", { targetType: "host", targetId: "h-1", metadata: { credentials: ["deploy", "other"] } });

  it("[TC-PDMCP-494] leaves the name out of every shape of entry, and only that", async () => {
    expect(await shown(stored)).toEqual({ ...stored, targetLabel: null, metadata: { kind: "env", hosts: ["h-1"] } });
    expect(await shown(moved)).toEqual({ ...moved, metadata: { tags: { before: [], after: ["a"] }, credentials: [{ change: "receives", hostId: "h-1" }] } });
    expect(await shown(left)).toEqual({ ...left, metadata: { credentials: 2 } });
    for (const entry of [stored, moved, left]) expect(await shown(entry, true)).toEqual(entry);
    const plain = row("4", { targetType: "host", metadata: null });
    expect(await shown(plain)).toEqual(plain);
  });

  it("[TC-PDMCP-525] leaves the names out wherever an entry keeps them, a removed host's among them, and keeps the rest", async () => {
    const pruned = row("6", { action: "host.prune", targetType: "host", targetId: "h-1", targetLabel: "box", metadata: { organizationId: "o-1", reason: "stale", retentionDays: 30, credentialsLeft: ["deploy", "other"] } });
    expect(await shown(pruned)).toEqual({ ...pruned, metadata: { ...pruned.metadata, credentialsLeft: 2 } });
    expect(await shown(pruned, true)).toEqual(pruned);

    // Names nobody writes today, for the next one who does.
    const next = row("7", { targetType: "host", metadata: {
      credentialName: "deploy", CredentialNames: ["deploy"], credentialId: "c-1", credentialCount: 3, credential: { id: "c-1", name: "deploy", label: "deploy", target: "DEPLOY_TOKEN" },
      hosts: [{ name: "box", lostCredentials: [{ id: "c-1", name: "deploy" }] }], permission: { name: "hosts:credentials" },
    } });
    expect(await shown(next)).toEqual({ ...next, metadata: {
      CredentialNames: 1, credentialId: "c-1", credentialCount: 3, credential: { id: "c-1" },
      hosts: [{ name: "box", lostCredentials: [{ id: "c-1" }] }], permission: { name: "hosts:credentials" },
    } });
  });

  it("[TC-PDMCP-494] does not confirm a name that is asked for, and still finds something else of that name", async () => {
    const other = row("5", { targetType: "host", targetLabel: "deploy" });
    expect(await auditPageForKey(log([stored, stored]), { target: "deploy" }, false)).toEqual({ entries: [], nextCursor: null });
    expect(await auditPageForKey(log([stored, stored, other]), { target: "deploy" }, false)).toEqual({ entries: [other], nextCursor: null });
    expect((await auditPageForKey(log([stored, stored]), { target: "deploy" }, true)).entries).toEqual([stored]);
  });
});
