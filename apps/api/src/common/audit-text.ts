import { recordAudit as recordEntry, recordAuditLater as recordEntryLater, type AuditEntry } from "../audit/audit-events";
import type { AuditService } from "../audit/audit.service";
import { wellFormed, wellFormedDeep } from "./text-cut";

/**
 * ⚠ THE ONE WAY APP CODE HANDS TEXT TO THE AUDIT LOG. An entry carries names and labels that came from a host, a
 * tracker or an agent. PostgreSQL refuses a NUL in text and a lone surrogate in `jsonb`, and the audit writer
 * swallows the failure (an audit write must never break a request), so one such character used to cost the
 * whole entry without a word. Every field is made well-formed here. `audit-text-guard.spec.ts` fails when app
 * code reaches the audit log any other way.
 */
export function wellFormedAuditEntry(entry: AuditEntry): AuditEntry {
  const text = (value: string | null | undefined): string | null | undefined => (value === undefined || value === null ? value : wellFormed(value));
  return {
    ...entry,
    action: wellFormed(entry.action),
    actorId: text(entry.actorId),
    actorName: text(entry.actorName),
    actorEmail: text(entry.actorEmail),
    targetType: text(entry.targetType),
    targetId: text(entry.targetId),
    targetLabel: text(entry.targetLabel),
    ip: text(entry.ip),
    metadata: entry.metadata === undefined || entry.metadata === null ? entry.metadata : wellFormedDeep(entry.metadata),
  };
}

/** `recordAudit` of the audit module, with every field made well-formed. */
export function recordAudit(entry: AuditEntry): Promise<void> {
  return recordEntry(wellFormedAuditEntry(entry));
}

/** `recordAuditLater` of the audit module, with every field made well-formed. */
export function recordAuditLater(entry: AuditEntry): void {
  recordEntryLater(wellFormedAuditEntry(entry));
}

/**
 * The audit service as app code gets it: `record` and `recordLater` take well-formed entries. `recordRequest`
 * builds its entry and records it through `this`, so it passes through here too (the receiver is the proxy).
 */
export function guardedAudit(inner: AuditService): AuditService {
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === "record") return (entry: AuditEntry): Promise<void> => target.record.call(receiver, wellFormedAuditEntry(entry));
      if (property === "recordLater") return (entry: AuditEntry): void => target.recordLater.call(receiver, wellFormedAuditEntry(entry));
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(receiver) : value;
    },
  });
}
