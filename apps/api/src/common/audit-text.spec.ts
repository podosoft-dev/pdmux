import { describe, expect, it } from "bun:test";
import type { AuditEntry } from "../audit/audit-events";
import type { AuditService } from "../audit/audit.service";
import { guardedAudit, wellFormedAuditEntry } from "./audit-text";

const BAD = "a\u0000b\ud800c";
const CLEAN = "a\ufffdb\ufffdc";

describe("[TC-PDFLOW-586] an audit entry from app code is made well-formed, in every field, before it is written", () => {
  it("cleans each text field and the metadata, and leaves the rest alone", () => {
    const entry = wellFormedAuditEntry({
      action: `x.${BAD}`, actorId: BAD, actorName: BAD, actorEmail: BAD, targetType: BAD, targetId: BAD, targetLabel: BAD, ip: BAD,
      metadata: { note: BAD, deep: { list: [BAD] }, count: 3 },
    });
    for (const field of [entry.actorId, entry.actorName, entry.actorEmail, entry.targetType, entry.targetId, entry.targetLabel, entry.ip]) expect(field).toBe(CLEAN);
    expect(entry.action).toBe(`x.${CLEAN}`);
    expect(entry.metadata).toEqual({ note: CLEAN, deep: { list: [CLEAN] }, count: 3 });
    expect(wellFormedAuditEntry({ action: "a", actorId: null, metadata: null })).toEqual({ action: "a", actorId: null, metadata: null, actorName: undefined, actorEmail: undefined, targetType: undefined, targetId: undefined, targetLabel: undefined, ip: undefined });
  });

  it("guards record, recordLater and the entry recordRequest builds, whatever the route", async () => {
    const written: AuditEntry[] = [];
    class Fake {
      async record(entry: AuditEntry): Promise<void> { written.push(entry); }
      recordLater(entry: AuditEntry): void { written.push(entry); }
      // Builds an entry and records it through `this`, as the real service does.
      async recordRequest(action: string, label: string): Promise<void> { await this.record({ action, actorName: label }); }
      name = "fake";
    }
    const service = guardedAudit(new Fake() as unknown as AuditService);
    await service.record({ action: "a", targetLabel: BAD });
    service.recordLater({ action: "b", metadata: { x: BAD } });
    await (service as unknown as Fake).recordRequest("c", BAD);
    expect(written.map((entry) => entry.targetLabel ?? entry.actorName ?? (entry.metadata as { x: string }).x)).toEqual([CLEAN, CLEAN, CLEAN]);
    expect((service as unknown as Fake).name).toBe("fake");
  });
});
