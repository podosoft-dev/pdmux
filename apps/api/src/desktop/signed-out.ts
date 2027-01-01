import { omitHostReferences } from "@pdmux/desktop-protocol";
import type { Repository } from "typeorm";
import type { LayoutRows, LayoutSets, LayoutView, PrefsView } from "../prefs/prefs.service";
import { signedOutOwner } from "../prefs/prefs.service";
import type { DesktopClient } from "./desktop-client";
import type { DesktopRecord } from "./desktop-record.entity";
import type { DesktopService } from "./desktop.service";
import { layoutHostIds } from "./workspaces";

/** What one person's desktop is to its server. `signedIn` is not "connected": a server that is away changes nothing. */
export interface DesktopAccess {
  signedIn: boolean;
  deviceId: string;
  /** A server account was connected here at least once. */
  connectedBefore: boolean;
  /** The server, account and workspace it is signed in to; empty when it is not. */
  connection: string;
  /** The account's layouts of the person signed in now or last: each person on each server has their own. */
  layouts: LayoutRows;
  /** The computer's first set is nobody's (`StoredAccounts.layoutHome`). */
  unclaimed: boolean;
  /** Moves whenever a connection starts or ends. */
  turn: number;
}

/** An app that never had a server account keeps the one set it uses: the first sign-in merges it into the account. */
export function layoutRowsOf(userId: string, { signedIn, connectedBefore, layouts }: DesktopAccess): LayoutRows {
  return signedIn || !connectedBefore ? layouts : { set: "signed-out", key: signedOutOwner(userId) };
}

const NONE: ReadonlySet<string> = new Set();

/**
 * What a desktop that is signed out of its server does not show: the server's hosts, and the
 * account's layouts that hold them. Nothing is deleted, so signing in shows the same ids again.
 *
 * ⚠ THE SYNC READS PAST IT (`DesktopService.everyHost`). A host that is only hidden must never
 * reach the server as a deleted one, and a sign-out may come while a sync is applying a record.
 */
export class SignedOutView implements LayoutSets {
  constructor(
    private readonly client: Pick<DesktopClient, "access" | "signedOutSeeded" | "noteSignedOutSeeded" | "panePlaces">,
    private readonly records: Repository<DesktopRecord>,
    private readonly service: Pick<DesktopService, "readsEveryHost">,
  ) {}

  /** The scope's rows that came from a server the desktop is signed out of now. */
  async hidden(scopeId: string): Promise<ReadonlySet<string>> {
    if (this.service.readsEveryHost()) return NONE;
    const rows = await this.records.find({ where: { scopeId, kind: "host" }, select: { hostId: true, userId: true, origin: true } });
    const people = new Map<string, DesktopAccess>();
    for (const userId of new Set(rows.map((row) => row.userId))) people.set(userId, await this.client.access(userId));
    return new Set(rows.flatMap((row) => {
      const access = people.get(row.userId)!;
      return row.hostId && !access.signedIn && row.origin !== access.deviceId ? [row.hostId] : [];
    }));
  }

  async current(userId: string): Promise<LayoutRows> { return layoutRowsOf(userId, await this.client.access(userId)); }
  async account(userId: string): Promise<LayoutRows> { return (await this.client.access(userId)).layouts; }
  async start(userId: string): Promise<LayoutRows> {
    const { unclaimed, layouts } = await this.client.access(userId);
    return unclaimed ? { set: "account", key: userId } : layouts;
  }

  seeded(userId: string): Promise<boolean> { return this.client.signedOutSeeded(userId); }
  noteSeeded(userId: string): Promise<void> { return this.client.noteSignedOutSeeded(userId); }

  async elsewhere(userId: string, layouts: readonly LayoutView[]): Promise<PrefsView["elsewhere"]> {
    const { signedIn, connection } = await this.client.access(userId);
    if (!signedIn) return undefined;
    const named = layoutHostIds(layouts.map((layout) => layout.payload.slots));
    const placeOf = await this.client.panePlaces(userId, connection);
    const rows = new Map((await this.records.find({ where: { kind: "host" }, select: { hostId: true, key: true, connectionKey: true, value: true } })).map((row) => [row.hostId, row]));
    const hosts: Array<{ id: string; name: string | null }> = [], unsure: string[] = [];
    for (const id of named) {
      const row = rows.get(id);
      const found = placeOf(id, row && { connectionKey: row.connectionKey, key: row.key, label: typeof row.value?.label === "string" ? row.value.label : null });
      if (found.place === "elsewhere") hosts.push({ id, name: found.name });
      else if (found.place === "unsure") unsure.push(id);
    }
    return { connection, hosts, ...(unsure.length > 0 ? { unsure } : {}) };
  }

  async seed(userId: string, payloads: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
    const { deviceId } = await this.client.access(userId);
    // Every server's and every workspace's: a layout belongs to the person, in all of them. A pane
    // whose host was never mapped here names it by its sync key.
    const rows = (await this.records.find({ where: { kind: "host" }, select: { hostId: true, key: true, origin: true } })).filter((row) => row.origin !== deviceId);
    const server = new Set(rows.flatMap((row) => (row.hostId ? [row.hostId, row.key] : [row.key])));
    return payloads.map((payload) => omitHostReferences(payload, server) as Record<string, unknown>);
  }
}
