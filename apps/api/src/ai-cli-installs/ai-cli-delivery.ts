import { randomUUID } from "node:crypto";
import { isAiCliVersion, type AiCliId } from "@pdmux/core";
import type { AgentAiClis, AgentAiCliState, AgentDownstream } from "@pdmux/protocol";
import type { DataSource } from "typeorm";
import type { HostConnectHandler, HostDisconnectHandler } from "../agents/agent-registry.service";
import type { AuditEntry } from "../audit/audit-events";
import { Host } from "../hosts/host.entity";
import { ProductLogger } from "../logging/product-logger";
import type { AiCliInstall } from "./ai-cli-install.entity";
import { AiCliInstallStateRow } from "./ai-cli-install.entity";
import { AI_CLI_RECIPES } from "./ai-cli-recipes";
import type { AiCliDelivery, AiCliInstallsService } from "./ai-cli-installs.service";
import { AI_CLI_TRIES, nextTryAt } from "./ai-cli-schedule";

/** How long a host has to say anything about a list. */
export const AI_CLI_ANSWER_MS = 60_000;
/** How long one install may go on from its download without a word that it ended. The agent gives a download up before. */
export const AI_CLI_INSTALL_MS = 2 * 60 * 60_000;
/** Where a change reaches several connected hosts, each is told of it at a random moment within this: a file has hundreds of megabytes. */
export const AI_CLI_SPREAD_MS = 30_000;
const AFTER_ERROR_MS = 60_000;

/** States that are the server's to give, or end an install, whatever else an agent says. */
const TAKEN = new Set(["installed", "failed", "removing", "removed"]);

/** `tried`: that this list led to a try is counted. */
interface Sent { revision: string; version: string; hold: boolean; tried: boolean }
interface Sync { id: string; at: number; items: ReadonlyMap<string, Sent>; answered: boolean }

/** One connection of a host. A new connection is a new line: nothing of the one before counts for it. */
interface Line {
  hostId: string;
  installs: boolean;
  sync: Sync | null;
  /** The downloads this connection told of that have not ended: of which revision, and since when. */
  working: Map<string, { revision: string; since: number }>;
  /** It did not answer its last list in time. Sending the same again would change nothing before it speaks or connects anew. */
  silent: boolean;
  due: boolean;
  running: boolean;
  /** When the list is to be sent, whatever else happens; null: nothing is owed. */
  sendAt: number | null;
  timer: (() => void) | null;
  /** The answers in the order they came. */
  answers: Promise<void>;
}

export interface AiCliClock {
  now(): number;
  /** Runs `work` once, `ms` from now; what it returns takes it back. */
  after(ms: number, work: () => void): () => void;
}
const SYSTEM_CLOCK: AiCliClock = {
  now: Date.now,
  after: (ms, work) => {
    const timer = setTimeout(work, ms);
    return () => clearTimeout(timer);
  },
};

export interface AiCliDeliveryDeps {
  dataSource: DataSource;
  installs: Pick<AiCliInstallsService, "forHost" | "writing">;
  registry: {
    /** Whether the agent installs AI CLIs; undefined before its hello or while none is connected. */
    installsAiClis(hostId: string): boolean | undefined;
    sendToHost(hostId: string, frame: AgentDownstream): boolean;
    onHostConnect(handler: HostConnectHandler): () => void;
    onHostDisconnect(handler: HostDisconnectHandler): () => void;
  };
  audit(entry: AuditEntry): void;
  /** How an AI CLI stands on this host is no longer what it was. */
  changed(hostId: string): void;
  /** An install ended well: the host has the version it is to have. */
  installed?(hostId: string, programId: AiCliId): void;
  clock?: AiCliClock;
  /** From 0 up to 1, for when each of many hosts is told. */
  random?: () => number;
}

type RowChange = Partial<Pick<AiCliInstallStateRow, "state" | "code" | "appliedVersion" | "tries" | "inUse">>;

/**
 * Tells every connected host which AI CLIs it is to have, and keeps what it says of them (`docs/CONTRACTS.md` C6-11, C10-1).
 *
 * ⚠ THE WHOLE LIST AT EVERY CONNECTION, AND A TRY ONLY WHEN IT IS TIME. A file has hundreds of megabytes, so the tries
 * are counted in the row and a new connection does not start them over. What must not be tried now is in the list all the
 * same, with `hold`: left out, the host would remove it.
 *
 * ⚠ A TRY IS A DOWNLOAD THAT BEGAN, OR AN INSTALL THAT THE HOST SAYS FAILED. A CLI that waits, for its turn or for sessions
 * to end, was not tried however long that takes and however often the connection drops, and nothing here ends the wait.
 *
 * A host answers one list many times, whole each time. An answer to an earlier list, or from an earlier connection, is
 * not read. After a restart of the server every host connects again.
 */
export class AiCliDeliveries implements AiCliDelivery {
  private readonly logger = new ProductLogger(AiCliDeliveries.name);
  private readonly lines = new Map<string, Line>();
  private readonly clock: AiCliClock;
  private readonly random: () => number;

  constructor(private readonly deps: AiCliDeliveryDeps) {
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.random = deps.random ?? Math.random;
  }

  start(): () => void {
    const { registry } = this.deps;
    const stops = [registry.onHostConnect((hostId) => this.connected(hostId)), registry.onHostDisconnect((hostId) => this.disconnected(hostId))];
    return () => {
      for (const stop of stops) stop();
      for (const hostId of [...this.lines.keys()]) this.disconnected(hostId);
    };
  }

  /** What these hosts are to have changed. One that is away is sent its list when it connects. */
  changed(hostIds: readonly string[]): void {
    const lines = hostIds.flatMap((hostId) => this.lines.get(hostId) ?? []);
    for (const line of lines) {
      const wait = lines.length > 1 ? Math.floor(this.random() * AI_CLI_SPREAD_MS) : 0;
      if (wait === 0) this.ask(line);
      else this.askLater(line, wait);
    }
  }

  // ---------------------------------------------------------------- when

  /** ⚠ TOLD TWICE of most connections, at the welcome and at the hello: it is one once both are there. */
  private connected(hostId: string): void {
    const installs = this.deps.registry.installsAiClis(hostId);
    if (installs === undefined) return;
    this.disconnected(hostId);
    const line: Line = { hostId, installs, sync: null, working: new Map(), silent: false, due: false, running: false, sendAt: null, timer: null, answers: Promise.resolve() };
    this.lines.set(hostId, line);
    this.ask(line);
  }

  private disconnected(hostId: string): void {
    const line = this.lines.get(hostId);
    if (!line) return;
    this.lines.delete(hostId);
    line.timer?.();
  }

  private ask(line: Line): void {
    line.due = true;
    if (line.running) return;
    line.running = true;
    void this.work(line);
  }

  private async work(line: Line): Promise<void> {
    while (line.due && this.lines.get(line.hostId) === line) {
      line.due = false;
      line.sendAt = null; // what is owed from here on is owed anew
      try {
        await this.inScope(line, (organizationId) => this.deliver(line, organizationId));
      } catch (error) {
        this.failed(line, error);
      }
    }
    line.running = false;
  }

  private failed(line: Line, error: unknown): void {
    // The kind alone: a database error can quote its parameters.
    this.logger.warn(`Deliver AI CLIs failed host=${line.hostId}: ${error instanceof Error ? error.name : "error"}`);
    this.askLater(line, AFTER_ERROR_MS);
  }

  /** ⚠ KEPT IN `sendAt`, not in the timer alone: an answer that comes meanwhile sets that for what it is about (`watch`). */
  private askLater(line: Line, ms: number): void {
    line.sendAt = Math.min(line.sendAt ?? Infinity, this.clock.now() + ms);
    this.wake(line, line.sendAt);
  }

  private wake(line: Line, at: number): void {
    line.timer?.();
    line.timer = null;
    if (this.lines.get(line.hostId) !== line) return;
    line.timer = this.clock.after(Math.max(0, at - this.clock.now()), () => {
      line.timer = null;
      if (this.lines.get(line.hostId) === line) void this.look(line).catch((error: unknown) => this.failed(line, error));
    });
  }

  /** Under the lock of the host's scope, while the connection is still the one. */
  private async inScope(line: Line, work: (organizationId: string) => Promise<void>): Promise<void> {
    const host = await this.deps.dataSource.manager.findOne(Host, { where: { id: line.hostId }, select: { id: true, organizationId: true } });
    if (!host) return;
    await this.deps.installs.writing(host.organizationId, async () => {
      if (this.lines.get(line.hostId) === line) await work(host.organizationId);
    });
  }

  /** Sets the one timer to whatever comes first: a host that has to answer, an install that has to end, a try that is due, a list that is owed. */
  private watch(line: Line, rows: Iterable<AiCliInstallStateRow>): void {
    const times = [...line.working.values()].map(({ since }) => since + AI_CLI_INSTALL_MS);
    if (line.sync && !line.sync.answered) times.push(line.sync.at + AI_CLI_ANSWER_MS);
    if (line.sendAt !== null) times.push(line.sendAt);
    for (const row of rows) {
      const at = this.dueAt(line, row);
      if (at !== null) times.push(at);
    }
    line.timer?.();
    line.timer = null;
    if (times.length > 0) this.wake(line, Math.min(...times));
  }

  private dueAt(line: Line, row: AiCliInstallStateRow): number | null {
    return line.silent ? null : nextTryAt(row);
  }

  private async look(line: Line): Promise<void> {
    await this.inScope(line, async (organizationId) => {
      const now = this.clock.now();
      const { rows } = await this.deps.installs.forHost(organizationId, line.hostId);
      const silent = line.sync !== null && !line.sync.answered && now >= line.sync.at + AI_CLI_ANSWER_MS;
      if (silent) line.sync!.answered = line.silent = true;
      const ended: AiCliInstallStateRow[] = [];
      for (const row of rows.values()) {
        const since = line.working.get(row.programId)?.since;
        const late = since !== undefined && now >= since + AI_CLI_INSTALL_MS;
        const unheard = silent && row.state !== "installed" && row.state !== "failed" && line.sync!.items.get(row.programId)?.revision === row.wantedRevision;
        if (!late && !unheard) continue;
        line.working.delete(row.programId);
        if (row.wantedRevision !== null && (await this.set(row, { state: "failed", code: "AI_CLI_NO_ANSWER" }))) ended.push(row);
      }
      this.tell(line, ended);
      const due = [line.sendAt, ...[...rows.values()].map((row) => this.dueAt(line, row))];
      if (due.some((at) => at !== null && at <= now)) this.ask(line);
      else this.watch(line, rows.values());
    });
  }

  // ---------------------------------------------------------------- one list

  private async deliver(line: Line, organizationId: string): Promise<void> {
    const { installs, rows } = await this.deps.installs.forHost(organizationId, line.hostId);
    if (!line.installs) {
      const refused: AiCliInstallStateRow[] = [];
      for (const row of rows.values()) if (await this.set(row, { code: "AGENT_UPDATE_REQUIRED", ...(row.wantedRevision === null ? {} : { state: "failed" }) })) refused.push(row);
      this.tell(line, refused);
      return;
    }
    const items: AgentAiClis["items"] = [];
    const sent = new Map<string, Sent>();
    const ended: AiCliInstallStateRow[] = [];
    for (const [programId] of [...line.working]) if (rows.get(programId)?.wantedRevision !== line.working.get(programId)?.revision) line.working.delete(programId);
    for (const install of installs) {
      const row = rows.get(install.programId);
      if (!row) throw new Error("No state row");
      const hold = !(await this.mayFetch(line, row));
      if (hold && row.state !== "failed" && (await this.set(row, { state: "failed", code: "AI_CLI_NO_ANSWER" }))) ended.push(row);
      items.push(frameItem(install, hold));
      sent.set(install.programId, { revision: install.revision, version: install.version, hold, tried: false });
    }
    for (const row of rows.values()) if (row.wantedRevision === null && row.code === "AGENT_UPDATE_REQUIRED") await this.set(row, { code: null });
    this.tell(line, ended);
    if (this.lines.get(line.hostId) !== line) return;
    line.sync = { id: randomUUID(), at: this.clock.now(), items: sent, answered: false };
    line.silent = false;
    this.deps.registry.sendToHost(line.hostId, { type: "aiClis", aiClis: { syncId: line.sync.id, items } });
    this.watch(line, rows.values());
  }

  /** Whether the host may fetch this now. It is counted when the host says that it does (`judge`). */
  private async mayFetch(line: Line, row: AiCliInstallStateRow): Promise<boolean> {
    if (row.state === "installed" || line.working.has(row.programId)) return true;
    const outdated = row.code === "AGENT_UPDATE_REQUIRED";
    const tries = outdated ? 0 : row.tries;
    if (row.state === "failed" && tries > 0) {
      const at = nextTryAt(row);
      if (at === null || at > this.clock.now()) return false;
    }
    if (tries >= AI_CLI_TRIES) return false;
    // A failure without a try is of a host that said nothing, or whose agent was too old: it has had no chance yet.
    if (row.state === "failed") await this.set(row, { state: "waiting", code: null, tries });
    return true;
  }

  /**
   * What a host said of its list. Only the last one sent on this connection is read, as often as the host speaks of it.
   *
   * ⚠ IN THE ORDER THEY CAME. The frames of a socket are handled at once and not in turn, and "downloading" read after
   * "installed" would be believed for two hours.
   */
  take(hostId: string, state: AgentAiCliState): Promise<void> {
    const line = this.lines.get(hostId);
    if (!line) return Promise.resolve();
    const read = line.answers.then(() => this.read(line, state));
    line.answers = read.catch(() => undefined);
    return read;
  }

  private async read(line: Line, { syncId, items }: AgentAiCliState): Promise<void> {
    if (!line.sync || line.sync.id !== syncId.toLowerCase()) return;
    const { hostId, sync } = line;
    const said = new Map(items.map((item) => [item.programId, item]));
    await this.inScope(line, async (organizationId) => {
      if (line.sync !== sync) return;
      sync.answered = true;
      line.silent = false;
      const { rows } = await this.deps.installs.forHost(organizationId, hostId);
      const moved: AiCliInstallStateRow[] = [];
      for (const row of [...rows.values()]) {
        const word = said.get(row.programId);
        const sent = sync.items.get(row.programId);
        if (row.wantedRevision === null) {
          // Sent as wanted, and given up since: the next list says so.
          if (sent) continue;
          if (word && word.state !== "removed") {
            if (await this.set(row, { state: "removing", code: codeOf(word.code), inUse: word.inUse ?? null, appliedVersion: versionOf(word.version) })) moved.push(row);
            continue;
          }
          await this.deps.dataSource.manager.delete(AiCliInstallStateRow, { hostId, programId: row.programId });
          rows.delete(row.programId);
          moved.push(Object.assign(row, { state: "removed", code: null, appliedVersion: null }));
          continue;
        }
        if (!sent || sent.revision !== row.wantedRevision) continue;
        const change = this.judge(line, row, sent, word);
        if (change && (await this.set(row, change))) moved.push(row);
      }
      this.tell(line, moved);
      this.watch(line, rows.values());
    });
  }

  private judge(line: Line, { programId, tries }: AiCliInstallStateRow, sent: Sent, word: AgentAiCliState["items"][number] | undefined): RowChange | null {
    const facts = { appliedVersion: versionOf(word?.version), inUse: word?.inUse ?? null };
    const matches = word !== undefined && word.revision.toLowerCase() === sent.revision;
    if (matches && word.state === "installed") {
      line.working.delete(programId);
      return { ...facts, appliedVersion: sent.version, state: "installed", code: null, tries: 1 };
    }
    if (matches && !TAKEN.has(word.state)) {
      // Held back, and fetching all the same: it began before, and is let finish. Merely waiting says nothing new.
      if (sent.hold && word.state !== "downloading") return facts;
      const state = /^[a-z]+(-[a-z]+)*$/.test(word.state) ? word.state : "waiting";
      if (state === "waiting") {
        line.working.delete(programId);
        return { ...facts, state, code: null };
      }
      const counted = this.tried(line, programId, tries, sent);
      if (!line.working.has(programId)) line.working.set(programId, { revision: sent.revision, since: this.clock.now() });
      return { ...facts, state, code: null, tries: counted };
    }
    if (sent.hold && !line.working.has(programId)) return facts;
    const counted = this.tried(line, programId, tries, sent);
    line.working.delete(programId);
    return { ...facts, state: "failed", code: matches ? codeOf(word.code) ?? "AI_CLI_FAILED" : "AI_CLI_NO_ANSWER", tries: counted };
  }

  /**
   * The tries with this one, which is counted once for a list: when its download is first told of, or when it failed and the
   * host said nothing between. One that goes on over another list is counted already, and one that is held back is no new one.
   */
  private tried(line: Line, programId: string, tries: number, sent: Sent): number {
    if (sent.tried) return tries;
    sent.tried = true;
    return sent.hold || line.working.has(programId) ? tries : Math.min(tries + 1, AI_CLI_TRIES);
  }

  // ---------------------------------------------------------------- rows

  private tell(line: Line, moved: readonly AiCliInstallStateRow[]): void {
    if (moved.length === 0) return;
    for (const { programId, state, code, appliedVersion } of moved) {
      if (state !== "installed" && state !== "failed" && state !== "removed") continue;
      this.deps.audit({ action: "ai-cli.state", targetType: "ai-cli", targetId: programId, targetLabel: programId, metadata: { hostId: line.hostId, state, code, version: appliedVersion } });
    }
    this.deps.changed(line.hostId);
    for (const { programId, state } of moved) if (state === "installed") this.deps.installed?.(line.hostId, programId);
  }

  /** Writes what differs, and the time only when the state or its reason does: whether they did. */
  private async set(row: AiCliInstallStateRow, change: RowChange): Promise<boolean> {
    const differs = (Object.keys(change) as (keyof RowChange)[]).some((key) => change[key] !== row[key]);
    if (!differs) return false;
    const moved = (change.state ?? row.state) !== row.state || (change.code === undefined ? row.code : change.code) !== row.code;
    const next = { ...change, ...(moved ? { changedAt: new Date(this.clock.now()) } : {}) };
    await this.deps.dataSource.manager.update(AiCliInstallStateRow, { hostId: row.hostId, programId: row.programId }, next);
    Object.assign(row, next);
    return moved;
  }
}

function frameItem({ programId, version, revision, files }: AiCliInstall, hold: boolean): AgentAiClis["items"][number] {
  const { command, unpack, entry, launcher } = AI_CLI_RECIPES[programId];
  return { programId, version, revision, ...(hold ? { hold } : {}), command, unpack, entry, launcher, files };
}

/** ⚠ THE AGENT'S WORDS, kept and shown: only what has the shape of ours. */
function versionOf(word: string | undefined): string | null {
  return word !== undefined && isAiCliVersion(word) ? word : null;
}
function codeOf(word: string | undefined): string | null {
  return word === undefined ? null : /^[A-Z]+(_[A-Z]+)*$/.test(word) ? word : "AI_CLI_FAILED";
}
