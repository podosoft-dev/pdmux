import { canonical, omitHostReferences } from "@pdmux/desktop-protocol";
import { recordHash } from "./desktop.service";
import { commonForm, hostKeys, layoutHostIds, type WorkspaceAccount } from "./workspaces";

/** What the server says of itself and of the session (`GET /desktop/context`), at the address it was asked at. */
export interface ServerContext { origin: string; userId: string; scopeId: string; server?: string }

/** A person's layouts as the last sync left them on both sides: record key -> the record's value in `commonForm`. */
export type SyncedLayouts = Record<string, Record<string, unknown>>;

/** The part of the stored connections this file keeps (`ClientState` in `desktop-client.ts`). */
export interface StoredAccounts<Account extends WorkspaceAccount> {
  deviceId: string;
  selected: string;
  accounts: Record<string, Account>;
  /**
   * Whose layouts the computer's first set is (`WorkspaceAccount.person`): the one there was before every person
   * had their own. `null`: an update could not tell, so it is nobody's, and the signed-out layouts start from it. Absent until a server is connected.
   */
  layoutHome?: string | null;
  /** The person whose first synchronization is still to come: until then the first set is what this computer had without a server. */
  layoutStart?: string;
  /** Person -> what both sides held. ⚠ PER PERSON, NOT PER WORKSPACE as `bases` are: a layout is stored once on each side. */
  layoutSets?: Record<string, SyncedLayouts>;
  /**
   * Person -> record key -> an edit whose answer did not come yet: the value sent (`sent`), the one stored here
   * then (`mine`), and its name (`editName`; absent from 0.34.1). The server may have it, and a pane merged into it
   * once more would be there twice.
   */
  layoutPending?: Record<string, Record<string, { sent: Record<string, unknown>; mine: Record<string, unknown>; edit?: string }>>;
}

/** A layout of the computer's first set: record key, and the value in `commonForm`. */
export type StoredLayout = readonly [key: string, value: Record<string, unknown>];

const personAt = (url: string, userId: string): string => recordHash([url, userId]);
const layoutBases = (account: WorkspaceAccount): StoredLayout[] =>
  Object.entries(account.bases).flatMap(([key, { record }]) => (record.kind === "layout" && record.value ? [[key, record.value] as const] : []));
const synced = (account: WorkspaceAccount): boolean => layoutBases(account).length > 0;

/** Whether an app from before every person had their own layouts (0.34.0 and before) wrote this state, or a part of it. */
export function outdated(state: StoredAccounts<WorkspaceAccount>): boolean {
  return !state.layoutSets || Object.values(state.accounts).some((account) => !account.person);
}

/**
 * Who each account without a person is. An address whose synchronization never got as far as the layouts is where
 * the server moved to, when this user id synchronized at exactly one other address: user ids are random, and that
 * app could not synchronize at a server's second address.
 */
function namePeople(accounts: readonly WorkspaceAccount[]): void {
  const unnamed = accounts.filter((account) => !account.person);
  for (const account of unnamed) {
    const mine = accounts.filter((other) => other.userId === account.userId);
    const here = mine.filter((other) => other.url === account.url);
    const before = new Set(mine.filter(synced).map((other) => other.url));
    const url = !here.some(synced) && before.size === 1 ? [...before][0]! : account.url;
    account.person = mine.find((other) => other.url === url && other.person)?.person ?? personAt(url, account.userId);
  }
}

/** What can be recognized in layouts: each by its name, as a whole, and by each of its panes. */
function traits(layouts: readonly StoredLayout[]): Set<string> {
  return new Set(layouts.flatMap(([key, value]) => {
    const { slots } = (value.payload ?? {}) as { slots?: unknown };
    return [key, canonical([key, value]), ...(Array.isArray(slots) ? slots.filter(Boolean).map((slot) => canonical([key, slot])) : [])];
  }));
}

/** A layout as 0.34.0 sent it: without the panes and card settings of other computers, but those the connection has (`known`). */
function withoutMirrors(value: Record<string, unknown>, deviceId: string, known: ReadonlySet<string> = new Set()): Record<string, unknown> {
  const others = [...layoutHostIds(value.payload)].filter((id) => id.startsWith("host:") && !id.startsWith(`host:${deviceId}:`) && !known.has(id));
  return omitHostReferences(value, new Set(others)) as Record<string, unknown>;
}

/**
 * Whether the first set is surely what `person` synchronized last: against every other person who did, it holds
 * something only the last sync of `person` left, and nothing only the other's left.
 */
function surelyOf(state: StoredAccounts<WorkspaceAccount>, person: string, rows: readonly StoredLayout[]): boolean {
  const accounts = Object.values(state.accounts);
  const left = (who: string): Set<string> => traits(accounts.filter((account) => account.person === who)
    .flatMap((account) => layoutBases(account).map(([key, value]) => [key, commonForm(value, hostKeys(state.accounts, account))!] as const)));
  const own = left(person);
  if (own.size === 0) return false;
  // That app left panes of hosts this person's server does not have where they were, and out of what it sent.
  const known = new Set(accounts.filter((account) => account.person === person).flatMap((account) => Object.keys(account.hostIds)));
  const now = traits(rows.map(([key, value]) => [key, withoutMirrors(value, state.deviceId, known)] as const));
  return [...new Set(accounts.filter(synced).map((account) => account.person))].filter((other) => other !== person).every((other) => {
    const theirs = left(other);
    return [...now].some((trait) => own.has(trait) && !theirs.has(trait)) && ![...now].some((trait) => theirs.has(trait) && !own.has(trait));
  });
}

/**
 * Brings the state of an app that kept one set of layouts for everybody (0.34.0 and before) up to date; `rows` are
 * that set. Also after such an app was used once more: it knows nothing of people.
 *
 * ⚠ THE SELECTED ACCOUNT IS NOT THE ONE THAT SYNCHRONIZED LAST: it was stored before its first sync. The set goes
 * to its person only where the rows say so (`surelyOf`). Given to the wrong one it would be sent to their server; given
 * to nobody (`layoutHome: null`) it is sent nowhere, and the signed-out layouts start from it.
 */
export function upgradeAccounts<Account extends WorkspaceAccount>(state: StoredAccounts<Account>, rows: readonly StoredLayout[]): void {
  const accounts = Object.values(state.accounts);
  namePeople(accounts);
  const again = state.layoutSets !== undefined;
  const sets = (state.layoutSets ??= {});
  if (accounts.length === 0 || (again && !state.layoutHome)) return;
  const selected = state.accounts[state.selected];
  const person = again ? state.layoutHome! : selected?.person;
  // Nobody ever synchronized: it is the set of the only person there is.
  const alone = !accounts.some(synced) && accounts.every((account) => account.person === person);
  if (person === undefined || !(alone || surelyOf(state, person, rows))) {
    // ⚠ WITH WHAT WAS SYNCHRONIZED: a base without its rows reads as layouts the person deleted.
    if (again) { delete sets[person!]; delete state.layoutPending?.[person!]; }
    state.layoutHome = null;
    return;
  }
  state.layoutHome = person;
  if (again) return;
  if (alone) { state.layoutStart = person; return; }
  const here = selected && synced(selected) ? selected : undefined;
  const layouts: SyncedLayouts = {};
  const differs = new Set<string>();
  for (const account of here ? [here] : accounts.filter((other) => other.person === person)) for (const [key, value] of layoutBases(account)) {
    const was = commonForm(value, hostKeys(state.accounts, account))!;
    // ⚠ AT A NEW ADDRESS THAT APP SENT THE LAYOUTS BEFORE IT FAILED, without the other computers' panes, and the server
    // stored them. With those panes in the base, that reads as somebody who closed them.
    const common = here ? was : withoutMirrors(was, state.deviceId);
    // Two workspaces remember it differently: without a base both sides' panes are kept.
    if (layouts[key] && recordHash(layouts[key]) !== recordHash(common)) differs.add(key);
    layouts[key] = common;
  }
  for (const key of differs) delete layouts[key];
  sets[person] = layouts;
}

/** The server said who it is: every account of this person at this address belongs to it. */
export function noteServer(accounts: Record<string, WorkspaceAccount>, { origin, userId, server }: ServerContext): void {
  if (!server) return;
  for (const account of Object.values(accounts)) if (account.url === origin && account.userId === userId) account.server ??= server;
}

/**
 * The key of the stored account a sign-in belongs to, or of a new one.
 *
 * A server that says who it is (`server`) is found by that, and its accounts follow it to the new address; their
 * keys stay, because the mirrors of its hosts are stored by them. ⚠ ANOTHER SERVER AT A KNOWN ADDRESS IS NOT THE
 * ONE THAT WAS THERE, even one with the same people in it (a copy). One that says nothing (an older server) is
 * known by its address, as before: at a new address it is a server of its own.
 */
export function accountFor<Account extends WorkspaceAccount>(state: StoredAccounts<Account>, context: ServerContext, make: (base: Pick<WorkspaceAccount, "url" | "userId" | "scopeId" | "person" | "server">) => Account): string {
  const { origin, userId, scopeId, server } = context;
  const mine = Object.entries(state.accounts).filter(([, account]) => account.userId === userId);
  const here = (account: WorkspaceAccount): boolean => account.url === origin && (!server || !account.server || account.server === server);
  const known = (account: WorkspaceAccount): boolean => server !== undefined && account.server === server;
  const match = (wanted: (account: WorkspaceAccount) => boolean): [string, Account] | undefined =>
    mine.find(([, account]) => known(account) && wanted(account)) ?? mine.find(([, account]) => here(account) && wanted(account));
  const found = match((account) => account.scopeId === scopeId);
  const sibling = found ?? match(() => true);
  if (sibling) {
    const was = sibling[1].url;
    // All its workspaces move at once: one that is opened later is found by the same word.
    for (const [, account] of mine) if (known(account) && account.url === was) account.url = origin;
  }
  // An address an update took for the old one of a server (`namePeople`), and another server answers there.
  if (sibling && mine.some(([, account]) => account.person === sibling[1].person && account.server !== undefined && server !== undefined && account.server !== server)) {
    const other = recordHash([origin, userId, server]);
    for (const [, account] of mine) if (here(account)) account.person = other;
  }
  noteServer(state.accounts, context);
  if (found) return found[0];
  const address = personAt(origin, userId);
  const taken = Object.values(state.accounts).some((account) => account.person === address);
  const person = sibling?.[1].person ?? (taken ? recordHash([origin, userId, server ?? ""]) : address);
  const plain = recordHash([origin, userId, scopeId]);
  const key = state.accounts[plain] ? recordHash([origin, userId, scopeId, server ?? ""]) : plain;
  state.accounts[key] = make({ url: origin, userId, scopeId, person, ...(server ? { server } : {}) });
  return key;
}

/** Whether a person's layouts are the computer's first set. Nobody is connected yet: it is the set the app uses. */
export function isHome(state: StoredAccounts<WorkspaceAccount>, person: string | undefined): boolean {
  return person === undefined || state.layoutHome === undefined || state.layoutHome === person;
}
