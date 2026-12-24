import type { AiCliId, AiCliInstallList } from "@pdmux/core";
import type { ExecResult } from "@pdmux/protocol";
import { In, IsNull, Not, type DataSource } from "typeorm";
import type { HostConnectHandler, HostDisconnectHandler } from "../agents/agent-registry.service";
import { SIGN_IN_QUESTIONS } from "../host-credentials/cli-commands";
import { HostCredentialStateRow } from "../host-credentials/host-credential.entity";
import type { HostTurns } from "../host-credentials/host-turns";
import { Host } from "../hosts/host.entity";
import { ProductLogger } from "../logging/product-logger";
import { AiCliInstallStateRow } from "./ai-cli-install.entity";
import { nextTryAt } from "./ai-cli-schedule";

/** How long what a CLI said of its sign-in is taken for so while something asks. */
export const SIGNED_IN_KEPT_MS = 60_000;
const ASK_MS = 15_000;
/** The agent says that it installed one before it says, with a later report, which CLIs it has. So long that is believed. */
export const LISTED_WITHIN_MS = 2 * 60_000;

/** Why a workflow starts no session of an AI CLI on a host whose version is set here. */
export type AiCliNotReady = "program-installing" | "program-signed-out";

export interface ReadinessDeps {
  dataSource: DataSource;
  registry: {
    /** Null while none is connected or it has not said hello. */
    agentVersion(hostId: string): string | null;
    onHostConnect(handler: HostConnectHandler): () => void;
    onHostDisconnect(handler: HostDisconnectHandler): () => void;
  };
  exec: { run(organizationId: string, hostId: string, input: { command: string; args: string[]; timeoutMs: number }): Promise<ExecResult> };
  turns: Pick<HostTurns, "onFree">;
  logins: {
    /** The CLI is there now: what failed for want of it is done at once. */
    installed(hostId: string, cli: string): Promise<void>;
    /** The CLI says it is not signed in, though it was: once more. Whether it is given a sign-in. */
    lost(hostId: string, cli: string): Promise<boolean>;
  };
  /** Whether an AI CLI can be started on this host is no longer what it was. */
  changed(hostId: string): void;
  now?: () => number;
}

interface Known {
  signedIn: boolean | null;
  at: number;
  asking: boolean;
  again: boolean;
  /** Installed just now, and not asked since. */
  installed: boolean;
  /** Installed just now, and the sign-in it is to have is on its way: until the next answer. */
  given: boolean;
  /** What a pick was last woken for. */
  told: AiCliNotReady | null;
}

/**
 * Whether the AI CLIs whose version is set are ready on a host: there, and signed in (`docs/WORKFLOWS.md`, `session.pick`).
 *
 * ⚠ ONLY OF WHAT IS SET HERE. A host without a set version is never asked anything and never stands in a pick's way.
 *
 * ⚠ NOTHING OF A SIGN-IN IS KEPT BUT WHETHER THERE IS ONE, and that in memory, for one connection. The CLIs print the
 * account with it: `SIGN_IN_QUESTIONS` reads a yes or a no, and the rest goes nowhere.
 *
 * ⚠ UNKNOWN IS NOT "SIGNED OUT". A CLI that cannot say, or was not asked yet, keeps its host in play.
 *
 * ⚠ AN INSTALL ENDS WITH THE FIRST ANSWER AFTER IT, and where the CLI is to be signed in, with the one after that. A pick that
 * waited for the install wakes the moment the files are there: it would start the CLI before its sign-in, or end for want of one.
 */
export class AiCliReadiness {
  private readonly logger = new ProductLogger(AiCliReadiness.name);
  private readonly hosts = new Map<string, Map<AiCliId, Known>>();
  private readonly now: () => number;

  constructor(private readonly deps: ReadinessDeps) {
    this.now = deps.now ?? Date.now;
    // Somebody signed something in or out there.
    deps.turns.onFree((hostId) => this.look(hostId));
  }

  start(): () => void {
    const { registry } = this.deps;
    const stops = [
      registry.onHostConnect((hostId) => {
        if (registry.agentVersion(hostId) === null) return;
        this.hosts.set(hostId, new Map());
        this.look(hostId);
      }),
      registry.onHostDisconnect((hostId) => void this.hosts.delete(hostId)),
    ];
    return () => {
      for (const stop of stops) stop();
      this.hosts.clear();
    };
  }

  /** The hosts of these on which a workflow does not start this AI CLI now, and why. `programsOf`: what is known to be there. */
  async notReady(organizationId: string, programId: string, hostIds: readonly string[], programsOf: (hostId: string) => string[] | null): Promise<Map<string, AiCliNotReady>> {
    const notReady = new Map<string, AiCliNotReady>();
    if (hostIds.length === 0) return notReady;
    const rows = await this.deps.dataSource.manager.find(AiCliInstallStateRow, { where: { programId: programId as AiCliId, hostId: In([...hostIds]), wantedRevision: Not(IsNull()) } });
    for (const row of rows) {
      // ⚠ WITH ANOTHER VERSION THERE THE WORK GOES ON: the one before, or a person's own.
      const there = programsOf(row.hostId)?.includes(programId) ?? row.appliedVersion !== null;
      if (!there) {
        const comes = row.state === "installed" ? this.now() < new Date(row.changedAt).getTime() + LISTED_WITHIN_MS : row.state !== "failed" || nextTryAt(row) !== null;
        if (comes) notReady.set(row.hostId, "program-installing");
        continue;
      }
      const known = this.hosts.get(row.hostId)?.get(row.programId);
      const why = known ? standing(known) : null;
      if (why) notReady.set(row.hostId, why);
      if (!known || this.now() - known.at >= SIGNED_IN_KEPT_MS) this.ask(organizationId, row.hostId, row.programId);
    }
    return notReady;
  }

  /** The list with what each CLI last said of its sign-in. ⚠ ASKS NOBODY: reading a page runs nothing on a host. */
  withSignIns(list: AiCliInstallList): AiCliInstallList {
    return {
      ...list,
      installs: list.installs.map((install) => ({
        ...install, hosts: install.hosts.map((host) => ({ ...host, signedIn: this.hosts.get(host.hostId)?.get(install.programId)?.signedIn ?? null })),
      })),
    };
  }

  /** What a CLI last said there; null when it is not known. Asks nobody either. */
  lastSaid(hostId: string, programId: AiCliId): boolean | null {
    return this.hosts.get(hostId)?.get(programId)?.signedIn ?? null;
  }

  /** An install ended well on this host. */
  installed(hostId: string, programId: AiCliId): void {
    const said = this.hosts.get(hostId);
    if (!said) return;
    const known = said.get(programId) ?? fresh();
    said.set(programId, known);
    // ⚠ NOT ONE THAT CANNOT SAY: no answer would ever end it.
    known.installed = SIGN_IN_QUESTIONS[programId] !== undefined;
    known.told = standing(known);
    void this.deps.logins.installed(hostId, programId).catch((error: unknown) => this.failed(hostId, error));
    this.look(hostId);
  }

  /** Something that may sign a CLI in or out changed on this host. */
  look(hostId: string): void {
    if (!this.hosts.has(hostId)) return;
    void this.lookAt(hostId).catch((error: unknown) => this.failed(hostId, error));
  }

  private async lookAt(hostId: string): Promise<void> {
    const { manager } = this.deps.dataSource;
    const rows = await manager.find(AiCliInstallStateRow, { where: { hostId, wantedRevision: Not(IsNull()) } });
    const there = rows.filter(({ appliedVersion }) => appliedVersion !== null);
    if (there.length === 0) return;
    const host = await manager.findOne(Host, { where: { id: hostId }, select: { id: true, organizationId: true } });
    if (host) for (const { programId } of there) this.ask(host.organizationId, hostId, programId);
  }

  /** Asks a CLI in the background. One question at a time, and once more when something changed meanwhile. */
  private ask(organizationId: string, hostId: string, programId: AiCliId): void {
    const said = this.hosts.get(hostId);
    if (!said || !SIGN_IN_QUESTIONS[programId]) return;
    const known = said.get(programId) ?? fresh();
    said.set(programId, known);
    known.again = true;
    if (!known.asking) void this.asking(organizationId, hostId, programId, said, known).catch((error: unknown) => this.failed(hostId, error));
  }

  private async asking(organizationId: string, hostId: string, programId: AiCliId, said: Map<AiCliId, Known>, known: Known): Promise<void> {
    known.asking = true;
    try {
      while (known.again && this.hosts.get(hostId) === said) {
        known.again = false;
        const signedIn = await this.signedIn(organizationId, hostId, programId);
        if (this.hosts.get(hostId) !== said) return;
        Object.assign(known, { signedIn, at: this.now() });
        // Asked before the last change, it says nothing of what came after.
        if (known.again) continue;
        known.given = known.installed && signedIn === false && (await this.deps.logins.lost(hostId, programId));
        known.installed = false;
        if (known.told === standing(known)) continue;
        known.told = standing(known);
        this.deps.changed(hostId);
      }
    } finally {
      known.asking = false;
    }
  }

  private async signedIn(organizationId: string, hostId: string, programId: AiCliId): Promise<boolean | null> {
    const question = SIGN_IN_QUESTIONS[programId]!;
    let result: ExecResult;
    try {
      result = await this.deps.exec.run(organizationId, hostId, { command: question.command, args: [...question.args], timeoutMs: ASK_MS });
    } catch {
      return null;
    }
    const answer = question.read(result);
    if (answer !== false || question.unlessGiven.length === 0) return answer;
    const given = await this.deps.dataSource.manager.count(HostCredentialStateRow, { where: { hostId, kind: "env", wanted: true, target: In([...question.unlessGiven]) } });
    return given > 0 ? null : false;
  }

  private failed(hostId: string, error: unknown): void {
    // The kind alone: a database error can quote its parameters.
    this.logger.warn(`Ask whether AI CLIs are signed in failed host=${hostId}: ${error instanceof Error ? error.name : "error"}`);
  }
}

const fresh = (): Known => ({ signedIn: null, at: 0, asking: false, again: false, installed: false, given: false, told: null });
const standing = ({ installed, given, signedIn }: Known): AiCliNotReady | null => ((installed && signedIn !== true) || given ? "program-installing" : signedIn === false ? "program-signed-out" : null);
