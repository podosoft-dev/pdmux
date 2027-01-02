import { isDesktopHostKey } from "@pdmux/core";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { canonical, chooseChange, chooseLayoutChange, mapHostIds, omitHostReferences, DESKTOP_PROTOCOL_VERSION, syncBatchSchema, type SyncRecord, type SyncResult } from "@pdmux/desktop-protocol";
import { In, type QueryDeepPartialEntity, type Repository } from "typeorm";
import { AppException } from "../common/app-exception";
import type { AuthSession } from "../auth/auth.service";
import { granterOf } from "../fleet/credential-grant";
import { recordAudit } from "../common/audit-text";
import { permissionAudit } from "../key-permissions/key-permissions.service";
import { assertCanManageFleet, canManageFleet, resolveScopeId } from "../fleet/session-scope";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { DesktopRecord } from "./desktop-record.entity";
import { KeyedMutex } from "./keyed-mutex";
import { editName } from "./layout-merge";
import type { StoredLayout } from "./server-accounts";
import { commonForm, layoutHostIds, NO_WORKSPACES, type Workspaces } from "./workspaces";
import { UUID } from "../prefs/layout-hosts";
import { appearanceSchema, hostSchema, layoutSchema, widgetsSchema } from "./record-schema";

/** The first few things wrong with a sync body, each as `where: what`; the body itself is never quoted. */
function syncIssueText(error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }): string {
  return error.issues.slice(0, 3).map((issue) => `${issue.path.length > 0 ? issue.path.map(String).join(".") : "body"}: ${issue.message}`).join("; ");
}

export function recordHash(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function select<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> { return Object.fromEntries(keys.map(key => [key, value[key]])) as Pick<T, K>; }
const hostKeys = ["label", "address", "description", "tags", "sortOrder", "enabled"] as const;
const serviceKeys = ["id", "label", "port", "probe", "path", "urlTemplate", "sortOrder", "enabled"] as const;
const rootKeys = ["id", "path", "sortOrder", "enabled"] as const;

/** Hosts, with their services and Git roots, belong to the scope and are shared by its members. */
export function hostsLockKey(session: AuthSession): string { return `hosts:${resolveScopeId(session)}`; }
/** Layouts, card widgets and appearance belong to the user in every scope. */
export function prefsLockKey(session: AuthSession): string { return `prefs:${session.user.id}`; }

export class DesktopService {
  /**
   * Keeps a write from landing between a sync's comparison and its apply, where it would be
   * overwritten unseen. A sync reads the scope's hosts and the user's preferences and takes both
   * keys; any other write takes the key of what it changes, so other users and scopes never wait.
   * The lock is per process. That holds because one API process serves a database (the agent
   * registry and the desktop bridge peers are in memory too); more would need a database lock.
   */
  readonly lock = new KeyedMutex();
  connectionKey = "";
  origin = "server";
  constructor(readonly pdmux: PdmuxServices, private readonly records: Repository<DesktopRecord>) {}

  /**
   * Set while the sync itself compares or applies: it works on every row, shown or not.
   *
   * ⚠ A SIGN-OUT MAY COME IN THE MIDDLE OF A SYNC. From that moment the host service answers 404 for
   * the server's hosts (`SignedOutView`); a comparison would read them as deleted, and removing a
   * mirror would take the 404 for "already gone" and forget the binding of a row that is still there.
   */
  private readonly everyHost = new AsyncLocalStorage<true>();
  readsEveryHost(): boolean { return this.everyHost.getStore() === true; }

  syncKeys(session: AuthSession): string[] { return [hostsLockKey(session), prefsLockKey(session)]; }
  /** The key for a `/prefs…` or `/hosts…` write (see `metadataWrite`). */
  writeKeys(session: AuthSession, path: string): string[] { return [/^\/prefs(?:\/|$)/.test(path) ? prefsLockKey(session) : hostsLockKey(session)]; }

  private id(session: AuthSession, record: SyncRecord, connectionKey: string): string {
    return recordHash([resolveScopeId(session), record.kind === "host" ? "" : session.user.id, record.key, connectionKey]);
  }
  async bindings(session: AuthSession): Promise<DesktopRecord[]> {
    const rows = await this.records.find({ where: { scopeId: resolveScopeId(session) } });
    return rows.filter(row => (row.kind === "host" || row.userId === session.user.id) && (!row.connectionKey || row.connectionKey === this.connectionKey));
  }
  async binding(session: AuthSession, hostId: string): Promise<DesktopRecord | undefined> {
    return (await this.bindings(session)).find(row => row.kind === "host" && row.hostId === hostId);
  }
  /** `workspaces` is the desktop's: a server has no mirrors of another one. */
  snapshot(session: AuthSession, workspaces: Workspaces = NO_WORKSPACES): Promise<SyncRecord[]> { return this.everyHost.run(true, () => this.compared(session, workspaces)); }
  private async compared(session: AuthSession, workspaces: Workspaces): Promise<SyncRecord[]> {
    const scope = resolveScopeId(session);
    const bindings = await this.bindings(session);
    const hosts = await this.pdmux.hosts.list(scope);
    const live = new Set(hosts.map(host => host.id));
    const records: SyncRecord[] = [];
    const ids = new Map<string, string>();
    for (const host of hosts) {
      const binding = bindings.find(row => row.hostId === host.id && row.kind === "host");
      // A cached host from a different account must not be re-exported as local.
      if (!binding && await this.records.exist({ where: { hostId: host.id } })) continue;
      const key = binding?.key ?? `host:${this.origin}:${host.id}`;
      ids.set(host.id, key);
      if (binding && binding.origin !== this.origin) {
        records.push({ key, kind: "host", origin: binding.origin, value: binding.value }); continue;
      }
      const [services, roots] = await Promise.all([this.pdmux.hostServices.list(scope, host.id), this.pdmux.hostGitRoots.list(scope, host.id)]);
      const native: SyncRecord = { key, kind: "host", origin: this.origin, value: {
        ...select(host, hostKeys), services: services.map(row => select(row, serviceKeys)), roots: roots.map(row => select(row, rootKeys)),
      } };
      records.push(native);
      await this.remember(session, native, host.id);
    }
    for (const binding of bindings) {
      if (binding.kind === "host" && (!binding.hostId || !live.has(binding.hostId))) records.push({ key: binding.key, kind: "host", origin: binding.origin, value: null });
    }
    const blocked = new Set([...workspaces.foreign, ...hosts.map(host => host.id).filter(id => !ids.has(id))]);
    // A mirror of the same person's other workspace on this server goes out as the server itself names
    // it there: its own host id. Left out, the pane was lost on both sides by a workspace switch.
    const sent = new Map(ids);
    for (const row of await this.mirrorsElsewhere(session, workspaces)) {
      const serverId = workspaces.others.get(row.connectionKey)?.[row.key];
      if (serverId && row.hostId && blocked.delete(row.hostId)) sent.set(row.hostId, serverId);
    }
    // The account's layouts, whichever set the screens show at this moment.
    const prefs = await this.pdmux.prefs.readAccount(session.user.id);
    for (const layout of prefs.layouts) records.push({ key: `layout:${layout.name}`, kind: "layout", origin: "personal", value: { name: layout.name, isDefault: layout.isDefault, payload: mapHostIds(omitHostReferences(layout.payload, blocked), sent) } });
    for (const [id, widgets] of Object.entries(prefs.hostPrefs)) {
      const key = ids.get(id);
      if (key) records.push({ key: `widgets:${key}`, kind: "widgets", origin: "personal", value: { hostKey: key, widgets } });
    }
    const hostKeysHere = new Set(bindings.filter(row => row.kind === "host").map(row => `widgets:${row.key}`));
    for (const row of bindings) {
      // The card settings of a host of another workspace or account are not deleted, and its key stays here.
      if (row.kind === "widgets" && !hostKeysHere.has(row.key)) continue;
      if (row.kind === "appearance") records.push({ key: row.key, kind: row.kind, origin: row.origin, value: row.value });
      else if (row.kind !== "host" && !records.some(record => record.key === row.key)) records.push({ key: row.key, kind: row.kind, origin: row.origin, value: null });
    }
    // A layout is the person's in every workspace, and so is its deletion: a desktop hears of it in the one it is in.
    const everywhere = this.origin === "server" ? await this.records.find({ where: { userId: session.user.id, kind: "layout" } }) : [];
    for (const row of everywhere) if (!records.some(record => record.key === row.key)) records.push({ key: row.key, kind: row.kind, origin: row.origin, value: null });
    return records;
  }

  /** The computer's first set of layouts as records, each host by its sync key (`upgradeAccounts`). */
  async firstLayouts(userId: string): Promise<StoredLayout[]> {
    const keys = new Map((await this.records.find({ where: { userId, kind: "host" } })).flatMap(row => row.hostId ? [[row.hostId, row.key] as const] : []));
    return (await this.pdmux.prefs.readFirst(userId)).layouts.map(({ name, isDefault, payload }) => [`layout:${name}`, commonForm({ name, isDefault, payload }, keys)!] as const);
  }

  /** Host rows of the person's other workspaces on the connected server. */
  private async mirrorsElsewhere(session: AuthSession, { others }: Workspaces): Promise<DesktopRecord[]> {
    if (others.size === 0) return [];
    return (await this.records.find({ where: { scopeId: resolveScopeId(session), kind: "host" } })).filter(row => others.has(row.connectionKey));
  }

  async sync(session: AuthSession, body: unknown): Promise<SyncResult> {
    // ⚠ A body that is not a sync batch is the caller's mistake: 400 with the reason, never the 500 an unread parse error becomes.
    const parsed = syncBatchSchema.safeParse(body);
    if (!parsed.success) throw new AppException("DESKTOP_RECORD_INVALID", `The sync request is not valid: ${syncIssueText(parsed.error)}`, 400);
    const batch = parsed.data;
    return this.lock.run(this.syncKeys(session), async () => {
      const current = new Map((await this.snapshot(session)).map(record => [record.key, record]));
      const conflicts: SyncResult["conflicts"] = [];
      const refused: string[] = [];
      // This app's own computers that somebody took out of here, and that stay on that computer.
      const takenOutKeys = new Set<string>();
      // ⚠ A PERSON WHO MAY NOT MANAGE THE HOSTS HERE CHANGES NONE, whatever the app sends. Each such change is refused
      // by itself: an app sends every host it knows, and refusing the call hid all of them. A key is refused as before.
      const member = !session.apiKey && !canManageFleet(session);
      // Hosts establish the ID mapping before layouts and per-host preferences.
      const changes = [...batch.changes].sort((a, b) => Number(b.kind === "host") - Number(a.kind === "host"));
      for (const change of changes) {
        if (change.kind === "host" && !member) assertCanManageFleet(session);
        const prior = current.get(change.key);
        if (prior && (prior.kind !== change.kind || prior.origin !== change.origin)) throw new AppException("DESKTOP_RECORD_INVALID", "Record ownership cannot change", 400);
        // ⚠ CARD SETTINGS OF A HOST THAT IS NOT HERE ARE REFUSED BY THEMSELVES, WHOEVER SENDS THEM: a computer was taken
        // out while its person was signed out, and every synchronization of theirs, the layouts too, failed on them.
        const hostless = change.kind === "widgets" && !current.get(change.key.slice("widgets:".length))?.value;
        // And a host that is not here this person's app may not bring.
        if (hostless || member && change.kind === "host" && !prior) { refused.push(change.key); continue; }
        if (!prior && change.kind === "host" && (change.origin !== batch.deviceId || !change.key.startsWith(`host:${batch.deviceId}:`))) throw new AppException("DESKTOP_RECORD_INVALID", "Cannot claim this host", 403);
        const remote: SyncRecord = prior ?? { key: change.key, kind: change.kind, origin: change.origin, value: null };
        let decision = change.resolution && change.resolutionBase !== recordHash(remote.value) ? "conflict" : chooseChange(change.base, recordHash(change.value), recordHash(remote.value), current.has(change.key), change.resolution);
        // A layout is never held for a person to choose: the newer write wins (chooseLayoutChange). ⚠ BUT A DESKTOP
        // THAT SAYS WHICH VALUE IT SAW (`resolutionBase`) is answered: it puts its edit on top of the newer one.
        if (decision === "conflict" && change.kind === "layout" && !change.resolution) decision = chooseLayoutChange(change.value, remote.value);
        // ⚠ A MEMBER'S OWN COMPUTER THAT WAS TAKEN OUT OF HERE STAYS ON THAT COMPUTER: answered as deleted, its app removes it there too.
        const takenOut = change.origin === batch.deviceId && change.value !== null && remote.value === null;
        if (member && change.kind === "host" && (decision !== "server" || takenOut)) {
          refused.push(change.key);
          // An app of 0.34.0 takes the server's value of everything that is no conflict, its own computer's too.
          if (change.origin !== batch.deviceId) continue;
          decision = "conflict";
        }
        if (decision === "conflict" && change.kind === "host" && takenOut) takenOutKeys.add(change.key);
        if (decision === "conflict") { conflicts.push({ key: change.key, local: change, server: remote, serverHash: recordHash(remote.value) }); continue; }
        if (decision === "local") {
          const record: SyncRecord = { key: change.key, kind: change.kind, origin: change.origin, value: change.value };
          await this.apply(session, record, NO_WORKSPACES, { deviceId: batch.deviceId, landed: change.kind === "layout" && change.resolutionBase !== undefined ? editName(change) : undefined });
          current.set(record.key, record);
        }
      }
      await this.nameSharedHosts(session, takenOutKeys);
      const snapshot = await this.snapshot(session);
      for (const record of snapshot) await this.remember(session, record);
      // ⚠ Not for a key, as in `GET /prefs`.
      const elsewhere = session.apiKey ? undefined : await this.pdmux.layoutHosts?.elsewhere(session.user.id, resolveScopeId(session),
        snapshot.flatMap(record => record.kind === "layout" && record.value ? [record.value.payload as Record<string, unknown>] : []));
      return { ...(elsewhere ? { elsewhere } : {}), ...(refused.length > 0 ? { refused } : {}), version: DESKTOP_PROTOCOL_VERSION, records: snapshot.map(record => ({ ...record, hash: recordHash(record.value) })), conflicts, userId: session.user.id, scopeId: resolveScopeId(session), hostIds: Object.fromEntries((await this.bindings(session)).filter(row => row.hostId).map(row => [row.key, row.hostId!])) };
    });
  }

  private async remember(session: AuthSession, record: SyncRecord, hostId?: string | null): Promise<DesktopRecord> {
    const connectionKey = record.kind === "host" && record.origin !== this.origin ? this.connectionKey : "";
    const id = this.id(session, record, connectionKey);
    const existing = await this.records.findOneBy({ id });
    if (existing && recordHash(existing.value) === recordHash(record.value) && (hostId === undefined || hostId === existing.hostId)) return existing;
    return this.records.save(this.records.create({ ...existing, id, scopeId: resolveScopeId(session), userId: session.user.id,
      key: record.key, kind: record.kind, origin: record.origin, value: record.value, connectionKey,
      hostId: hostId === undefined ? existing?.hostId ?? (record.kind === "host" && record.origin === this.origin ? record.key.slice(record.key.lastIndexOf(":") + 1) : null) : hostId,
      cachedView: existing?.cachedView ?? null,
    }));
  }

  /** `from`: the app that sends it, to a server; for `landed` see `PrefsService.putLayout`. */
  apply(session: AuthSession, record: SyncRecord, workspaces: Workspaces = NO_WORKSPACES, from: { deviceId?: string; landed?: string } = {}): Promise<void> { return this.everyHost.run(true, () => this.applied(session, record, workspaces, from)); }
  private async applied(session: AuthSession, record: SyncRecord, workspaces: Workspaces, { deviceId, landed }: { deviceId?: string; landed?: string }): Promise<void> {
    const scope = resolveScopeId(session);
    if (record.kind !== "host" && record.origin !== "personal") throw new AppException("DESKTOP_RECORD_INVALID", "Invalid personal record", 400);
    if (record.kind === "appearance" && record.key !== "appearance") throw new AppException("DESKTOP_RECORD_INVALID", "Invalid appearance key", 400);
    const rows = await this.bindings(session);
    let binding = rows.find(row => row.key === record.key && (row.kind === "host" || row.userId === session.user.id));
    if (record.kind === "host") {
      if (record.origin === this.origin && !binding) {
        const id = record.key.slice(record.key.lastIndexOf(":") + 1);
        await this.pdmux.hosts.get(scope, id);
        binding = await this.remember(session, record, id);
      }
      if (!record.value) {
        if (binding?.hostId) {
          // Native hosts use their usual removal path; a mirror has no credentials.
          await this.pdmux.hosts.remove(scope, binding.hostId).catch((error: unknown) => {
            if (!(error instanceof AppException && error.statusCode === 404)) throw error;
          });
          // The last moment this desktop knows which host its row was: afterwards the row's id says nothing to anybody.
          if (this.origin !== "server" && record.origin !== this.origin) await this.renameInLayouts(session, new Map([[binding.hostId, record.key]]));
        }
        await this.remember(session, record, null); return;
      }
      const value = hostSchema.parse(record.value);
      if (record.origin !== this.origin) {
        // Removed here, and chosen by its person to be shared again: a new host, which every pane of the old one names.
        const before = binding?.hostId && !(await this.liveHosts(session)).has(record.key) ? binding.hostId : null;
        if (!binding?.hostId || before) {
          // ⚠ A ROW OF ITS OWN IN EVERY CONNECTION: one host has one key in two workspaces, for two people, and at two
          // addresses of a server that does not say who it is, and labels are unique in the scope.
          const name = this.connectionKey ? [this.connectionKey, record.key] : record.key;
          const host = await this.pdmux.hosts.create(scope, { label: `desktop:${recordHash(name).slice(0, 48)}`, enabled: value.enabled });
          binding = await this.remember(session, record, host.id);
          if (before && this.origin === "server") await this.renameHost(scope, before, host.id);
          await this.nameSharedHosts(session);
        } else await this.pdmux.hosts.update(scope, binding.hostId, { enabled: value.enabled, sortOrder: value.sortOrder });
        // On the server, a shared row keeps the desktop's services and Git roots in its own rows, so
        // the computer's link agent gets the same configuration as the desktop's embedded agent.
        if (this.origin === "server" && binding.hostId) await this.mirrorChildren(scope, binding.hostId, value);
        await this.remember(session, record, binding.hostId); return;
      }
      if (!binding?.hostId) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      const granter = granterOf(session, this.pdmux.keyPermissions);
      let tags: { before: string[]; after: string[] } | undefined;
      const saved = await this.pdmux.hosts.update(scope, binding.hostId, select(value, hostKeys), { granter, tagsChanged: (change) => { tags = change; } });
      // A sync leaves no audit row, but what a key did with an extra permission always does.
      if (granter.used && session.apiKey) {
        await recordAudit({
          action: "host.update", actorId: session.user.id, targetType: "host", targetId: saved.id, targetLabel: saved.label,
          metadata: { via: "desktop-sync", tags, apiKey: { id: session.apiKey.keyId, name: session.apiKey.name ?? null }, ...permissionAudit(granter.used) },
        });
      }
      await this.mirrorChildren(scope, binding.hostId, value);
    } else if (record.kind === "layout") {
      const name = record.key.slice("layout:".length);
      if (record.value) {
        const value = layoutSchema.parse(record.value);
        if (name !== value.name) throw new AppException("DESKTOP_RECORD_INVALID", "Layout key does not match", 400);
        const ids = this.origin === "server" ? await this.layoutNames(session, name, value.payload, deviceId) : await this.liveHosts(session);
        // The server names a host of another workspace by its own id: back to this desktop's row of it.
        const elsewhere = new Map((await this.mirrorsElsewhere(session, workspaces)).map(row => [`${row.connectionKey} ${row.key}`, row.hostId]));
        for (const [connectionKey, hostIds] of workspaces.others) {
          for (const [key, serverId] of Object.entries(hostIds)) {
            const local = ids.get(key) ?? elsewhere.get(`${connectionKey} ${key}`);
            if (local) ids.set(serverId, local);
          }
        }
        // And a host that has a row here by any id the server ever had for it, also one of a host that was removed there.
        for (const [serverId, key] of workspaces.keys) { const row = ids.get(key); if (row && !ids.has(serverId)) ids.set(serverId, row); }
        await this.pdmux.prefs.putLayout(session.user.id, name, mapHostIds(value.payload, ids) as Record<string, unknown>, value.isDefault, null, true, undefined, landed);
      } else {
        await this.pdmux.prefs.deleteLayout(session.user.id, name).catch((error: unknown) => { if (!(error instanceof AppException && error.statusCode === 404)) throw error; });
      }
    } else if (record.kind === "widgets" && record.value) {
      const value = widgetsSchema.parse(record.value);
      const hostId = rows.find(row => row.key === value.hostKey)?.hostId;
      if (record.key !== `widgets:${value.hostKey}` || !hostId) throw new AppException("DESKTOP_RECORD_INVALID", "Unknown preference host", 400);
      await this.pdmux.prefs.putHostPref(session.user.id, scope, hostId, value.widgets);
    } else if (record.kind === "widgets" && !record.value) {
      const hostId = (await this.liveHosts(session)).get(record.key.slice("widgets:".length));
      if (hostId) await this.pdmux.prefs.deleteHostPref(session.user.id, scope, hostId);
    } else if (record.kind === "appearance" && record.value) appearanceSchema.parse(record.value);
    await this.remember(session, record);
  }

  /** Sync key -> row, of every host there is a row of here, shown or not. */
  hostRows(session: AuthSession): Promise<ReadonlyMap<string, string>> { return this.everyHost.run(true, () => this.liveHosts(session)); }
  /** Sync key -> host, without the hosts that were removed here: their rows still name them (`hostIds` of a sync). */
  private async liveHosts(session: AuthSession): Promise<Map<string, string>> {
    const live = new Set((await this.pdmux.hosts.list(resolveScopeId(session))).map(host => host.id));
    return new Map((await this.bindings(session)).flatMap(row => row.kind === "host" && row.hostId && live.has(row.hostId) ? [[row.key, row.hostId] as const] : []));
  }

  /**
   * What the server calls the hosts of a layout a desktop (`deviceId`) sends, by what the desktop calls them: a sync
   * key, or an id of the server. One that is a host here has its id here.
   *
   * ⚠ NO HOST THAT WAS REMOVED IS WRITTEN INTO A LAYOUT. To every screen its panes are those of a host that is gone: the
   * screen drops them, and that is saved as panes the person closed. The layouts are the person's, not the workspace's,
   * so a computer that was taken out of this one may be named there as the host it is in another (`elsewhere`); that
   * name stays. So does a removed host's own id where the layout has it already, unless the computer itself sends it.
   */
  private async layoutNames(session: AuthSession, name: string, payload: unknown, deviceId: string | undefined): Promise<Map<string, string>> {
    const names = await this.liveHosts(session);
    const stored = layoutHostIds((await this.pdmux.prefs.readAccount(session.user.id)).layouts.find(layout => layout.name === name)?.payload);
    const open = [...layoutHostIds(payload)].filter(id => !names.has(id));
    if (open.length === 0) return names;
    const scope = resolveScopeId(session);
    const said = await this.pdmux.layoutHosts?.elsewhere(session.user.id, scope, [{ slots: [...stored, ...open].map(hostId => ({ hostId })) }]);
    const elsewhere = new Set((said?.hosts ?? []).map(host => host.id));
    const there = new Set([...elsewhere, ...(said?.unsure ?? [])].filter(id => !isDesktopHostKey(id)));
    // ⚠ ONLY A HOST OF A WORKSPACE THE PERSON IS IN IS KNOWN BY ITS KEY: a layout can hold any id, and may not be used to ask about it.
    const rows = (await this.records.find({ where: { kind: "host", hostId: In([...open, ...stored].filter(id => UUID.test(id))) }, select: { hostId: true, key: true, scopeId: true } }))
      .filter(row => row.scopeId === scope || row.scopeId === `personal:${session.user.id}` || elsewhere.has(row.hostId!)
        // This computer is known by its key wherever it was: also in a workspace that has taken it out.
        || deviceId !== undefined && row.key.startsWith(`host:${deviceId}:`));
    const keyOf = new Map(rows.map(row => [row.hostId!, row.key]));
    for (const id of open) {
      const key = keyOf.get(id) ?? id;
      const here = names.get(key);
      if (here) { names.set(id, here); continue; }
      if (there.has(id)) continue;
      // A host of this server that was deleted is known by nothing but its id.
      if (!isDesktopHostKey(key)) { if (id.startsWith("host:server:")) names.set(id, id.slice("host:server:".length)); continue; }
      const same = [...stored].filter(other => keyOf.get(other) === key);
      const kept = same.find(other => there.has(other)) ?? (stored.has(key) || key.startsWith(`host:${deviceId}:`) ? key : same[0] ?? key);
      if (kept !== id) names.set(id, kept);
    }
    return names;
  }

  /**
   * A computer that is a host nowhere has no id a layout could name: its panes are stored by its sync key. Once it is
   * a host here they name its row, as the host list does. To a sync nothing changes: there both are the key.
   *
   * `takenOut` are computers that were a host here and are none any more, each synchronizing now: their panes are
   * named by the key again. ⚠ ONLY WHEN THE COMPUTER ITSELF SAYS THAT IT IS STILL THERE: any other removed host is
   * gone, and by a key its panes would stay on every screen as ones whose host nobody knows.
   */
  private async nameSharedHosts(session: AuthSession, takenOut: ReadonlySet<string> = new Set()): Promise<void> {
    if (takenOut.size === 0) {
      const { layouts } = await this.pdmux.prefs.readAccount(session.user.id);
      if (!layouts.some(({ payload }) => [...layoutHostIds(payload)].some(id => isDesktopHostKey(id)))) return;
    }
    const ids = await this.liveHosts(session);
    if (takenOut.size > 0) for (const row of await this.bindings(session)) if (row.kind === "host" && row.hostId && takenOut.has(row.key)) ids.set(row.hostId, row.key);
    await this.renameInLayouts(session, ids);
  }

  private async renameInLayouts(session: AuthSession, ids: ReadonlyMap<string, string>): Promise<void> {
    for (const { name, payload } of (await this.pdmux.prefs.readAccount(session.user.id)).layouts) {
      if ([...layoutHostIds(payload)].some(id => ids.has(id))) await this.pdmux.prefs.putLayout(session.user.id, name, mapHostIds(payload, ids) as Record<string, unknown>, undefined);
    }
  }

  /**
   * Another id for a host, in the layouts of everybody who synchronizes here: two people can use one computer, and
   * the second one's layouts still name the host as it was.
   *
   * ⚠ ON TOP OF WHAT IS STORED, OR NOT AT ALL: only the lock of the person who synchronizes is held, so each write
   * is a compared one, and one that came too late is made again on the newer layout.
   */
  private async renameHost(scopeId: string, from: string, to: string): Promise<void> {
    const people = new Set((await this.records.find({ where: { scopeId, kind: "layout" }, select: { userId: true } })).map(row => row.userId));
    for (const userId of people) {
      for (let attempt = 0, moved = true; moved && attempt < 5; attempt += 1) {
        moved = false;
        for (const { name, payload, revision } of (await this.pdmux.prefs.readAccount(userId)).layouts) {
          if (!layoutHostIds(payload).has(from)) continue;
          await this.pdmux.prefs.putLayout(userId, name, mapHostIds(payload, new Map([[from, to]])) as Record<string, unknown>, undefined, null, false, revision).catch((error: unknown) => {
            if (!(error instanceof AppException && (error.code === "LAYOUT_REVISION_CHANGED" || error.code === "LAYOUT_NOT_FOUND"))) throw error;
            moved = true;
          });
        }
      }
    }
  }

  /** Makes a host's services and Git roots the ones in a synced host record. */
  async mirrorChildren(scope: string, hostId: string, record: Record<string, unknown>): Promise<void> {
    const value = hostSchema.parse(record);
    const oldServices = await this.pdmux.hostServices.list(scope, hostId);
    for (const old of oldServices) if (!value.services.some(item => item.id === old.id)) await this.pdmux.hostServices.remove(scope, hostId, old.id);
    for (const service of value.services) {
      const { id, ...input } = service;
      if (oldServices.some(item => item.id === id)) await this.pdmux.hostServices.update(scope, hostId, id, input);
      else await this.pdmux.hostServices.create(scope, hostId, input, id);
    }
    const oldRoots = await this.pdmux.hostGitRoots.list(scope, hostId);
    for (const old of oldRoots) if (!value.roots.some(item => item.id === old.id)) await this.pdmux.hostGitRoots.remove(scope, hostId, old.id);
    for (const root of value.roots) {
      const { id, ...input } = root;
      if (oldRoots.some(item => item.id === id)) await this.pdmux.hostGitRoots.update(scope, hostId, id, input);
      else await this.pdmux.hostGitRoots.create(scope, hostId, input, id);
    }
  }

  async hasForeignBinding(hostId: string): Promise<boolean> { return this.records.exist({ where: { hostId } }); }

  /** Writes only the cached view: the binding was read before a lock-free relay, and a sync may have changed the rest since. */
  async cacheView(binding: DesktopRecord, view: Record<string, unknown>): Promise<void> { if (recordHash(binding.cachedView) !== recordHash(view)) await this.records.update({ id: binding.id }, { cachedView: view } as QueryDeepPartialEntity<DesktopRecord>); }
}
