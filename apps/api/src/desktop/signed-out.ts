import { omitHostReferences } from "@pdmux/desktop-protocol";
import type { Repository } from "typeorm";
import type { LayoutRows, LayoutSets, LayoutView, NamedPayload, PrefsView } from "../prefs/prefs.service";
import { signedOutOwner } from "../prefs/prefs.service";
import type { DesktopClient } from "./desktop-client";
import type { DesktopRecord } from "./desktop-record.entity";
import type { DesktopService } from "./desktop.service";
import { decideLayout } from "./layout-merge";
import { layoutHostIds, type panePlaces } from "./workspaces";

/** What one person's desktop is to its server. `signedIn` is not "connected": a server that is away changes nothing. */
export interface DesktopAccess {
  signedIn: boolean;
  deviceId: string;
  /** A server account was connected here at least once. */
  connectedBefore: boolean;
  /**
   * The server, account and workspace whose hosts it shows; empty when there is none: signed out, or the server
   * moved the sign-in to another workspace and the app is not connected to that one yet.
   */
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
 * Where the hosts of a layout are after the server moved the sign-in to another workspace, until the app is
 * connected to that one. ⚠ NOTHING IS GONE THEN: a pane said to be gone is dropped from the layout and saved so.
 */
const leftPlaces = (own: ReadonlySet<string>): ReturnType<typeof panePlaces> => (_hostId, row) =>
  row && !own.has(row.key) ? { place: "elsewhere", name: row.label } : { place: "unsure" };

/**
 * What a desktop that is signed out of its server does not show: the server's hosts, and the
 * account's layouts that hold them. Nothing is deleted, so signing in shows the same ids again.
 *
 * ⚠ THE SYNC READS PAST IT (`DesktopService.everyHost`). A host that is only hidden must never
 * reach the server as a deleted one, and a sign-out may come while a sync is applying a record.
 */
export class SignedOutView implements LayoutSets {
  constructor(
    private readonly client: Pick<DesktopClient, "access" | "signedOutSeeded" | "noteSignedOutSeeded" | "signedOutFrom" | "panePlaces">,
    private readonly records: Repository<DesktopRecord>,
    private readonly service: Pick<DesktopService, "readsEveryHost">,
  ) {}

  /** The scope's rows that came from a server the desktop is signed out of now, or of a workspace it was moved out of. */
  async hidden(scopeId: string): Promise<ReadonlySet<string>> {
    if (this.service.readsEveryHost()) return NONE;
    const rows = await this.records.find({ where: { scopeId, kind: "host" }, select: { hostId: true, userId: true, origin: true } });
    const people = new Map<string, DesktopAccess>();
    for (const userId of new Set(rows.map((row) => row.userId))) people.set(userId, await this.client.access(userId));
    return new Set(rows.flatMap((row) => {
      const access = people.get(row.userId)!;
      return row.hostId && !access.connection && row.origin !== access.deviceId ? [row.hostId] : [];
    }));
  }

  async current(userId: string): Promise<LayoutRows> { return layoutRowsOf(userId, await this.client.access(userId)); }
  async account(userId: string): Promise<LayoutRows> { return (await this.client.access(userId)).layouts; }
  async start(userId: string): Promise<LayoutRows> {
    const { unclaimed, layouts } = await this.client.access(userId);
    return unclaimed ? { set: "account", key: userId } : layouts;
  }

  seeded(userId: string): Promise<boolean> { return this.client.signedOutSeeded(userId); }
  noteSeeded(userId: string, from?: NamedPayload[]): Promise<void> { return this.client.noteSignedOutSeeded(userId, from); }

  /**
   * Each layout's two edits are put together as a sync does it (`decideLayout`), from what both sets had when the
   * signed-out one was started. ⚠ A state of 0.34.1 does not have that: then every pane of both is kept.
   */
  async carry(userId: string, rows: NamedPayload[], kept: NamedPayload[]): Promise<NamedPayload[]> {
    const from = await this.client.signedOutFrom(userId) ?? [];
    const bare = async (layouts: NamedPayload[]): Promise<Map<string, Record<string, unknown>>> => {
      const payloads = await this.seed(userId, layouts.map((layout) => layout.payload));
      return new Map(layouts.map(({ name }, at) => [name, { payload: payloads[at] ?? {} }]));
    };
    const [was, now] = [await bare(from), await bare(rows)];
    const there = new Map(kept.map(({ name, payload }) => [name, { payload }]));
    return [...now].flatMap(([name, mine]) => {
      const decision = decideLayout({ base: was.get(name), mine, theirs: there.get(name) ?? null, deleted: !there.has(name) });
      const value = decision.take === "merged" ? decision.value : decision.take === "mine" ? mine : null;
      return value ? [{ name, payload: value.payload as Record<string, unknown> }] : [];
    });
  }

  async elsewhere(userId: string, layouts: readonly LayoutView[]): Promise<PrefsView["elsewhere"]> {
    const { signedIn, connection, deviceId } = await this.client.access(userId);
    if (!signedIn) return undefined;
    const named = layoutHostIds(layouts.map((layout) => layout.payload.slots));
    const records = await this.records.find({ where: { kind: "host" }, select: { hostId: true, key: true, origin: true, connectionKey: true, value: true } });
    const own = new Set(records.filter((row) => row.origin === deviceId && row.value).map((row) => row.key));
    const placeOf = connection ? await this.client.panePlaces(userId, connection, own) : leftPlaces(own);
    const rows = new Map(records.map((row) => [row.hostId, row]));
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
