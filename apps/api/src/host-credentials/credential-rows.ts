import type { DataSource } from "typeorm";
import type { AuditEntry } from "../audit/audit-events";
import { Host } from "../hosts/host.entity";
import { HostCredentialStateRow } from "./host-credential.entity";

export type RowChange = Partial<Pick<HostCredentialStateRow, "state" | "code" | "appliedRevision" | "tries" | "sentRevisions" | "unknownRevision">>;

/** The state rows of a host, as whoever brings credentials there reads and writes them. Used inside `writing`. */
export class CredentialRows {
  constructor(private readonly dataSource: DataSource, private readonly audit: (entry: AuditEntry) => void, private readonly now: () => number) {}

  async scopeOf(hostId: string): Promise<string | null> {
    return (await this.dataSource.manager.findOne(Host, { where: { id: hostId }, select: { id: true, organizationId: true } }))?.organizationId ?? null;
  }

  async of(hostId: string): Promise<Map<string, HostCredentialStateRow>> {
    const rows = await this.dataSource.manager.find(HostCredentialStateRow, { where: { hostId } });
    return new Map(rows.map((row) => [row.credentialId, row]));
  }

  /** Writes what differs, and the time only when the state or its reason does: whether they did. */
  async set(row: HostCredentialStateRow, change: RowChange): Promise<boolean> {
    const differs = (Object.keys(change) as (keyof RowChange)[]).some((key) => change[key] !== row[key]);
    if (!differs) return false;
    const moved = (change.state ?? row.state) !== row.state || (change.code === undefined ? row.code : change.code) !== row.code;
    const next = { ...change, ...(moved ? { changedAt: new Date(this.now()) } : {}) };
    await this.dataSource.manager.update(HostCredentialStateRow, { hostId: row.hostId, credentialId: row.credentialId }, next);
    Object.assign(row, next);
    return moved;
  }

  async add(row: Pick<HostCredentialStateRow, "hostId" | "credentialId" | "credentialName" | "kind" | "target" | "unknownRevision">): Promise<void> {
    await this.dataSource.manager.insert(HostCredentialStateRow, { ...row, wanted: false, wantedRevision: null, appliedRevision: null, state: "withdrawing", code: null, changedAt: new Date(this.now()) });
  }

  async drop({ hostId, credentialId }: HostCredentialStateRow): Promise<void> {
    await this.dataSource.manager.delete(HostCredentialStateRow, { hostId, credentialId });
  }

  record({ hostId, credentialId, credentialName }: HostCredentialStateRow, what: Record<string, string | null>): void {
    this.audit({ action: "host-credential.state", targetType: "host-credential", targetId: credentialId, targetLabel: credentialName, metadata: { hostId, ...what } });
  }
}
