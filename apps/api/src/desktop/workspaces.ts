import { LAYOUT_SAVES_KEY } from "@pdmux/core";
import { elsewhereAnswerSchema, mapHostIds, type SyncResult } from "@pdmux/desktop-protocol";

/**
 * One person's layouts hold panes of every workspace they use, and a desktop is connected to one at
 * a time. The server stores a pane of a host outside the connected workspace by its own host id, so
 * the desktop has to know that id for its mirrors of the other workspaces, and the way back.
 */

/** What the server last said in this workspace of the hosts outside it (`ElsewhereAnswer`). */
export interface ElsewhereSaid {
  hosts: Array<{ id: string; name: string | null }>;
  unsure: string[];
  /** The server's ids its stored layouts named then: of any other id it said nothing. */
  asked: string[];
}

/** The part of a stored server account this file reads (`desktop-client.ts` keeps it). */
export interface WorkspaceAccount {
  url: string;
  userId: string;
  scopeId: string;
  /** Which person of which server this is; the same in all their workspaces, and kept when the server's address changes. */
  person: string;
  /** What the server says it is; absent from one before it said so. */
  server?: string;
  /** Absent until a sync in this connection, and from a server that does not say it. */
  elsewhere?: ElsewhereSaid;
  /** Sync key of a host -> the server's id of it, in this workspace. */
  hostIds: Record<string, string>;
  /** The server's id a host had before it was removed there and shared again -> its sync key. */
  formerIds?: Record<string, string>;
  /** The person's organizations, as the server listed them in this workspace. */
  organizations?: Array<{ id: string; name: string }>;
  /** The server's ids of this workspace's hosts that were deleted, and of the hosts of workspaces the person left. */
  removed?: string[];
  bases: Record<string, { record: { kind: string; value: Record<string, unknown> | null } }>;
}

export interface Workspaces {
  /** The person's other workspaces on the connected server: connection key -> sync key -> server host id. */
  others: ReadonlyMap<string, Readonly<Record<string, string>>>;
  /**
   * Server host ids of another server or another person that a layout on this computer may still hold.
   * ⚠ THEY NEVER LEAVE THE COMPUTER: one local profile can sign in to several accounts.
   */
  foreign: ReadonlySet<string>;
  /** Every id the server has or had for a host of the person -> its sync key, in all their workspaces (`hostKeys`). */
  keys: ReadonlyMap<string, string>;
}
export const NO_WORKSPACES: Workspaces = { others: new Map(), foreign: new Set(), keys: new Map() };

/** Every host a layout names: its panes, docks and card settings. */
export function layoutHostIds(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) layoutHostIds(item, found);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "hostId" && typeof item === "string") found.add(item);
      else if (key === "cards" && item && typeof item === "object") for (const id of Object.keys(item)) found.add(id);
      else layoutHostIds(item, found);
    }
  }
  return found;
}

function namedBy(account: WorkspaceAccount): Set<string> {
  const ids = new Set([...Object.values(account.hostIds), ...Object.keys(account.formerIds ?? {}), ...(account.removed ?? [])]);
  for (const { record } of Object.values(account.bases)) if (record.kind === "layout") layoutHostIds(record.value?.payload, ids);
  return ids;
}

const samePerson = (a: WorkspaceAccount, b: WorkspaceAccount): boolean => a.person === b.person;

/** What the connected account (`selected`) may know of the other accounts stored here. */
export function workspacesOf(accounts: Readonly<Record<string, WorkspaceAccount>>, selected: string): Workspaces {
  const here = accounts[selected];
  if (!here) return NO_WORKSPACES;
  const others = new Map<string, Record<string, string>>();
  const own = namedBy(here);
  const foreign = new Set<string>();
  for (const [key, account] of Object.entries(accounts)) {
    if (key === selected) continue;
    if (samePerson(account, here)) { others.set(key, account.hostIds); for (const id of namedBy(account)) own.add(id); }
    else for (const id of namedBy(account)) foreign.add(id);
  }
  // Two people of one workspace share its hosts.
  for (const id of own) foreign.delete(id);
  return { others, foreign, keys: hostKeys(accounts, here) };
}

/** Whether the server deleted a host the person's layouts may still name by its server id, or the person left its workspace. */
function removedFrom(accounts: Readonly<Record<string, WorkspaceAccount>>, here: WorkspaceAccount, serverId: string): boolean {
  const own = Object.values(accounts).filter((account) => samePerson(account, here));
  // A workspace the person is in again has its hosts again.
  return own.some((account) => (account.removed ?? []).includes(serverId)) && !own.some((account) => Object.values(account.hostIds).includes(serverId));
}

/** What an answer to a sync said, kept while the server is away; undefined when it said nothing that can be read. */
export function elsewhereSaid(result: SyncResult): ElsewhereSaid | undefined {
  const answer = elsewhereAnswerSchema.safeParse(result.elsewhere);
  if (!answer.success) return undefined;
  const layouts = result.records.flatMap((record) => (record.kind === "layout" && record.value ? [(record.value.payload as Record<string, unknown> | undefined)?.slots] : []));
  return { hosts: answer.data.hosts, unsure: answer.data.unsure ?? [], asked: [...layoutHostIds(layouts)] };
}

/** This computer's row of a host, where it has one. */
export interface MirrorRow { connectionKey: string; key: string; label: string | null }
/** `gone` covers every host that is the list's to name: of this workspace, and this computer's own. */
export type PanePlace = { place: "elsewhere"; name: string | null } | { place: "unsure" } | { place: "gone" };

/**
 * Where the host of a pane is that is not in the connected workspace (`selected`).
 *
 * The server's word decides. ⚠ AN ID IT WAS NOT ASKED ABOUT IS NOT GONE: a layout saved here and not synchronized
 * yet, or a server before this answer. A mirror of a workspace the person opened here is known to be there; any
 * other id is kept without a guess about where it is.
 *
 * ⚠ THIS COMPUTER IS NEVER GONE, whatever id the server had for it (`own`: the sync keys of the hosts that are this
 * app's own): its panes would be dropped, and that be synchronized as panes the person closed. The next sync names them.
 */
export function panePlaces(accounts: Readonly<Record<string, WorkspaceAccount>>, selected: string, own: ReadonlySet<string> = new Set()): (hostId: string, row?: MirrorRow) => PanePlace {
  const here = accounts[selected];
  if (!here) return () => ({ place: "gone" });
  const { others, foreign, keys } = workspacesOf(accounts, selected);
  const several = others.size > 0 || (here.organizations ?? []).length > 0;
  const said = here.elsewhere;
  const named = new Map(said?.hosts.map((host) => [host.id, host.name]));
  const unsure = new Set(said?.unsure), asked = new Set(said?.asked);
  return (hostId, row) => {
    if (!row && !named.has(hostId) && own.has(keys.get(hostId) ?? hostId)) return { place: "unsure" };
    // Of this workspace, this computer's own, of another account, or of a workspace the person left.
    if (row ? !others.has(row.connectionKey) : foreign.has(hostId)) return { place: "gone" };
    const serverId = row ? others.get(row.connectionKey)?.[row.key] : hostId;
    if (serverId === undefined) return { place: "unsure" };
    if (named.has(serverId)) return { place: "elsewhere", name: named.get(serverId) ?? row?.label ?? null };
    if (unsure.has(serverId)) return { place: "unsure" };
    if (asked.has(serverId) || removedFrom(accounts, here, serverId)) return { place: "gone" };
    if (row) return { place: "elsewhere", name: row.label };
    return { place: several ? "unsure" : "gone" };
  };
}

/** The most organizations a server names (`GET /desktop/context`): a full list may leave some out. */
const ORGANIZATIONS_LISTED = 100;

/**
 * Forgets the workspaces the person is not in any more, by the server's list of their organizations. Their hosts'
 * server ids stay with the selected account as removed ones: they still may not reach another account.
 */
export function leaveWorkspaces(accounts: Record<string, WorkspaceAccount>, selected: string, organizations: ReadonlyArray<{ id: string }>): void {
  const here = accounts[selected];
  if (!here || organizations.length >= ORGANIZATIONS_LISTED) return;
  const scopes = new Set([`personal:${here.userId}`, here.scopeId, ...organizations.map((organization) => organization.id)]);
  for (const [key, account] of Object.entries(accounts)) {
    if (!samePerson(account, here) || scopes.has(account.scopeId)) continue;
    here.removed = [...new Set([...(here.removed ?? []), ...(account.removed ?? []), ...Object.values(account.hostIds)])];
    delete accounts[key];
  }
}

/** What `account` knows once its hosts are `hostIds`: a layout stored here may still name one by the id it had. */
export function formerIds(account: WorkspaceAccount, hostIds: Readonly<Record<string, string>>): Record<string, string> {
  return { ...account.formerIds, ...Object.fromEntries(Object.entries(account.hostIds).flatMap(([key, id]) => (hostIds[key] && hostIds[key] !== id ? [[id, key]] : []))) };
}

/** The server's id of a host, also one it had before -> its sync key, in every workspace of the person of `here`. */
export function hostKeys(accounts: Readonly<Record<string, WorkspaceAccount>>, here: WorkspaceAccount): ReadonlyMap<string, string> {
  return new Map(Object.values(accounts).filter((account) => samePerson(account, here)).flatMap(({ hostIds, formerIds: before = {} }) => [...Object.entries(before), ...Object.entries(hostIds).map(([key, id]) => [id, key] as const)]));
}

/**
 * A layout record's value as it reads in every workspace: each host by its sync key (`keys`), and without the
 * list of saves, which only the server keeps (`LAYOUT_SAVES_KEY`).
 *
 * ⚠ TWO STORED LAYOUTS ARE COMPARED BY THIS, NEVER AS THEY ARE. One pane is a sync key in its own
 * workspace and a server id in the others, and this computer's own host is a different row of the
 * server in each. Compared as they are, every switch read as an edit made on the desktop.
 */
export function commonForm(value: Record<string, unknown> | null, keys: ReadonlyMap<string, string>): Record<string, unknown> | null {
  if (!value) return null;
  const payload = { ...(value.payload as Record<string, unknown>) };
  delete payload[LAYOUT_SAVES_KEY];
  return { ...value, payload: mapHostIds(payload, keys) };
}
