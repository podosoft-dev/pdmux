import { randomUUID } from "node:crypto";
import {
  HOST_CREDENTIAL_LIMITS, hostCredentialPath, hostCredentialProblems, planHostCredentials,
  type HostCredentialApplied, type HostCredentialAssignment, type HostCredentialField, type HostCredentialHostView, type HostCredentialInput, type HostCredentialKind, type HostCredentialList, type HostCredentialPreview, type HostCredentialSessions, type HostCredentialsOnHost,
  type HostCredentialTarget, type HostCredentialUpdate, type HostCredentialView, type PlannedCredential,
} from "@pdmux/core";
import { In, type DataSource, type EntityManager } from "typeorm";
import { AppException } from "../common/app-exception";
import { KeyedMutex } from "../desktop/keyed-mutex";
import { assertGrants, type CredentialEffect, type CredentialGranter, type HostCredentialGate } from "../fleet/credential-grant";
import { viewClock } from "../hosts/host-clock";
import { Host } from "../hosts/host.entity";
import type { HostsService } from "../hosts/hosts.service";
import { ProductLogger } from "../logging/product-logger";
import { openCredential, sealCredential } from "./credential-seal";
import { credentialsLeftOn, HELD_UNKNOWN, notHeld, onlyNamed } from "./held-credentials";
import { HostCredential, HostCredentialStateRow, HostCredentialTargetRow } from "./host-credential.entity";

/** What the delivery to the hosts subscribes with. */
export interface HostCredentialDelivery {
  /** What these hosts should have is no longer what it was; read it again with `itemsFor`. */
  changed(hostIds: readonly string[]): void | Promise<void>;
  /** A person asked for this credential to be sent to these hosts once more. */
  again(hostIds: readonly string[], credentialId: string): void;
  /** Whether the host is connected and can take credentials away. */
  reaches(hostId: string): boolean;
}

/** One credential a host should have, for its agent. `value` is absent when it cannot be decrypted. */
export interface HostCredentialItem {
  id: string;
  revision: string;
  name: string;
  kind: HostCredentialKind;
  target: string;
  replaceExisting: boolean;
  value?: string;
  unreadable?: true;
}

/** How the credentials of one host stand together (`standing`). */
export interface HostStanding {
  state: "failed" | "waiting" | "applied";
  listed: boolean;
}

/** A credential whose value a person is still to enter: one that is here, or one that the value will make. */
export type AwaitedCredential = { id: string } | { id: null; input: Omit<HostCredentialInput, "value" | "targets"> & { targets: readonly { tag?: string; hostId?: string }[] } };

/** What a value would do: `hosts` are those the credential is assigned to. */
export interface AwaitedPlan {
  credential: Pick<HostCredentialView, "id" | "name" | "kind" | "target" | "replaceExisting" | "targets">;
  hosts: HostCredentialPreview["hosts"];
}

/** One change of a scope, worked out and not written. */
interface Change {
  after: Scope;
  id: string | null;
  now?: unknown;
  retry?: boolean;
  write: (manager: EntityManager) => Promise<void>;
}

/** The key that asked chose where the value goes, so it is held to what a key may do, whoever enters the value. */
const CHOSEN_BY_KEY: CredentialGranter = { mayGrant: () => false };

/** Everything of one scope that decides who gets what. */
interface Scope {
  credentials: HostCredential[];
  targets: Map<string, HostCredentialTarget[]>;
  hosts: { id: string; label: string; tags: string[]; eligible: boolean }[];
  states: HostCredentialStateRow[];
  /** When each host's open built-in sessions were created, in ms by the server's clock. Read for what is shown only. */
  sessions?: ReadonlyMap<string, readonly number[]>;
}
type Plan = Map<string, HostCredentialAssignment[]>;

function invalid(field: HostCredentialField, code: string): AppException {
  return new AppException("CREDENTIAL_INVALID", "The credential has problems; see details", 400, { problems: [{ field, code }] });
}

/** Null of one that this server knows from a host alone. */
const kindOf = (kind: string | undefined): HostCredentialKind | null => (kind ? kind as HostCredentialKind : null);

function planned(scope: Scope): PlannedCredential[] {
  return scope.credentials.map((row) => ({
    id: row.id, name: row.name, kind: row.kind as HostCredentialKind, target: row.target, targets: scope.targets.get(row.id) ?? [],
  }));
}

/** A row whose host has nothing to remove: nothing was ever sent, or the host itself said that it did not take it. */
function nothingThere(state: HostCredentialStateRow): boolean {
  return state.wanted && notHeld(state);
}

function wantedOn(plan: Plan, hostId: string): HostCredentialAssignment[] {
  return (plan.get(hostId) ?? []).filter(({ outcome }) => outcome !== "overridden");
}

/**
 * What counts towards a host's limit: what it should have, and what it still has to remove of what this server gave it.
 * ⚠ NOT WHAT THE HOST ALONE NAMES, also after a person accepted that: a tag's credential would be refused for all its hosts.
 */
function heldBy(scope: Scope, plan: Plan, hostId: string): number {
  const held = new Set(wantedOn(plan, hostId).map(({ credentialId }) => credentialId));
  for (const state of scope.states) if (state.hostId === hostId && !nothingThere(state) && !onlyNamed(state) && state.kind !== "") held.add(state.credentialId);
  return held.size;
}

/** The hosts a change would take past the limit. A host already past it does not stop a change that adds nothing there. */
function overfull(before: Scope, after: Scope): Set<string> {
  const [was, will] = [planHostCredentials(planned(before), before.hosts), planHostCredentials(planned(after), after.hosts)];
  return new Set(after.hosts.map(({ id }) => id).filter((id) => {
    const held = heldBy(after, will, id);
    return held > HOST_CREDENTIAL_LIMITS.perHost && held > heldBy(before, was, id);
  }));
}

/** What becomes of each credential on each host when `before` becomes `after`. */
function effectsOf(before: Scope, after: Scope): CredentialEffect[] {
  const [was, will] = [planHostCredentials(planned(before), before.hosts), planHostCredentials(planned(after), after.hosts)];
  const outcomes = (plan: Plan, hostId: string) => new Map((plan.get(hostId) ?? []).map(({ credentialId, outcome }) => [credentialId, outcome]));
  return after.hosts.flatMap(({ id: hostId, label }) => {
    const [from, to] = [outcomes(was, hostId), outcomes(will, hostId)];
    return [...new Set([...from.keys(), ...to.keys()])].flatMap((credentialId) => {
      const [old, row] = [before, after].map(({ credentials }) => credentials.find(({ id }) => id === credentialId));
      const effect = (change: CredentialEffect["change"]): CredentialEffect => ({ change, hostId: hostId || null, label, credentialId, name: (row ?? old)?.name ?? "" });
      const [had, has] = [from.get(credentialId), to.get(credentialId)];
      const wanted = has === "deliver" || has === "conflict";
      const moved: CredentialEffect[] = had === has ? []
        : has === "deliver" ? [effect("receives")]
          : has === "conflict" ? [effect("clashes")]
            : had === "deliver" || had === "conflict" ? [effect("loses")] : [];
      return old && row && wanted && row.replaceExisting && !old.replaceExisting ? [...moved, effect("replaces")] : moved;
    });
  });
}

/** As if no host were a computer of a desktop app: it may stop being one. */
function allEligible(scope: Scope): Scope {
  return { ...scope, hosts: scope.hosts.map((host) => ({ ...host, eligible: true })) };
}

/**
 * The hosts that would hold a credential, or could come to hold one, that they were not to be sent before.
 *
 * ⚠ NOT ONLY WHERE ONE IS SENT NOW. One that clashes or is overridden goes out as soon as what is in its way is gone, and
 * taking a tag off, deleting another credential or changing its targets does that. So a host counts as soon as one is
 * assigned to it, and again when one that waited is sent. A computer of a desktop app counts too: it may stop being one.
 */
function gaining(before: Scope, after: Scope): string[] {
  const outcomes = (scope: Scope): Plan => planHostCredentials(planned(scope), allEligible(scope).hosts);
  const [was, will] = [outcomes(before), outcomes(after)];
  const replaces = new Set(after.credentials.filter(({ id, replaceExisting }) => replaceExisting && before.credentials.some((old) => old.id === id && !old.replaceExisting)).map(({ id }) => id));
  return after.hosts.map(({ id }) => id).filter((hostId) => hostId !== "" && (will.get(hostId) ?? []).some(({ credentialId, outcome }) => {
    const had = was.get(hostId)?.find((one) => one.credentialId === credentialId)?.outcome;
    return had === undefined || (had !== outcome && had !== "deliver") || replaces.has(credentialId);
  }));
}

/** What a credential starts from, in an order that does not change by itself. */
function assignmentOf(scope: Scope, id: string): unknown {
  const row = scope.credentials.find((entry) => entry.id === id);
  return { replaceExisting: row?.replaceExisting ?? null, targets: (scope.targets.get(id) ?? []).map((target) => JSON.stringify(target)).sort() };
}

function carryingOf({ targets }: Scope, tags: readonly string[]): string[] {
  const carrying = new Set([...targets.values()].flat().flatMap((target) => ("tag" in target ? [target.tag] : [])));
  return tags.filter((tag) => carrying.has(tag));
}

function targetsOf(targets: readonly { tag?: string; hostId?: string }[]): HostCredentialTarget[] {
  return targets.map(({ tag, hostId }) => {
    if ((tag === undefined) === (hostId === undefined)) throw invalid("targets", "CREDENTIAL_TARGETS_INVALID");
    return tag !== undefined ? { tag } : { hostId: hostId!.toLowerCase() };
  });
}

/**
 * The values a scope keeps for its hosts, where they go, and how each stands there (`docs/CONTRACTS.md` C8).
 *
 * ⚠ A VALUE LEAVES ONLY THROUGH `itemsFor`, towards the host it is for. Nothing else here returns one, puts one in
 * an error or logs one, not even its length.
 *
 * Every change of a scope's credentials or its hosts' tags runs under the scope's lock, so what was judged is what is
 * written. The lock is per process, as the agent registry is: one API process serves a database.
 */
export class HostCredentialsService implements HostCredentialGate {
  private readonly logger = new ProductLogger(HostCredentialsService.name);
  private readonly lock = new KeyedMutex();
  private delivery: HostCredentialDelivery | null = null;
  private machineGuard: ((organizationId: string, hostIds: readonly string[]) => Promise<void>) | null = null;

  constructor(private readonly dataSource: DataSource, private readonly hosts: Pick<HostsService, "desktopShared"> & Partial<Pick<HostsService, "clockBehind">>) {}

  /** Called once at startup by what sends credentials to agents. */
  setDelivery(delivery: HostCredentialDelivery): void {
    this.delivery = delivery;
  }

  /** Called once by the VM module: throws when one of these hosts is a machine from settings that no person confirmed. */
  setMachineGuard(guard: (organizationId: string, hostIds: readonly string[]) => Promise<void>): void {
    this.machineGuard = guard;
  }

  /** What a key may not do although it may grant (`gains`: `gaining`), and then the word to whoever asked what it changes. */
  private async judged(organizationId: string, granter: CredentialGranter, effects: readonly CredentialEffect[], gains: readonly string[], now: unknown): Promise<void> {
    if (!granter.mayGrant(organizationId) && gains.length > 0) await this.machineGuard?.(organizationId, [...new Set(gains)]);
    granter.shown?.(effects, now);
  }

  async list(organizationId: string): Promise<HostCredentialList> {
    const scope = await this.withSessions(await this.load(organizationId));
    const known = new Set(scope.credentials.map(({ id }) => id));
    const left = new Map<string, HostCredentialList["withdrawing"][number]>();
    for (const state of scope.states) {
      if (known.has(state.credentialId)) continue;
      const entry = left.get(state.credentialId) ?? { id: state.credentialId, name: state.credentialName, kind: kindOf(state.kind), hosts: [] };
      entry.hosts.push(this.hostView(scope, state.hostId, state, undefined));
      left.set(state.credentialId, entry);
    }
    return { credentials: this.views(scope), withdrawing: [...left.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  }

  async create(organizationId: string, dto: Omit<HostCredentialInput, "targets"> & { targets: readonly { tag?: string; hostId?: string }[] }, createdBy: string | null): Promise<HostCredentialView> {
    const input: HostCredentialInput = { ...dto, targets: targetsOf(dto.targets) };
    const problems = hostCredentialProblems(input);
    if (problems.length > 0) throw new AppException("CREDENTIAL_INVALID", "The credential has problems; see details", 400, { problems });
    return this.change(organizationId, async (before) => this.making(before, organizationId, input, createdBy));
  }

  private making(before: Scope, organizationId: string, input: HostCredentialInput, createdBy: string | null): Change {
    if (before.credentials.some(({ name }) => name === input.name)) throw new AppException("CREDENTIAL_NAME_TAKEN", "A credential with this name is already defined", 409);
    if (before.credentials.length >= HOST_CREDENTIAL_LIMITS.credentials) {
      throw new AppException("CREDENTIAL_LIMIT", `A scope defines at most ${HOST_CREDENTIAL_LIMITS.credentials} credentials`, 409);
    }
    const id = randomUUID();
    const now = new Date();
    const row = this.dataSource.manager.create(HostCredential, {
      id, organizationId, name: input.name, kind: input.kind,
      target: input.kind === "file" ? hostCredentialPath(input.target) : input.target,
      replaceExisting: input.replaceExisting === true,
      secret: sealCredential({ id, organizationId }, input.value ?? ""),
      revision: randomUUID(), createdBy, createdAt: now, updatedAt: now,
    });
    const after = this.assigned({ ...before, credentials: [...before.credentials, row] }, before, id, input.targets);
    return { after, id, write: async (manager) => {
      await manager.insert(HostCredential, row);
      await this.writeTargets(manager, id, input.targets);
    } };
  }

  // ---------------------------------------------------------------- a value that a person enters later (docs/CONTRACTS.md C12)

  /**
   * What the value would do as things are now. Refuses what could not be stored: a taken name, a host that is gone. With
   * `judge` also what may pass by itself, a host that is full or a machine nobody confirmed. Writes nothing.
   */
  async awaited(organizationId: string, asked: AwaitedCredential, judge = false): Promise<AwaitedPlan> {
    const before = await this.load(organizationId);
    const change = this.entering(before, organizationId, asked, undefined, null);
    if (judge) await this.judgeAwaited(organizationId, before, change);
    const { after, id } = change;
    const row = this.find(after, id!);
    const plan = planHostCredentials(planned(after), after.hosts);
    const full = overfull(before, after);
    return {
      credential: { id: row.id, name: row.name, kind: row.kind as HostCredentialKind, target: row.target, replaceExisting: row.replaceExisting, targets: after.targets.get(row.id) ?? [] },
      hosts: after.hosts.flatMap(({ id: hostId, label }) => {
        const outcome = plan.get(hostId)?.find(({ credentialId }) => credentialId === row.id)?.outcome;
        return outcome ? [{ hostId, label, outcome, full: full.has(hostId) }] : [];
      }),
    };
  }

  /**
   * Judges the value and answers what stores it in the caller's transaction. ⚠ ONLY INSIDE `writing`, which the caller holds from
   * before this until it has committed; then `delivered`. ⚠ Everything is read here: SQLite has one connection, and a read
   * beside the transaction would wait for it for ever.
   */
  async entry(organizationId: string, asked: AwaitedCredential, value: string, enteredBy: string): Promise<(manager: EntityManager) => Promise<{ id: string; changed: string[] }>> {
    const before = await this.load(organizationId);
    const change = this.entering(before, organizationId, asked, value, enteredBy);
    await this.judgeAwaited(organizationId, before, change);
    return async (manager) => {
      await change.write(manager);
      return { id: change.id!, changed: await this.settle(manager, change.after) };
    };
  }

  /** What an `entry` changed is committed: tells the delivery. */
  delivered(hostIds: readonly string[]): void {
    this.announce(hostIds);
  }

  private entering(before: Scope, organizationId: string, asked: AwaitedCredential, value: string | undefined, enteredBy: string | null): Change {
    if (asked.id === null) {
      const input: HostCredentialInput = { ...asked.input, targets: targetsOf(asked.input.targets), ...(value === undefined ? {} : { value }) };
      const problems = hostCredentialProblems(input, value === undefined);
      if (problems.length > 0) throw new AppException("CREDENTIAL_INVALID", "The credential has problems; see details", 400, { problems });
      return this.making(before, organizationId, input, enteredBy);
    }
    const row = this.find(before, asked.id);
    // Where it goes stays as it is, as an edit that gives only a value leaves it.
    const next = value === undefined ? {} : { secret: sealCredential(row, value), revision: randomUUID(), updatedAt: new Date() };
    return {
      after: { ...before, credentials: before.credentials.map((entry) => (entry.id === row.id ? { ...entry, ...next } : entry)) },
      id: row.id,
      write: async (manager) => { await manager.update(HostCredential, { id: row.id }, next); },
    };
  }

  private async judgeAwaited(organizationId: string, before: Scope, { after }: Change): Promise<void> {
    const full = overfull(before, after);
    if (full.size > 0) throw this.hostsFull(after, full);
    await this.judged(organizationId, CHOSEN_BY_KEY, effectsOf(before, after), gaining(before, after), null);
  }

  /** Changes where a credential goes and, only when one is given, its value. */
  async update(organizationId: string, id: string, dto: Omit<HostCredentialUpdate, "targets"> & { targets: readonly { tag?: string; hostId?: string }[] }, granter?: CredentialGranter): Promise<HostCredentialView> {
    const targets = targetsOf(dto.targets);
    return this.change(organizationId, async (before) => {
      const row = this.find(before, id);
      const kind = row.kind as HostCredentialKind;
      // Workflows, people and the agent's own record know it by these; a different one is a new credential.
      for (const field of ["name", "kind", "target"] as const) {
        const asked = field === "target" && kind === "file" && dto.target !== undefined ? hostCredentialPath(dto.target) : dto[field];
        if (asked !== undefined && asked !== row[field]) throw invalid(field, "CREDENTIAL_FIXED");
      }
      const replaceExisting = dto.replaceExisting ?? row.replaceExisting;
      const problems = hostCredentialProblems({ name: row.name, kind, target: row.target, replaceExisting, targets, ...(dto.value !== undefined ? { value: dto.value } : {}) }, true);
      if (problems.length > 0) throw new AppException("CREDENTIAL_INVALID", "The credential has problems; see details", 400, { problems });
      const next = {
        replaceExisting, updatedAt: new Date(),
        ...(dto.value !== undefined ? { secret: sealCredential(row, dto.value), revision: randomUUID() } : {}),
      };
      const credentials = before.credentials.map((entry) => (entry.id === row.id ? { ...entry, ...next } : entry));
      return {
        after: this.assigned({ ...before, credentials }, before, row.id, targets),
        id: row.id,
        now: assignmentOf(before, row.id),
        // What failed because a file was in the way is tried again once replacing it is allowed.
        retry: replaceExisting !== row.replaceExisting,
        write: async (manager) => {
          await manager.update(HostCredential, { id: row.id }, next);
          await manager.delete(HostCredentialTargetRow, { credentialId: row.id });
          await this.writeTargets(manager, row.id, targets);
        },
      };
    }, granter);
  }

  /** Deletes a credential. The hosts it was sent to stay listed until each confirms the removal. */
  async remove(organizationId: string, id: string, granter?: CredentialGranter): Promise<HostCredentialView> {
    let removed: HostCredentialView | undefined;
    await this.change(organizationId, async (before) => {
      const row = this.find(before, id);
      removed = this.views(before).find((view) => view.id === row.id);
      return {
        after: { ...before, credentials: before.credentials.filter((entry) => entry.id !== row.id) },
        id: null,
        now: assignmentOf(before, row.id),
        write: async (manager) => { await manager.delete(HostCredential, { id: row.id }); },
      };
    }, granter);
    return removed!;
  }

  /** Which hosts an assignment would reach and what would become of it there, worked out as a save would. */
  async preview(organizationId: string, dto: { id?: string; kind?: HostCredentialKind; target?: string; targets: readonly { tag?: string; hostId?: string }[] }): Promise<HostCredentialPreview> {
    const targets = targetsOf(dto.targets);
    const before = await this.load(organizationId);
    const stored = dto.id === undefined ? null : this.find(before, dto.id);
    const target = dto.target ?? "";
    const row: HostCredential = stored ?? this.dataSource.manager.create(HostCredential, {
      // Without a kind and a target it clashes with nothing: no variable has an empty name.
      id: randomUUID(), organizationId, name: "", kind: dto.kind ?? "env", target: dto.kind === "file" ? hostCredentialPath(target) : target, secret: "", revision: randomUUID(),
    });
    const problems = hostCredentialProblems({ name: row.name, kind: row.kind as HostCredentialKind, target: row.target, targets }, true).filter(({ field }) => field === "targets");
    if (problems.length > 0) throw new AppException("CREDENTIAL_INVALID", "The credential has problems; see details", 400, { problems });
    const after = this.assigned({ ...before, credentials: stored ? before.credentials : [...before.credentials, row] }, before, row.id, targets);
    const plan = planHostCredentials(planned(after), after.hosts);
    const full = overfull(before, after);
    return {
      hosts: after.hosts.flatMap(({ id, label }) => {
        const outcome = plan.get(id)?.find(({ credentialId }) => credentialId === row.id)?.outcome;
        return outcome ? [{ hostId: id, label, outcome, full: full.has(id) }] : [];
      }),
    };
  }

  // ---------------------------------------------------------------- what the hosts ask (`HostCredentialGate`)

  writing<T>(organizationIds: readonly string[], work: () => Promise<T>): Promise<T> {
    return this.lock.run(organizationIds, work);
  }

  async judgeTags(organizationId: string, hostId: string | null, added: readonly string[], tags: readonly string[], granter: CredentialGranter): Promise<void> {
    const before = await this.load(organizationId);
    const carried = carryingOf(before, added);
    if (carried.length > 0) {
      await assertGrants(granter, organizationId, {
        code: "TAG_GRANTS_CREDENTIALS", message: "This tag gives a host credentials: a signed-in fleet administrator has to add it", status: 403, details: { tags: carried },
      });
    }
    const hosts = hostId === null
      ? [...before.hosts, { id: "", label: "", tags: [...tags], eligible: true }]
      : before.hosts.map((host) => (host.id === hostId ? { ...host, tags: [...tags] } : host));
    const after = { ...before, hosts };
    // A tag that goes may have been all that kept another credential from being sent (`planHostCredentials`): taking it
    // off then hands that one out, as adding a tag does.
    if (carried.length === 0 && effectsOf(allEligible(before), allEligible(after)).some(({ change }) => change === "receives")) {
      const off = (before.hosts.find(({ id }) => id === hostId)?.tags ?? []).filter((tag) => !tags.includes(tag));
      await assertGrants(granter, organizationId, {
        code: "TAG_GRANTS_CREDENTIALS", message: "Without this tag the host would receive another credential: a signed-in fleet administrator has to take it off", status: 403, details: { tags: carryingOf(before, off) },
      });
    }
    const full = overfull(before, after);
    if (full.size > 0) throw this.hostsFull(after, full);
    await this.judged(organizationId, granter, effectsOf(before, after), gaining(before, after), before.hosts.find(({ id }) => id === hostId)?.tags ?? null);
  }

  async judgeHandOut(organizationId: string, hostId: string, granter: CredentialGranter): Promise<void> {
    const scope = await this.load(organizationId);
    const label = scope.hosts.find(({ id }) => id === hostId)?.label ?? "";
    const effects = wantedOn(planHostCredentials(planned(scope), scope.hosts), hostId).map(({ credentialId, outcome }): CredentialEffect => ({
      change: outcome === "conflict" ? "clashes" : "receives", hostId, label, credentialId, name: this.find(scope, credentialId).name,
    }));
    await this.judged(organizationId, granter, effects, effects.length > 0 ? [hostId] : [], null);
  }

  async carrying(organizationId: string, tags: readonly string[]): Promise<string[]> {
    return tags.length === 0 ? [] : carryingOf(await this.load(organizationId), tags);
  }

  /** The host is already written: what fails here is made up for by the next change, and the list shows the plan meanwhile. */
  async settled(organizationId: string): Promise<void> {
    try {
      const scope = await this.load(organizationId);
      if (scope.credentials.length === 0 && scope.states.length === 0) return;
      this.announce(await this.dataSource.transaction((manager) => this.settle(manager, scope)));
    } catch (error) {
      this.logger.warn(`Settle host credentials failed: ${error instanceof Error ? error.name : "error"}`);
    }
  }

  async receives(organizationId: string, hostId: string, orHolds = false): Promise<boolean> {
    const scope = await this.load(organizationId);
    if ((planHostCredentials(planned(scope), scope.hosts).get(hostId) ?? []).length > 0) return true;
    return orHolds && scope.states.some((state) => state.hostId === hostId && !nothingThere(state));
  }

  /**
   * What one host should have, values included, for its agent alone. `held` has the ones that clash with
   * another, without a value: nothing new is sent for them, and what the host already has of them stays.
   */
  async itemsFor(organizationId: string, hostId: string): Promise<{ items: HostCredentialItem[]; held: HostCredentialItem[] }> {
    const scope = await this.load(organizationId);
    const items: HostCredentialItem[] = [];
    const held: HostCredentialItem[] = [];
    for (const { credentialId, outcome } of wantedOn(planHostCredentials(planned(scope), scope.hosts), hostId)) {
      const row = this.find(scope, credentialId);
      const item = { id: row.id, revision: row.revision, name: row.name, kind: row.kind as HostCredentialKind, target: row.target, replaceExisting: row.replaceExisting };
      if (outcome === "conflict") { held.push(item); continue; }
      const value = openCredential(row);
      items.push({ ...item, ...(value === null ? { unreadable: true as const } : { value }) });
    }
    return { items, held };
  }

  /**
   * How each host that should have any credential stands: `failed` when one could not be delivered or clashes,
   * else `waiting` when one is not there yet, else `applied`. A host that should have none is not in it. `listed`:
   * something of it comes with the agent's list, and is not a sign-in alone.
   */
  async standing(organizationId: string): Promise<Map<string, HostStanding>> {
    const scope = await this.load(organizationId);
    const plan = planHostCredentials(planned(scope), scope.hosts);
    const standing = new Map<string, HostStanding>();
    for (const { id } of scope.hosts) {
      const wanted = wantedOn(plan, id);
      if (wanted.length === 0) continue;
      const states = wanted.map(({ credentialId }) => {
        const row = scope.states.find((state) => state.hostId === id && state.credentialId === credentialId);
        return row?.wanted ? row.state : "waiting";
      });
      standing.set(id, {
        // One that is sent nothing until a person says so is no host to wait for.
        state: scope.states.some((state) => state.hostId === id && state.unknownRevision !== null) || states.some((state) => state !== "waiting" && state !== "applied") ? "failed" : states.includes("waiting") ? "waiting" : "applied",
        listed: wanted.some(({ credentialId }) => this.find(scope, credentialId).kind !== "login"),
      });
    }
    return standing;
  }

  // ---------------------------------------------------------------- one host, and once more

  /** The names and states on one host, and what would stay there if it were deleted now. */
  async onHost(organizationId: string, hostId: string): Promise<HostCredentialsOnHost> {
    const scope = await this.withSessions(await this.load(organizationId));
    const plan = planHostCredentials(planned(scope), scope.hosts).get(hostId) ?? [];
    const states = scope.states.filter((state) => state.hostId === hostId);
    const ids = new Set([...plan.map(({ credentialId }) => credentialId), ...states.map(({ credentialId }) => credentialId)]);
    const credentials = [...ids].map((id) => {
      const row = scope.credentials.find((entry) => entry.id === id);
      const state = states.find(({ credentialId }) => credentialId === id);
      const { hostId: _host, label: _label, ...stands } = this.hostView(scope, hostId, state, plan.find(({ credentialId }) => credentialId === id));
      return { id, name: row?.name ?? state?.credentialName ?? "", kind: kindOf(row?.kind ?? state?.kind), ...stands };
    });
    return {
      credentials: credentials.sort((a, b) => a.name.localeCompare(b.name)),
      leftBehind: this.delivery?.reaches(hostId) ? [] : await credentialsLeftOn(this.dataSource.manager, hostId),
    };
  }

  /**
   * Sends a credential once more, or asks once more for its removal, on one host or on all it stands on. The host is
   * sent its whole list. One that is away is sent it when it connects.
   *
   * ⚠ THIS IS ALSO WHAT ACCEPTS THAT A HOST HAS VALUES THIS SERVER NEVER GAVE IT: from here on they are replaced and taken
   * away like its own.
   */
  async apply(organizationId: string, id: string, hostId?: string, granter?: CredentialGranter): Promise<HostCredentialApplied> {
    const credentialId = id.toLowerCase();
    const answer = await this.lock.run([organizationId], async () => {
      const before = await this.load(organizationId);
      const states = before.states.filter((state) => state.credentialId === credentialId);
      const row = before.credentials.find((entry) => entry.id === credentialId);
      const [name, kind] = row ? [row.name, row.kind] : [states[0]?.credentialName, states[0]?.kind];
      if (name === undefined) throw new AppException("CREDENTIAL_NOT_FOUND", "Credential not found", 404);
      const asked = hostId === undefined ? states : states.filter((state) => state.hostId === hostId.toLowerCase());
      if (hostId !== undefined && asked.length === 0) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      if (granter) {
        const effects = this.sentAgain(before, credentialId, asked);
        const gains = effects.flatMap(({ change, hostId: at }) => (change === "again" && at !== null ? [at] : []));
        await this.judged(organizationId, granter, effects, gains, assignmentOf(before, credentialId));
      }
      const changedAt = new Date();
      for (const { hostId: at, wanted, state, code } of asked) {
        // What works stays as it is; a clash is not the host's to end.
        if (state === "applied" || state === "conflict" || (state === "withdrawing" && code === null)) continue;
        await this.dataSource.manager.update(HostCredentialStateRow, { hostId: at, credentialId }, { state: wanted ? "waiting" : "withdrawing", code: null, changedAt });
      }
      await this.accept(organizationId, new Set(asked.map((state) => state.hostId)));
      const now = await this.withSessions(await this.load(organizationId));
      const hosts = now.states.filter((state) => state.credentialId === credentialId && asked.some((one) => one.hostId === state.hostId));
      return { id: credentialId, name, kind: kindOf(kind), hosts: hosts.map((state) => this.hostView(now, state.hostId, state, undefined)) };
    });
    this.delivery?.again(answer.hosts.map((host) => host.hostId), credentialId);
    return answer;
  }

  /** What sending this credential again to these hosts does. ⚠ ON A HOST WITH VALUES THIS SERVER NEVER GAVE IT, to all it has. */
  private sentAgain(scope: Scope, credentialId: string, asked: readonly HostCredentialStateRow[]): CredentialEffect[] {
    return asked.flatMap(({ hostId }) => {
      const here = scope.states.filter((state) => state.hostId === hostId);
      const accepted = here.some(({ unknownRevision }) => unknownRevision !== null);
      const label = scope.hosts.find(({ id }) => id === hostId)?.label ?? "";
      return here.filter((state) => accepted || state.credentialId === credentialId)
        .map((state) => ({ change: state.wanted ? "again" as const : "loses" as const, hostId, label, credentialId: state.credentialId, name: state.credentialName }));
    });
  }

  /**
   * ⚠ WHERE THE HOST WAS SIGNED IN IT IS SIGNED IN AGAIN: it cannot say with whose key, so `applied` is only what this
   * database remembers, and the key on the host may be newer.
   */
  private async accept(organizationId: string, hostIds: ReadonlySet<string>): Promise<void> {
    const scope = await this.load(organizationId);
    const stopped = new Set(scope.states.filter(({ hostId, unknownRevision }) => unknownRevision !== null && hostIds.has(hostId)).map(({ hostId }) => hostId));
    if (stopped.size === 0) return;
    const changedAt = new Date();
    await this.dataSource.transaction(async (manager) => {
      for (const row of scope.states) {
        if (!stopped.has(row.hostId)) continue;
        const next = {
          ...(row.unknownRevision !== null ? { appliedRevision: row.unknownRevision, unknownRevision: null, tries: Math.max(1, row.tries) } : {}),
          ...(row.code === HELD_UNKNOWN || (row.kind === "login" && row.wanted && row.state === "applied") ? { state: row.wanted ? "waiting" : "withdrawing", code: null, changedAt } : {}),
        };
        if (Object.keys(next).length === 0) continue;
        await manager.update(HostCredentialStateRow, { hostId: row.hostId, credentialId: row.credentialId }, next);
        Object.assign(row, next);
      }
      // One that clashes said that it was stopped, and clashes still.
      await this.settle(manager, scope);
    });
  }

  // ---------------------------------------------------------------- one change

  private async change(
    organizationId: string,
    judge: (before: Scope) => Promise<Change>,
    granter?: CredentialGranter,
  ): Promise<HostCredentialView> {
    const { view, changed } = await this.lock.run([organizationId], async () => {
      const before = await this.load(organizationId);
      const { after, id, now: from, retry, write } = await judge(before);
      const full = overfull(before, after);
      if (full.size > 0) throw this.hostsFull(after, full);
      if (granter) await this.judged(organizationId, granter, effectsOf(before, after), gaining(before, after), from);
      const changed = await this.dataSource.transaction(async (manager) => {
        await write(manager);
        return this.settle(manager, after, retry ? id : null);
      });
      const now = await this.withSessions(await this.load(organizationId));
      return { view: this.views(now).find((entry) => entry.id === id), changed };
    });
    this.announce(changed);
    return view as HostCredentialView;
  }

  /** Brings the state rows to what the plan says. Returns the hosts whose rows changed. */
  private async settle(manager: EntityManager, scope: Scope, retryId: string | null = null): Promise<string[]> {
    const plan = planHostCredentials(planned(scope), scope.hosts);
    const changed = new Set<string>();
    const changedAt = new Date();
    for (const host of scope.hosts) {
      const rows = new Map(scope.states.filter((state) => state.hostId === host.id).map((state) => [state.credentialId, state]));
      for (const { credentialId, outcome } of wantedOn(plan, host.id)) {
        const { name, revision, kind, target } = this.find(scope, credentialId);
        const row = rows.get(credentialId);
        rows.delete(credentialId);
        const conflict = outcome === "conflict";
        const next = { wanted: true, wantedRevision: revision, state: conflict ? "conflict" : "waiting", code: conflict ? "CREDENTIAL_CONFLICT" : null, changedAt };
        if (!row) await manager.insert(HostCredentialStateRow, { hostId: host.id, credentialId, credentialName: name, kind, target, appliedRevision: null, tries: 0, ...next });
        else if (!row.wanted || row.wantedRevision !== revision || conflict !== (row.state === "conflict") || (retryId === credentialId && row.appliedRevision !== revision)) {
          await manager.update(HostCredentialStateRow, { hostId: host.id, credentialId }, { ...next, tries: Math.min(row.tries, 1) });
        } else continue;
        changed.add(host.id);
      }
      for (const row of rows.values()) {
        const at = { hostId: host.id, credentialId: row.credentialId };
        if (nothingThere(row)) await manager.delete(HostCredentialStateRow, at);
        else if (row.wanted) await manager.update(HostCredentialStateRow, at, { wanted: false, wantedRevision: null, state: "withdrawing", code: null, tries: Math.min(row.tries, 1), changedAt });
        else continue;
        changed.add(host.id);
      }
    }
    return [...changed];
  }

  /** After the write: a delivery that fails must not undo a saved change. */
  private announce(hostIds: readonly string[]): void {
    if (hostIds.length === 0 || !this.delivery) return;
    void Promise.resolve().then(() => this.delivery?.changed(hostIds)).catch((error: unknown) => {
      this.logger.warn(`Deliver changed credentials failed hosts=${hostIds.length}: ${error instanceof Error ? error.name : "error"}`);
    });
  }

  private async writeTargets(manager: EntityManager, credentialId: string, targets: readonly HostCredentialTarget[]): Promise<void> {
    if (targets.length === 0) return;
    await manager.insert(HostCredentialTargetRow, targets.map((target) => ({
      id: randomUUID(), credentialId, tag: "tag" in target ? target.tag : null, hostId: "hostId" in target ? target.hostId : null,
    })));
  }

  // ---------------------------------------------------------------- reading

  private async load(organizationId: string): Promise<Scope> {
    const { manager } = this.dataSource;
    const [credentials, targetRows, hosts, states] = await Promise.all([
      manager.find(HostCredential, { where: { organizationId }, order: { name: "ASC" } }),
      manager.find(HostCredentialTargetRow, { where: { credential: { organizationId } } }),
      manager.find(Host, { where: { organizationId }, select: { id: true, label: true, tags: true }, order: { sortOrder: "ASC", label: "ASC" } }),
      manager.find(HostCredentialStateRow, { where: { host: { organizationId } } }),
    ]);
    const shared = await this.hosts.desktopShared(hosts.map(({ id }) => id));
    const targets = new Map<string, HostCredentialTarget[]>();
    for (const { credentialId, tag, hostId } of targetRows) {
      const list = targets.get(credentialId) ?? [];
      if (tag !== null) list.push({ tag });
      else if (hostId !== null) list.push({ hostId });
      targets.set(credentialId, list);
    }
    return { credentials, targets, hosts: hosts.map(({ id, label, tags }) => ({ id, label, tags: tags ?? [], eligible: !shared.has(id) })), states };
  }

  private find(scope: Scope, id: string): HostCredential {
    const row = scope.credentials.find((entry) => entry.id === id.toLowerCase());
    if (!row) throw new AppException("CREDENTIAL_NOT_FOUND", "Credential not found", 404);
    return row;
  }

  /** `scope` with one credential's targets set, each host checked to be this scope's and able to receive one. */
  private assigned(scope: Scope, before: Scope, id: string, targets: readonly HostCredentialTarget[]): Scope {
    for (const target of targets) {
      if (!("hostId" in target)) continue;
      const host = before.hosts.find((entry) => entry.id === target.hostId);
      if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      if (!host.eligible) throw invalid("targets", "CREDENTIAL_HOST_DESKTOP");
    }
    return { ...scope, targets: new Map(before.targets).set(id, [...targets]) };
  }

  private hostsFull(scope: Scope, full: ReadonlySet<string>): AppException {
    return new AppException("CREDENTIAL_LIMIT", `A host holds at most ${HOST_CREDENTIAL_LIMITS.perHost} credentials, counting those being withdrawn`, 409, {
      hosts: scope.hosts.filter(({ id }) => full.has(id)).map(({ id, label }) => ({ id, label })),
    });
  }

  private views(scope: Scope): HostCredentialView[] {
    const plan = planHostCredentials(planned(scope), scope.hosts);
    return scope.credentials.map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind as HostCredentialKind,
      target: row.target,
      replaceExisting: row.replaceExisting,
      revision: row.revision,
      code: openCredential(row) === null ? "CREDENTIAL_UNREADABLE" : null,
      targets: scope.targets.get(row.id) ?? [],
      hosts: scope.hosts.flatMap((host) => {
        const state = scope.states.find((entry) => entry.hostId === host.id && entry.credentialId === row.id);
        const assignment = plan.get(host.id)?.find((entry) => entry.credentialId === row.id);
        return state || assignment ? [this.hostView(scope, host.id, state, assignment)] : [];
      }),
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    }));
  }

  private hostView(scope: Scope, hostId: string, state: HostCredentialStateRow | undefined, assignment: HostCredentialAssignment | undefined): HostCredentialHostView {
    const label = scope.hosts.find((host) => host.id === hostId)?.label ?? "";
    // No row: the plan alone says it. A row that could not be written after a tag change shows as waiting too.
    if (!state) {
      const conflict = assignment?.outcome === "conflict";
      return { hostId, label, state: assignment?.outcome === "deliver" ? "waiting" : (assignment?.outcome ?? "waiting"), code: conflict ? "CREDENTIAL_CONFLICT" : null, applied: "none", changedAt: null };
    }
    const revision = scope.credentials.find(({ id }) => id === state.credentialId)?.revision;
    const applied = state.appliedRevision === null ? "none" : state.appliedRevision === revision ? "current" : "old";
    const sessions = this.sessionsWith(scope, state, applied === "current" && state.state === "applied");
    return { hostId, label, state: state.state, code: state.code, applied, changedAt: new Date(state.changedAt).toISOString(), ...(sessions ? { sessions } : {}) };
  }

  /** The open sessions that may have a value of this credential: a session keeps the variables it was started with. */
  private sessionsWith({ credentials, sessions }: Scope, { hostId, credentialId, kind, appliedRevision, changedAt }: HostCredentialStateRow, current: boolean): HostCredentialSessions | null {
    const row = credentials.find(({ id }) => id === credentialId);
    if (appliedRevision === null || kind !== "env") return null;
    // Older than the credential is without it. Of a deleted one the time is no longer known.
    const opened = (sessions?.get(hostId) ?? []).filter((at) => !row || at >= new Date(row.createdAt).getTime() - 1000);
    if (opened.length === 0) return null;
    const since = new Date(changedAt).getTime();
    const old = current ? opened.filter((at) => at < since).length : opened.length;
    return { old, current: opened.length - old };
  }

  private async withSessions(scope: Scope): Promise<Scope> {
    const ids = [...new Set(scope.states.filter(({ appliedRevision }) => appliedRevision !== null).map(({ hostId }) => hostId))];
    if (ids.length === 0) return scope;
    const hosts = await this.dataSource.manager.find(Host, { where: { id: In(ids) }, select: { id: true, lastHeartbeat: true } });
    return { ...scope, sessions: new Map(hosts.map(({ id, lastHeartbeat }) => {
      const clock = viewClock({ clockBehindMs: this.hosts.clockBehind?.(id) ?? null });
      // tmux is given no variables, and an engine that does not say when is from before there were any.
      const native = (lastHeartbeat?.sessions ?? []).filter(({ backend, createdAt }) => backend === "native" && createdAt !== undefined);
      return [id, native.map(({ createdAt }) => clock.toServer(createdAt! * 1000))];
    })) };
  }
}
