import { randomUUID } from "node:crypto";
import {
  AI_CLI_IDS, aiCliProblems, aiCliReach, isAiCliId,
  type AiCliApplied, type AiCliHostView, type AiCliId, type AiCliInstallList, type AiCliInstallView, type AiCliPreview, type AiCliTarget,
} from "@pdmux/core";
import type { DataSource, EntityManager } from "typeorm";
import { AiProgram } from "../ai-programs/ai-program.entity";
import { AppException } from "../common/app-exception";
import { KeyedMutex } from "../desktop/keyed-mutex";
import { Host } from "../hosts/host.entity";
import type { HostsService } from "../hosts/hosts.service";
import { ProductLogger } from "../logging/product-logger";
import { AiCliInstall, AiCliInstallStateRow, AiCliInstallTargetRow } from "./ai-cli-install.entity";
import { AI_CLI_RECIPES, type AiCliFile } from "./ai-cli-recipes";
import { nextTryAt } from "./ai-cli-schedule";
import type { VendorReader } from "./vendor-fetch";

/** What the delivery to the hosts subscribes with. */
export interface AiCliDelivery {
  /** What these hosts are to have is no longer what it was, or a person asked for another try. */
  changed(hostIds: readonly string[]): void;
}

/** How long the verified files of a version are taken again without asking the vendor: a check, the save after it, and who checks once more. */
export const AI_CLI_VERIFIED_MS = 10 * 60_000;

interface AiCliRequest { version: string; targets: readonly { tag?: string; hostId?: string }[] }
interface ScopeHost { id: string; label: string; tags: string[]; eligible: boolean }
interface Scope {
  installs: AiCliInstall[];
  targets: Map<string, AiCliTarget[]>;
  hosts: ScopeHost[];
  states: AiCliInstallStateRow[];
}

function invalid(problems: readonly { field: string; code: string }[]): AppException {
  return new AppException("AI_CLI_INVALID", "The install has problems; see details", 400, { problems });
}

function targetsOf(targets: readonly { tag?: string; hostId?: string }[]): AiCliTarget[] {
  return targets.map(({ tag, hostId }) => {
    if ((tag === undefined) === (hostId === undefined)) throw invalid([{ field: "targets", code: "AI_CLI_TARGETS_INVALID" }]);
    return tag !== undefined ? { tag } : { hostId: hostId!.toLowerCase() };
  });
}

function programOf(id: string): AiCliId {
  if (!isAiCliId(id)) throw new AppException("AI_CLI_UNKNOWN", "pdmux does not install this program", 404);
  return id;
}

function notSet(): AppException {
  return new AppException("AI_CLI_NOT_SET", "No version is set for this program", 404);
}

/** What a person sent, judged by everything that needs neither the database nor the vendor. */
function asked(id: string, dto: AiCliRequest): { programId: AiCliId; version: string; targets: AiCliTarget[] } {
  const programId = programOf(id);
  const targets = targetsOf(dto.targets);
  const { version } = dto;
  const problems = aiCliProblems(programId, { version, targets });
  if (problems.length > 0) throw invalid(problems);
  return { programId, version, targets };
}

/** The install that has this very version already: its files were verified, and are not looked up again. */
function pinnedOf(scope: Scope, programId: AiCliId, version: string): AiCliInstall | undefined {
  return scope.installs.find((install) => install.programId === programId && install.version === version);
}

/** Nothing was ever fetched for it, so the host has nothing to remove. */
function neverFetched(row: AiCliInstallStateRow): boolean {
  return row.tries === 0 && row.appliedVersion === null;
}

/**
 * Which version of each AI CLI a scope wants, on which hosts, and how each stands there (`docs/CONTRACTS.md` C10).
 *
 * ⚠ THE VENDOR IS ASKED ONCE, WHEN ANOTHER VERSION IS CHECKED OR SAVED. The hashes that were verified then are what every host
 * compares with. Saving the same version again, to change where it goes, asks nobody and keeps them, so nothing here
 * can replace a hash that a host found not to match.
 *
 * Every change of a scope runs under the scope's lock, and the lock is per process, as the agent registry is.
 */
export class AiCliInstallsService {
  private readonly logger = new ProductLogger(AiCliInstallsService.name);
  private readonly lock = new KeyedMutex();
  private readonly previews = new KeyedMutex();
  /** By program and version. Only what verified stays; two who ask at once share the question. */
  private readonly verified = new Map<string, { until: number; files: Promise<AiCliFile[]> }>();
  private delivery: AiCliDelivery | null = null;

  constructor(
    private readonly dataSource: DataSource, private readonly hosts: Pick<HostsService, "desktopShared">, private readonly vendor: VendorReader,
    private readonly now: () => number = Date.now,
  ) {}

  /** Called once at startup by what sends the lists to agents. */
  setDelivery(delivery: AiCliDelivery): void {
    this.delivery = delivery;
  }

  writing<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.lock.run([organizationId], work);
  }

  async list(organizationId: string): Promise<AiCliInstallList> {
    const scope = await this.load(organizationId);
    return {
      installs: scope.installs.map((install) => this.view(scope, install)),
      removing: AI_CLI_IDS.flatMap((programId) => {
        if (scope.installs.some((install) => install.programId === programId)) return [];
        const hosts = this.hostViews(scope, programId, undefined);
        return hosts.length > 0 ? [{ programId, hosts }] : [];
      }),
    };
  }

  /** The vendor's files of a version, verified. One check of opencode is 18 requests, so an answer is kept for a while. */
  private filesOf(programId: AiCliId, version: string): Promise<AiCliFile[]> {
    const now = this.now();
    for (const [key, { until }] of this.verified) if (until <= now) this.verified.delete(key);
    const key = `${programId} ${version}`;
    const known = this.verified.get(key);
    if (known) return known.files;
    const asked = { until: now + AI_CLI_VERIFIED_MS, files: AI_CLI_RECIPES[programId].resolve(version, this.vendor) };
    this.verified.set(key, asked);
    asked.files.catch(() => { if (this.verified.get(key) === asked) this.verified.delete(key); });
    return asked.files;
  }

  /**
   * What `set` would do with the same input. ⚠ THE SAME CHECKS, the vendor's files included, and nothing is stored or sent.
   * One at a time for a person (`by`): whoever presses again waits for the first answer.
   */
  async preview(organizationId: string, id: string, dto: AiCliRequest, by: string): Promise<AiCliPreview> {
    return this.previews.run([by], () => this.previewed(organizationId, id, dto));
  }

  private async previewed(organizationId: string, id: string, dto: AiCliRequest): Promise<AiCliPreview> {
    const { programId, version, targets } = asked(id, dto);
    const scope = await this.judged(organizationId, programId, targets);
    const stored = pinnedOf(scope, programId, version);
    const recipe = AI_CLI_RECIPES[programId];
    const files = stored?.files ?? (await this.filesOf(programId, version));
    return {
      version, checkedBy: stored?.checkedBy ?? recipe.checkedBy,
      files: files.map(({ platform, size, unpackedSize }) => ({ platform, size, unpackedSize })),
      hosts: scope.hosts.flatMap((host) => {
        const by = aiCliReach(targets, host);
        return by === null ? [] : [{ hostId: host.id, label: host.label, by }];
      }),
    };
  }

  /** Sets the version of a program and where it goes. `before`: the version until now. */
  async set(organizationId: string, id: string, dto: AiCliRequest, createdBy: string | null): Promise<{ before: string | null; install: AiCliInstallView }> {
    const { programId, version, targets } = asked(id, dto);
    const judge = (): Promise<Scope> => this.judged(organizationId, programId, targets);
    const recipe = AI_CLI_RECIPES[programId];
    const same = (scope: Scope): AiCliInstall | undefined => pinnedOf(scope, programId, version);
    // ⚠ BEFORE THE LOCK: a vendor that is slow must not hold up the scope's hosts.
    const files = same(await judge()) ? null : await this.filesOf(programId, version);
    return this.lock.run([organizationId], async () => {
      const scope = await judge();
      const stored = scope.installs.find((install) => install.programId === programId);
      if (files === null && !same(scope)) throw new AppException("AI_CLI_CHANGED", "Somebody else changed this meanwhile; try again", 409);
      const now = new Date();
      const pinned = same(scope) || files === null ? {} : { version, files, checkedBy: recipe.checkedBy, revision: randomUUID() };
      const installId = stored?.id ?? randomUUID();
      const install = Object.assign(new AiCliInstall(), stored ?? { id: installId, organizationId, programId, createdBy, createdAt: now }, { updatedAt: now }, pinned);
      // ⚠ WHAT IS WANTED NOW IS MADE HERE, not read again inside the transaction: the hosts service asks on a connection
      // of its own, and SQLite has one.
      const wanted: Scope = {
        ...scope, installs: [...scope.installs.filter((entry) => entry !== stored), install], targets: new Map(scope.targets).set(installId, targets),
      };
      const changed = await this.dataSource.transaction(async (manager) => {
        if (stored) await manager.update(AiCliInstall, { id: installId }, { ...pinned, updatedAt: now });
        else await manager.insert(AiCliInstall, install);
        await manager.delete(AiCliInstallTargetRow, { installId });
        if (targets.length > 0) {
          await manager.insert(AiCliInstallTargetRow, targets.map((target) => ({
            id: randomUUID(), installId, tag: "tag" in target ? target.tag : null, hostId: "hostId" in target ? target.hostId : null,
          })));
        }
        return this.settle(manager, wanted);
      });
      this.delivery?.changed(changed);
      const after = await this.load(organizationId);
      return { before: stored?.version ?? null, install: this.view(after, after.installs.find((install) => install.id === installId)!) };
    });
  }

  /** Gives up a program. Each host it went to stays listed until it confirms the removal. */
  async remove(organizationId: string, id: string): Promise<{ programId: AiCliId; before: string; hosts: string[] }> {
    const programId = programOf(id);
    return this.lock.run([organizationId], async () => {
      const scope = await this.load(organizationId);
      const install = scope.installs.find((entry) => entry.programId === programId);
      if (!install) throw notSet();
      const changed = await this.dataSource.transaction(async (manager) => {
        await manager.delete(AiCliInstall, { id: install.id });
        return this.settle(manager, { ...scope, installs: scope.installs.filter((entry) => entry !== install) });
      });
      this.delivery?.changed(changed);
      return { programId, before: install.version, hosts: changed };
    });
  }

  /** Starts the tries over on one host, or on all where it did not work. One that is away is sent it when it connects. */
  async apply(organizationId: string, id: string, hostId?: string): Promise<AiCliApplied> {
    const programId = programOf(id);
    return this.lock.run([organizationId], async () => {
      const scope = await this.load(organizationId);
      const states = scope.states.filter((state) => state.programId === programId);
      if (states.length === 0 && !scope.installs.some((install) => install.programId === programId)) throw notSet();
      const asked = hostId === undefined ? states : states.filter((state) => state.hostId === hostId.toLowerCase());
      if (hostId !== undefined && asked.length === 0) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      for (const { hostId: at, wantedRevision, state } of asked) {
        if (wantedRevision !== null && state === "failed") await this.dataSource.manager.update(AiCliInstallStateRow, { hostId: at, programId }, { state: "waiting", code: null, tries: 0, changedAt: new Date() });
      }
      const ids = new Set(asked.map((state) => state.hostId));
      this.delivery?.changed([...ids]);
      const now = await this.load(organizationId);
      return { programId, hosts: this.hostViews(now, programId, now.installs.find((install) => install.programId === programId)).filter((host) => ids.has(host.hostId)) };
    });
  }

  /** The scope's hosts or their tags changed. The change is written already: what fails here is made up for by the next. */
  async settled(organizationId: string): Promise<void> {
    try {
      const changed = await this.lock.run([organizationId], async () => {
        const scope = await this.load(organizationId);
        if (scope.installs.length === 0 && scope.states.length === 0) return [];
        return this.dataSource.transaction((manager) => this.settle(manager, scope));
      });
      this.delivery?.changed(changed);
    } catch (error) {
      this.logger.warn(`Settle AI CLI installs failed: ${error instanceof Error ? error.name : "error"}`);
    }
  }

  /** What one host is to have and how each stands there, brought up to date first. Call it under `writing`. */
  async forHost(organizationId: string, hostId: string): Promise<{ installs: AiCliInstall[]; rows: Map<string, AiCliInstallStateRow> }> {
    const scope = await this.load(organizationId);
    const host = scope.hosts.find(({ id }) => id === hostId);
    if (!host) return { installs: [], rows: new Map() };
    await this.settle(this.dataSource.manager, { ...scope, hosts: [host] });
    const rows = await this.dataSource.manager.find(AiCliInstallStateRow, { where: { hostId } });
    return {
      installs: scope.installs.filter((install) => aiCliReach(scope.targets.get(install.id) ?? [], host) !== null),
      rows: new Map(rows.map((row) => [row.programId, row])),
    };
  }

  // ---------------------------------------------------------------- one change

  /** The scope as it is, when these targets may be set in it. */
  private async judged(organizationId: string, programId: AiCliId, targets: readonly AiCliTarget[]): Promise<Scope> {
    const scope = await this.load(organizationId);
    await this.assertOwnCommand(organizationId, programId);
    for (const target of targets) {
      if (!("hostId" in target)) continue;
      const host = scope.hosts.find((entry) => entry.id === target.hostId);
      if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      if (!host.eligible) throw invalid([{ field: "targets", code: "AI_CLI_HOST_DESKTOP" }]);
    }
    return scope;
  }

  /** A scope's own program under the same id with another command is what its workflows start, not the one installed here. */
  private async assertOwnCommand(organizationId: string, programId: AiCliId): Promise<void> {
    const own = await this.dataSource.manager.findOne(AiProgram, { where: { organizationId, programId } });
    if (own && own.spec.command !== AI_CLI_RECIPES[programId].command) {
      throw new AppException("AI_CLI_COMMAND_REPLACED", "An AI program of this scope replaces the command of this one; remove that program first", 409);
    }
  }

  /** Brings the state rows to what the scope wants. Returns the hosts whose rows changed. */
  private async settle(manager: EntityManager, scope: Scope): Promise<string[]> {
    const changed = new Set<string>();
    const changedAt = new Date();
    for (const host of scope.hosts) {
      const rows = new Map(scope.states.filter((state) => state.hostId === host.id).map((state) => [state.programId, state]));
      for (const install of scope.installs) {
        if (aiCliReach(scope.targets.get(install.id) ?? [], host) === null) continue;
        const { programId, revision } = install;
        const row = rows.get(programId);
        rows.delete(programId);
        if (row?.wantedRevision === revision) continue;
        const next = { wantedRevision: revision, state: "waiting", code: null, tries: 0, inUse: null, changedAt };
        if (row) await manager.update(AiCliInstallStateRow, { hostId: host.id, programId }, next);
        else await manager.insert(AiCliInstallStateRow, { hostId: host.id, programId, appliedVersion: null, ...next });
        changed.add(host.id);
      }
      for (const row of rows.values()) {
        if (row.wantedRevision === null) continue;
        const at = { hostId: host.id, programId: row.programId };
        if (neverFetched(row)) await manager.delete(AiCliInstallStateRow, at);
        else await manager.update(AiCliInstallStateRow, at, { wantedRevision: null, state: "removing", code: null, changedAt });
        changed.add(host.id);
      }
    }
    return [...changed];
  }

  // ---------------------------------------------------------------- reading

  private async load(organizationId: string): Promise<Scope> {
    const { manager } = this.dataSource;
    const installs = await manager.find(AiCliInstall, { where: { organizationId } });
    const targetRows = await manager.find(AiCliInstallTargetRow, { where: { install: { organizationId } } });
    const hosts = await manager.find(Host, { where: { organizationId }, select: { id: true, label: true, tags: true }, order: { sortOrder: "ASC", label: "ASC" } });
    const states = await manager.find(AiCliInstallStateRow, { where: { host: { organizationId } } });
    const shared = await this.hosts.desktopShared(hosts.map(({ id }) => id));
    const here = new Set(hosts.map(({ id }) => id));
    const targets = new Map<string, AiCliTarget[]>();
    for (const { installId, tag, hostId } of targetRows) {
      const list = targets.get(installId) ?? [];
      if (tag !== null) list.push({ tag });
      // One that was moved to another account since is not this scope's to name.
      else if (hostId !== null && here.has(hostId)) list.push({ hostId });
      targets.set(installId, list);
    }
    installs.sort((a, b) => AI_CLI_IDS.indexOf(a.programId) - AI_CLI_IDS.indexOf(b.programId));
    return { installs, targets, hosts: hosts.map(({ id, label, tags }) => ({ id, label, tags: tags ?? [], eligible: !shared.has(id) })), states };
  }

  private view(scope: Scope, install: AiCliInstall): AiCliInstallView {
    return {
      programId: install.programId, version: install.version, checkedBy: install.checkedBy, revision: install.revision,
      files: install.files.map(({ platform, size }) => ({ platform, size })),
      targets: scope.targets.get(install.id) ?? [],
      hosts: this.hostViews(scope, install.programId, install),
      createdAt: new Date(install.createdAt).toISOString(), updatedAt: new Date(install.updatedAt).toISOString(),
    };
  }

  private hostViews(scope: Scope, programId: AiCliId, install: AiCliInstall | undefined): AiCliHostView[] {
    return scope.hosts.flatMap((host) => {
      const row = scope.states.find((state) => state.hostId === host.id && state.programId === programId);
      const by = install ? aiCliReach(scope.targets.get(install.id) ?? [], host) : null;
      if (!row && by === null) return [];
      const again = row ? nextTryAt(row) : null;
      return [{
        // No row yet, after a tag change that is still being settled: it waits all the same.
        hostId: host.id, label: host.label, by, state: row?.state ?? "waiting", code: row?.code ?? null,
        version: row?.appliedVersion ?? null, inUse: row?.inUse ?? null, tries: row?.tries ?? 0,
        nextTryAt: again === null ? null : new Date(again).toISOString(), changedAt: row ? new Date(row.changedAt).toISOString() : null,
      }];
    });
  }
}
