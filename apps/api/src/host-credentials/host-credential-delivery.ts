import { randomUUID } from "node:crypto";
import type { AgentCredentialAbility, AgentCredentials, AgentCredentialState, AgentDownstream } from "@pdmux/protocol";
import type { DataSource } from "typeorm";
import type { AuditEntry } from "../audit/audit-events";
import type { HostDisconnectHandler, HostConnectHandler } from "../agents/agent-registry.service";
import type { HostLeaving } from "../hosts/hosts.service";
import { ProductLogger } from "../logging/product-logger";
import { CredentialRows, type RowChange } from "./credential-rows";
import { compareHeld, HELD_UNKNOWN, heldNames, isStopped, notHeld, onlyNamed, withSent } from "./held-credentials";
import type { HostCredentialLogins } from "./host-credential-logins";
import type { HostCredentialStateRow } from "./host-credential.entity";
import type { HostCredentialDelivery, HostCredentialItem, HostCredentialsService } from "./host-credentials.service";

/** After the first, the second and the third try that failed. After the fourth only a connection or a person tries again. */
export const CREDENTIAL_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
const TRIES = CREDENTIAL_RETRY_MS.length + 1;
/** How long a host has to say what became of a list. */
export const CREDENTIAL_ANSWER_MS = 60_000;
/** How long the deletion of a connected host waits for it to give up what it has. */
export const CREDENTIAL_LEAVE_MS = 10_000;
/** Hosts whose lists are made at the same time. The rest wait, and so does nobody else: a connection does not wait for its list. */
export const CREDENTIAL_DELIVERIES_AT_ONCE = 4;

/** The server's own reasons. One of these goes as soon as the credential can be sent after all. */
const NOT_SENT = new Set(["AGENT_UPDATE_REQUIRED", "CREDENTIAL_KIND_UNSUPPORTED", "CREDENTIAL_UNREADABLE", HELD_UNKNOWN]);
/** States that are the server's to give, whatever an agent says. */
const OURS = new Set(["waiting", "conflict", "overridden", "withdrawing", "removed"]);

/** Why a list is sent. `fresh`: the agent has just connected or a person asked, so the tries start over. */
type Reason = "fresh" | "change" | "retry";
const STRENGTH: Record<Reason, number> = { retry: 0, change: 1, fresh: 2 };

/** One list as it was sent. */
interface Sync {
  id: string;
  /** The revision of each value in it. */
  sent: ReadonlyMap<string, string>;
  /** Those it has to take away. */
  taken: ReadonlySet<string>;
  answered: boolean;
}

/** One connection of a host. A new connection is a new line: nothing of the one before counts for it. */
interface Line {
  hostId: string;
  ability: AgentCredentialAbility | null;
  sync: Sync | null;
  /** What it said it has is compared with what this server gave it. Before that nothing is sent. */
  compared: boolean;
  /** The host has said on this connection what became of a list. */
  answered: boolean;
  due: Reason | null;
  running: boolean;
  timer: (() => void) | null;
}

/** A host that is about to be deleted. ⚠ OF THE HOST, NOT OF A CONNECTION: one that connects meanwhile is sent nothing either. */
interface Leaving {
  result: Promise<HostLeaving>;
  /** The connection that is asked to give everything up, and the list that asks for it. */
  line: Line | null;
  sync: Sync | null;
  done(gone: ReadonlySet<string>): void;
}

export interface DeliveryClock {
  now(): number;
  /** Runs `work` once, `ms` from now; what it returns takes it back. */
  after(ms: number, work: () => void): () => void;
}
export const SYSTEM_CLOCK: DeliveryClock = {
  now: Date.now,
  after: (ms, work) => {
    const timer = setTimeout(work, ms);
    return () => clearTimeout(timer);
  },
};

export interface DeliveryDeps {
  dataSource: DataSource;
  credentials: Pick<HostCredentialsService, "itemsFor" | "writing" | "settled" | "standing">;
  registry: {
    credentialAbility(hostId: string): AgentCredentialAbility | null | undefined;
    sendToHost(hostId: string, frame: AgentDownstream): boolean;
    onHostConnect(handler: HostConnectHandler): () => void;
    onHostDisconnect(handler: HostDisconnectHandler): () => void;
  };
  /** What signs CLIs in with a `login` credential, which no list carries. */
  logins?: Pick<HostCredentialLogins, "start" | "changed" | "again" | "leave" | "stays" | "ready" | "registeredAgain">;
  audit(entry: AuditEntry): void;
  /** How the credentials stand on this host is no longer what it was. */
  changed(hostId: string): void;
  clock?: DeliveryClock;
}

/**
 * Gives every connected host its credentials, and keeps what became of them (`docs/CONTRACTS.md` C6-10, C8-2).
 *
 * ⚠ THE WHOLE LIST, AND NOTHING BUT THE LAST ONE COUNTS. A host is sent everything it should have at every connection and
 * at every change; an answer to an earlier list, or from an earlier connection, is not read.
 *
 * ⚠ `tries` IS WRITTEN BEFORE A VALUE LEAVES. A row without a try is dropped as never sent, so a value sent first could
 * stay on a host that nobody asks to remove it.
 *
 * ⚠ A HOST THAT HAS WHAT THIS SERVER NEVER GAVE IT IS SENT NOTHING (`compareHeld`), until a person sends again.
 *
 * What is under way is in memory, as the agents' connections are (`AgentRegistryService`): after a restart every host
 * connects again and is sent its list. A log line has the kind of an error only: a database error can quote its parameters.
 */
export class HostCredentialDeliveries implements HostCredentialDelivery {
  private readonly logger = new ProductLogger(HostCredentialDeliveries.name);
  private readonly lines = new Map<string, Line>();
  private readonly leaving = new Map<string, Leaving>();
  private readonly clock: DeliveryClock;
  private readonly rows: CredentialRows;
  private readonly stops: (() => void)[] = [];
  private free = CREDENTIAL_DELIVERIES_AT_ONCE;
  private readonly queue: (() => void)[] = [];

  constructor(private readonly deps: DeliveryDeps) {
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.rows = new CredentialRows(deps.dataSource, deps.audit, () => this.clock.now());
  }

  start(): () => void {
    const { registry } = this.deps;
    this.stops.push(registry.onHostConnect((hostId) => this.connected(hostId)), registry.onHostDisconnect((hostId) => this.disconnected(hostId)));
    if (this.deps.logins) this.stops.push(this.deps.logins.start());
    return () => {
      for (const stop of this.stops.splice(0)) stop();
      for (const hostId of [...this.lines.keys()]) this.disconnected(hostId);
    };
  }

  /** What these hosts should have changed. One that is away is sent its list when it connects. */
  changed(hostIds: readonly string[]): void {
    this.deps.logins?.changed(hostIds);
    for (const hostId of hostIds) this.ask(hostId, "change");
  }

  /** A person asked for a credential to be sent to these hosts again: each is sent its whole list. */
  again(hostIds: readonly string[], credentialId: string): void {
    this.deps.logins?.again(hostIds, credentialId);
    for (const hostId of hostIds) this.ask(hostId, "fresh");
  }

  /** The host was registered again, maybe on another machine. Of variables and files its agent says itself what it has. */
  async registeredAgain(hostId: string): Promise<void> {
    await this.deps.logins?.registeredAgain(hostId);
  }

  /** Whether the host's agent is there and can take credentials away. */
  reaches(hostId: string): boolean {
    return (this.lines.get(hostId)?.ability ?? null) !== null;
  }

  /**
   * The hosts on which no new session should be opened, and why: something they should have is not there yet
   * (`CREDENTIALS_PENDING`), or could not be delivered (`CREDENTIALS_FAILED`). A host without credentials is never one.
   */
  async notReady(organizationId: string, hostIds: readonly string[]): Promise<Map<string, "CREDENTIALS_PENDING" | "CREDENTIALS_FAILED">> {
    const standing = await this.deps.credentials.standing(organizationId);
    const notReady = new Map<string, "CREDENTIALS_PENDING" | "CREDENTIALS_FAILED">();
    for (const hostId of hostIds) {
      const stands = standing.get(hostId);
      if (stands?.state === "failed") notReady.set(hostId, "CREDENTIALS_FAILED");
      // ⚠ `applied` WAS SAID BY THE AGENT AS IT WAS. One that started again has no variable until it is sent the list.
      // A sign-in alone is on its disk.
      else if (stands?.state === "waiting" || (stands?.listed && this.lines.get(hostId)?.answered !== true)) notReady.set(hostId, "CREDENTIALS_PENDING");
    }
    return notReady;
  }

  /**
   * The host is about to be deleted: takes away what it has, for as long as `CREDENTIAL_LEAVE_MS`, and says what may stay.
   * Nothing is sent to it from here on, unless it stays after all.
   */
  async leave(hostId: string, organizationId: string): Promise<HostLeaving> {
    const already = this.leaving.get(hostId);
    if (already) return already.result;
    const line = this.lines.get(hostId) ?? null;
    let done!: (gone: ReadonlySet<string>) => void;
    const answered = new Promise<ReadonlySet<string>>((resolve) => { done = resolve; });
    const leaving: Leaving = { result: Promise.resolve({}), line: line?.ability ? line : null, sync: null, done };
    // Before anything waits: from here on nothing is sent.
    this.leaving.set(hostId, leaving);
    leaving.result = this.takeAll(leaving, hostId, organizationId, answered);
    return leaving.result;
  }

  private async takeAll(leaving: Leaving, hostId: string, organizationId: string, answered: Promise<ReadonlySet<string>>): Promise<HostLeaving> {
    const { manager } = this.deps.dataSource;
    const { line } = leaving;
    const stays = (): void => {
      this.leaving.delete(hostId);
      this.deps.logins?.stays(hostId);
      this.ask(hostId, "fresh");
    };
    try {
      const signedOut = this.deps.logins?.leave(hostId, CREDENTIAL_LEAVE_MS) ?? Promise.resolve();
      const waits = line !== null && await this.deps.credentials.writing([organizationId], async () => {
        const taken = [...(await this.rows.of(hostId)).values()].filter((row) => row.kind !== "login" && !notHeld(row)).map(({ credentialId }) => credentialId);
        if (taken.length === 0 || this.lines.get(hostId) !== line) return false;
        this.send(line, [], { sent: new Map(), taken: new Set(taken) });
        leaving.sync = line.sync;
        return true;
      });
      let gone: ReadonlySet<string> = new Set();
      if (waits) {
        line.timer = this.clock.after(CREDENTIAL_LEAVE_MS, () => leaving.done(new Set()));
        gone = await answered;
        this.quiet(line);
      }
      await signedOut;
      const names = await heldNames(manager, hostId);
      const credentialsLeft = [...names].flatMap(([id, name]) => (gone.has(id) ? [] : [name])).sort();
      return {
        ...(credentialsLeft.length > 0 ? { credentialsLeft } : {}),
        stays,
        gone: () => {
          // Two deletions at once are one.
          if (!this.leaving.delete(hostId)) return;
          if (credentialsLeft.length > 0) this.deps.audit({ action: "host-credential.left", targetType: "host", targetId: hostId, metadata: { credentials: credentialsLeft } });
        },
      };
    } catch (error) {
      stays();
      throw error;
    }
  }

  // ---------------------------------------------------------------- when

  /** ⚠ TOLD TWICE of most connections, at the welcome and at the hello: it is one once both are there. */
  private connected(hostId: string): void {
    const ability = this.deps.registry.credentialAbility(hostId);
    if (ability === undefined) return;
    this.disconnected(hostId);
    this.lines.set(hostId, { hostId, ability, sync: null, compared: false, answered: false, due: null, running: false, timer: null });
    this.ask(hostId, "fresh");
  }

  private disconnected(hostId: string): void {
    const line = this.lines.get(hostId);
    if (!line) return;
    this.lines.delete(hostId);
    this.quiet(line);
    const leaving = this.leaving.get(hostId);
    if (leaving?.line === line) leaving.done(new Set());
  }

  private quiet(line: Line): void {
    line.timer?.();
    line.timer = null;
  }

  private ask(hostId: string, reason: Reason): void {
    const line = this.lines.get(hostId);
    if (!line) return;
    if (line.due === null || STRENGTH[reason] > STRENGTH[line.due]) line.due = reason;
    if (line.running) return;
    line.running = true;
    void this.inTurn(() => this.work(line));
  }

  /** At most `CREDENTIAL_DELIVERIES_AT_ONCE` at a time, first come first served. `work` never throws. */
  private async inTurn(work: () => Promise<void>): Promise<void> {
    if (this.free > 0) this.free -= 1;
    else await new Promise<void>((resolve) => { this.queue.push(resolve); });
    await work();
    const next = this.queue.shift();
    if (next) next();
    else this.free += 1;
  }

  private async work(line: Line): Promise<void> {
    while (line.due !== null && this.lines.get(line.hostId) === line && !this.leaving.has(line.hostId)) {
      const reason = line.due;
      line.due = null;
      try {
        await this.deliver(line, reason);
      } catch (error) {
        this.logger.warn(`Send host credentials failed host=${line.hostId}: ${error instanceof Error ? error.name : "error"}`);
        this.later(line, CREDENTIAL_RETRY_MS[0], () => this.ask(line.hostId, reason));
      }
    }
    line.running = false;
  }

  private later(line: Line, ms: number, work: () => void): void {
    this.quiet(line);
    if (this.lines.get(line.hostId) !== line || this.leaving.has(line.hostId)) return;
    line.timer = this.clock.after(ms, () => {
      line.timer = null;
      if (this.lines.get(line.hostId) === line) work();
    });
  }

  // ---------------------------------------------------------------- one list

  private async deliver(line: Line, reason: Reason): Promise<void> {
    const { hostId, ability } = line;
    const organizationId = await this.rows.scopeOf(hostId);
    if (organizationId === null) return;
    await this.deps.credentials.writing([organizationId], async () => {
      const { items, held } = await this.deps.credentials.itemsFor(organizationId, hostId);
      let rows = await this.rows.of(hostId);
      if (items.some(({ id }) => !rows.has(id))) {
        // The write that should have made them failed: without a row nothing would ask for the value back.
        await this.deps.credentials.settled(organizationId);
        rows = await this.rows.of(hostId);
      }
      if (this.lines.get(hostId) !== line || this.leaving.has(hostId)) return;
      if (!line.compared) {
        const named = [...rows.values()].some(onlyNamed);
        if (await compareHeld(this.deps.dataSource.manager, this.rows, { hostId, organizationId }, rows, ability?.held)) {
          rows = await this.rows.of(hostId);
          this.noteNamed(named, rows);
          this.deps.changed(hostId);
        }
        line.compared = true;
        this.deps.logins?.ready(hostId);
      }
      if (ability !== null && isStopped(rows.values())) return this.refuse(line, waitingFor(rows, ability).map((row) => [row, HELD_UNKNOWN] as const));
      const taken = this.unwanted(rows);
      if (ability === null) {
        // Nothing is sent, and each says why.
        const kept = [...items.filter(({ kind }) => kind !== "login").map(({ id }) => id), ...taken];
        return this.refuse(line, kept.flatMap((id) => { const row = rows.get(id); return row ? [[row, "AGENT_UPDATE_REQUIRED"] as const] : []; }));
      }

      const list: AgentCredentials["items"] = [];
      const sent = new Map<string, string>();
      const refused: [HostCredentialStateRow, string][] = [];
      for (const item of items) {
        const row = rows.get(item.id);
        if (!row) throw new Error("No state row");
        // A command of its own signs it in (`host-credential-logins.ts`).
        if (item.kind === "login") continue;
        if (!ability[item.kind]) { refused.push([row, "CREDENTIAL_KIND_UNSUPPORTED"]); continue; }
        list.push(frameItem(item));
        // Without its value it is in the list all the same, or the host would take it away. Its answer says nothing new.
        if (item.value === undefined) refused.push([row, "CREDENTIAL_UNREADABLE"]);
        else sent.set(item.id, item.revision);
      }
      // One that clashes with another stays as the host has it, which only a place in the list says.
      for (const { value: _value, ...item } of held) {
        const row = rows.get(item.id);
        if (row && wasSent(row) && item.kind !== "login" && ability[item.kind]) list.push(frameItem({ ...item, unreadable: true }));
      }

      await this.refuse(line, refused);
      const open = unsettled(rows, sent, taken);
      const next = Math.min(...open.map(({ tries }) => tries));
      for (const id of [...sent.keys(), ...taken]) {
        const row = rows.get(id)!;
        const again = reason === "retry" && row.tries === next && row.tries < TRIES && open.includes(row);
        const tries = reason === "fresh" ? 1 : again ? row.tries + 1 : Math.max(1, row.tries);
        const revision = sent.get(id);
        await this.rows.set(row, { tries, ...(revision !== undefined && revision !== row.appliedRevision ? { sentRevisions: withSent(row.sentRevisions, revision) } : {}), ...(row.code !== null && NOT_SENT.has(row.code) ? { code: null, ...(row.wanted ? { state: "waiting" } : {}) } : {}) });
      }
      if (this.lines.get(hostId) !== line || this.leaving.has(hostId)) return;
      this.send(line, list, { sent, taken });
      const { sync } = line;
      this.later(line, CREDENTIAL_ANSWER_MS, () => void this.unanswered(line, sync!).catch((error: unknown) => this.lost(line, error)));
    });
  }

  private send(line: Line, items: AgentCredentials["items"], what: Pick<Sync, "sent" | "taken">): void {
    const id = randomUUID();
    this.quiet(line);
    line.sync = { id, ...what, answered: false };
    this.deps.registry.sendToHost(line.hostId, { type: "credentials", credentials: { syncId: id, items } });
  }

  /** What the server does not send, and why. One that is to be taken away stays `withdrawing`. */
  private async refuse({ hostId }: Line, refused: readonly (readonly [HostCredentialStateRow, string])[]): Promise<void> {
    let changed = false;
    for (const [row, code] of refused) {
      if (!(await this.rows.set(row, { code, ...(row.wanted ? { state: "failed" } : {}) }))) continue;
      changed = true;
      if (!onlyNamed(row)) this.rows.record(row, { state: row.state, code });
    }
    if (changed) this.deps.changed(hostId);
  }

  /** ⚠ ONE ENTRY FOR ALL OF THEM, and none while the host goes on naming some: each connection can name others. */
  private noteNamed(before: boolean, rows: ReadonlyMap<string, HostCredentialStateRow>): void {
    const named = [...rows.values()].filter(onlyNamed);
    if (named.length > 0 && !before) this.rows.record(named[0]!, { state: named[0]!.state, code: HELD_UNKNOWN, count: String(named.length) });
  }

  /** What a host said of a list. Only the last one sent on this connection is read, and that once. */
  async take(hostId: string, { syncId, items }: AgentCredentialState): Promise<void> {
    const line = this.lines.get(hostId);
    if (!line?.sync || line.sync.id !== syncId.toLowerCase()) return;
    const said = new Map(items.map((item) => [item.id.toLowerCase(), item]));
    await this.settle(line, line.sync, (row, sync) => {
      const word = said.get(row.credentialId);
      if (sync.taken.has(row.credentialId)) {
        if (word && word.state !== "removed") return row.wanted ? {} : { code: codeOf(word.code) };
        // ⚠ A VARIABLE THAT IS NOT NAMED IS GONE, A FILE IS NOT: variables live in the agent's memory, and of a file an
        // agent that lost its list of them says nothing.
        if (!word && row.kind !== "env") return row.wanted ? {} : { code: "CREDENTIAL_NO_ANSWER" };
        if (!row.wanted) return "gone";
        return { appliedRevision: null, sentRevisions: "", ...(row.state === "conflict" ? {} : { state: "waiting", code: null }) };
      }
      const revision = sync.sent.get(row.credentialId);
      // Changed since it was sent: what the host has is still worth knowing, how it stands is up to the next list.
      const asSent = row.wanted && row.state !== "conflict" && row.wantedRevision === revision;
      if (word?.state === "applied" && word.revision.toLowerCase() === revision) return { appliedRevision: revision, sentRevisions: "", ...(asSent ? { state: "applied", code: null } : {}) };
      if (!asSent) return {};
      if (!word) return { state: "failed", code: "CREDENTIAL_NO_ANSWER" };
      return { state: stateOf(word.state), code: codeOf(word.code) };
    }, true);
  }

  /** Nothing came: the same as a failure, and an answer that comes later still counts. */
  private async unanswered(line: Line, sync: Sync): Promise<void> {
    await this.settle(line, sync, (row) => {
      if (sync.taken.has(row.credentialId)) return row.wanted ? {} : { code: "CREDENTIAL_NO_ANSWER" };
      const asSent = row.wanted && row.state !== "conflict" && row.wantedRevision === sync.sent.get(row.credentialId);
      return asSent ? { state: "failed", code: "CREDENTIAL_NO_ANSWER" } : {};
    }, false);
  }

  private async settle(line: Line, sync: Sync, judge: (row: HostCredentialStateRow, sync: Sync) => RowChange | "gone", answered: boolean): Promise<void> {
    const { hostId } = line;
    const organizationId = await this.rows.scopeOf(hostId);
    if (organizationId === null) return;
    await this.deps.credentials.writing([organizationId], async () => {
      if (this.lines.get(hostId) !== line || line.sync !== sync || sync.answered) return;
      const gone = new Set<string>();
      let changed = answered && !line.answered;
      const rows = await this.rows.of(hostId);
      for (const row of [...rows.values()]) {
        if (!sync.sent.has(row.credentialId) && !sync.taken.has(row.credentialId)) continue;
        const verdict = judge(row, sync);
        const withdrawn = verdict === "gone" || (sync.taken.has(row.credentialId) && verdict.appliedRevision === null);
        let moved = withdrawn;
        if (verdict === "gone") {
          await this.rows.drop(row);
          rows.delete(row.credentialId);
        } else if (await this.rows.set(row, verdict)) moved = true;
        if (withdrawn) gone.add(row.credentialId);
        if (!moved) continue;
        changed = true;
        this.rows.record(row, withdrawn ? { state: "withdrawn", code: null } : { state: row.state, code: row.code, revision: sync.sent.get(row.credentialId) ?? null });
      }
      if (answered) {
        sync.answered = true;
        line.answered = true;
      }
      if (changed) this.deps.changed(hostId);
      const leaving = this.leaving.get(hostId);
      if (leaving) {
        // An answer to the list before is not what it is asked for.
        if (answered && leaving.sync === sync) leaving.done(gone);
        return;
      }
      this.quiet(line);
      const left = unsettled(rows, sync.sent, sync.taken).map(({ tries }) => tries).filter((tries) => tries < TRIES);
      if (left.length > 0) this.later(line, CREDENTIAL_RETRY_MS[Math.max(1, Math.min(...left)) - 1]!, () => this.ask(hostId, "retry"));
    });
  }

  private lost(line: Line, error: unknown): void {
    this.logger.warn(`Note host credentials failed host=${line.hostId}: ${error instanceof Error ? error.name : "error"}`);
    this.later(line, CREDENTIAL_RETRY_MS[0], () => this.ask(line.hostId, "retry"));
  }

  // ---------------------------------------------------------------- rows

  /** What the frame has to take away: not a sign-in that is no longer assigned, which only its own command ends. */
  private unwanted(rows: ReadonlyMap<string, HostCredentialStateRow>): Set<string> {
    return new Set([...rows.values()].filter(({ wanted, kind }) => !wanted && kind !== "login").map(({ credentialId }) => credentialId));
  }
}

function frameItem({ id, revision, name, kind, target, replaceExisting, value, unreadable }: HostCredentialItem): AgentCredentials["items"][number] {
  const common = { id, revision, ...(value !== undefined ? { value } : {}), ...(unreadable ? { unreadable } : {}) };
  if (kind === "env") return { ...common, kind, name: target };
  // Without a path it is in the agent's own folder, under the credential's name.
  return { ...common, kind: "file", ...(target === "" ? { name } : { path: target }), replace: replaceExisting };
}

const appliedNow = (row: HostCredentialStateRow): boolean => row.state === "applied" && row.appliedRevision === row.wantedRevision;
const wasSent = (row: HostCredentialStateRow): boolean => row.tries > 0 || row.appliedRevision !== null;

/** Of a host that is sent nothing: what it would have been sent something for, or was found to have. */
function waitingFor(rows: ReadonlyMap<string, HostCredentialStateRow>, { held }: AgentCredentialAbility): HostCredentialStateRow[] {
  const missing = ({ kind, credentialId }: HostCredentialStateRow): boolean => kind === "env" && held?.every(({ id }) => id.toLowerCase() !== credentialId) === true;
  return [...rows.values()].filter((row) => row.unknownRevision !== null || !row.wanted || (row.state !== "conflict" && (!appliedNow(row) || missing(row))));
}

/** What the host has still to do of a list. */
function unsettled(rows: ReadonlyMap<string, HostCredentialStateRow>, sent: ReadonlyMap<string, string>, taken: ReadonlySet<string>): HostCredentialStateRow[] {
  return [...rows.values()].filter((row) => (row.wanted ? sent.has(row.credentialId) && !appliedNow(row) : taken.has(row.credentialId)));
}

/** ⚠ THE AGENT'S WORDS, kept and shown: letters only, so that nothing made from a value passes for one. */
function stateOf(word: string): string {
  return /^[a-z]+(-[a-z]+)*$/.test(word) && !OURS.has(word) && word !== "applied" ? word : "failed";
}
function codeOf(word: string | undefined): string {
  return word !== undefined && /^[A-Z]+(_[A-Z]+)*$/.test(word) ? word : "CREDENTIAL_FAILED";
}
