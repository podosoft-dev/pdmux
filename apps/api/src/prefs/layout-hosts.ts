import { isDesktopHostKey } from "@pdmux/core";
import type { ElsewhereAnswer } from "@pdmux/desktop-protocol";
import { In, Not, type Repository } from "typeorm";
import type { DesktopRecord } from "../desktop/desktop-record.entity";
import { layoutHostIds } from "../desktop/workspaces";
import type { Host } from "../hosts/host.entity";
import { ProductLogger } from "../logging/product-logger";

export const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * Where the hosts of a person's layouts are that the active scope does not have.
 *
 * A person's layouts hold panes of every organization they are in, and a host list is one scope's. Without
 * this a page took every other pane for one of a deleted host and saved the layout without it.
 */
export class LayoutHosts {
  private readonly logger = new ProductLogger(LayoutHosts.name);
  /** `isMember` reads the database: an organization the person just left is not theirs any more. */
  constructor(
    private readonly hosts: Repository<Host>,
    private readonly records: Repository<DesktopRecord>,
    private readonly isMember: (userId: string, organizationId: string) => Promise<boolean>,
  ) {}

  /**
   * ⚠ ONLY HOSTS OF SCOPES THE PERSON BELONGS TO NOW are named. Any other id gets the answer of an id that
   * does not exist, so a layout cannot be used to ask whether somebody else's organization has a host.
   * Where it cannot be read, every id is `unsure`: a screen keeps those panes.
   *
   * A computer of the person that is a host nowhere is named by its sync key (`DesktopService.nameSharedHosts`).
   * It is not gone, and nobody here knows where it is: `unsure`, without a look at the database.
   */
  async elsewhere(userId: string, scopeId: string, payloads: ReadonlyArray<Record<string, unknown>>): Promise<ElsewhereAnswer> {
    const named = [...layoutHostIds(payloads.map((payload) => payload.slots))];
    const ids = named.filter((id) => UUID.test(id)), unshared = named.filter((id) => isDesktopHostKey(id));
    const unsure = unshared.length > 0 ? { unsure: unshared } : {};
    if (ids.length === 0) return { hosts: [], ...unsure };
    try {
      const rows = (await this.hosts.find({ where: { id: In(ids) }, select: { id: true, label: true, organizationId: true } })).filter((row) => row.organizationId !== scopeId);
      const own = new Set([`personal:${userId}`]);
      await Promise.all([...new Set(rows.map((row) => row.organizationId))].map(async (organizationId) => {
        if (!organizationId.startsWith("personal:") && await this.isMember(userId, organizationId)) own.add(organizationId);
      }));
      const theirs = rows.filter((row) => own.has(row.organizationId));
      const names = await this.desktopNames(theirs.map((row) => row.id));
      return { hosts: theirs.map((row) => ({ id: row.id, name: names.get(row.id) ?? row.label })), ...unsure };
    } catch (error) {
      this.logger.error(`Find the hosts of a person's layouts failed: ${String(error)}`);
      return { hosts: [], unsure: [...ids, ...unshared] };
    }
  }

  /** A computer a desktop app shares has its name in the synchronized record: its row's label is a generated key. */
  private async desktopNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const records = await this.records.find({ where: { kind: "host", hostId: In(ids), origin: Not("server") }, select: { hostId: true, value: true } });
    return new Map(records.flatMap(({ hostId, value }) => (hostId && typeof value?.label === "string" ? [[hostId, value.label] as const] : [])));
  }
}
