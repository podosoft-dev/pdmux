import type { ExecResult } from "@pdmux/protocol";
import type { DataSource } from "typeorm";
import type { HostConnectHandler, HostDisconnectHandler } from "../agents/agent-registry.service";
import type { AuditEntry } from "../audit/audit-events";
import { ProductLogger } from "../logging/product-logger";
import { agentAtLeast } from "../workflows/agent-floor";
import { loginOf } from "./cli-commands";
import { withoutVariables } from "./cli-shell";
import { CredentialRows, type RowChange } from "./credential-rows";
import { isStopped, notHeld } from "./held-credentials";
import { CREDENTIAL_RETRY_MS, SYSTEM_CLOCK, type DeliveryClock } from "./host-credential-delivery";
import type { HostCredentialStateRow } from "./host-credential.entity";
import type { HostCredentialsService } from "./host-credentials.service";
import type { HostTurns } from "./host-turns";

/** How long a CLI has to sign in or out. */
export const CREDENTIAL_LOGIN_MS = 60_000;

/** A host that is busy still says "waiting", and who waits for that is not to wait for good. */
const BUSY_AGAIN_MS = 30 * 60_000;

/** Refusals before anything reached the host: the next connection, or the host enabled again, asks once more. */
const AWAY = new Set(["HOST_OFFLINE", "HOST_DISABLED", "HOST_NOT_FOUND"]);

export interface LoginDeps {
  dataSource: DataSource;
  credentials: Pick<HostCredentialsService, "itemsFor" | "writing">;
  registry: {
    /** The connected agent's version; null while none is connected or it has not said hello. */
    agentVersion(hostId: string): string | null;
    onHostConnect(handler: HostConnectHandler): () => void;
    onHostDisconnect(handler: HostDisconnectHandler): () => void;
  };
  exec: { run(organizationId: string, hostId: string, input: { command: string; args: string[]; timeoutMs: number; stdin?: string }): Promise<ExecResult> };
  turns: HostTurns;
  audit(entry: AuditEntry): void;
  /** How the credentials stand on this host is no longer what it was. */
  changed(hostId: string): void;
  clock?: DeliveryClock;
}

interface Line {
  hostId: string;
  /** What the host says it has was looked at (`HostCredentialDeliveries`). Nothing is run before. */
  ready: boolean;
  running: boolean;
  again: boolean;
  timer: (() => void) | null;
  /** The host is about to be deleted: nothing new is done there. */
  leaving: boolean;
  /** The host was registered again since: what comes from here says nothing of the machine that is there next. */
  past: boolean;
  /** Failed tries since the last connection or request, by `keyOf`. */
  failed: Map<string, number>;
  /** When each may be tried again; `Infinity`: not by itself. */
  after: Map<string, number>;
  /** Asked for by a person, though it is signed in. */
  forced: Set<string>;
}

type Outcome = { kind: "done" } | { kind: "away" } | { kind: "busy" } | { kind: "refused"; code: string } | { kind: "silent" };
interface Task { row: HostCredentialStateRow; key: string; login: { revision: string; value: string } | null; triesBefore: number }

/**
 * Signs CLIs in with the values of `login` credentials, and out again (`docs/CONTRACTS.md` C8-2).
 *
 * ⚠ THE VALUE GOES TO STANDARD INPUT ONLY, AND WHAT THE COMMAND PRINTS GOES NOWHERE. A CLI may repeat the value in an
 * error, so of the output only fixed words are looked for, and what is kept is one of the codes below.
 *
 * ⚠ `tries` IS 1 WHILE THE HOST MAY BE SIGNED IN and 0 again when the CLI refused the value: a sign-in that never came
 * to be is not signed out of, which would end a person's own.
 *
 * The command runs outside the scope's lock: it takes up to a minute, and nobody else's change waits for it.
 */
export class HostCredentialLogins {
  private readonly logger = new ProductLogger(HostCredentialLogins.name);
  private readonly lines = new Map<string, Line>();
  private readonly clock: DeliveryClock;
  private readonly rows: CredentialRows;

  constructor(private readonly deps: LoginDeps) {
    this.clock = deps.clock ?? SYSTEM_CLOCK;
    this.rows = new CredentialRows(deps.dataSource, deps.audit, () => this.clock.now());
    deps.turns.onFree((hostId) => this.wake(hostId));
  }

  start(): () => void {
    const stops = [this.deps.registry.onHostConnect((hostId) => this.connected(hostId)), this.deps.registry.onHostDisconnect((hostId) => this.gone(hostId))];
    return () => {
      for (const stop of stops) stop();
      for (const hostId of [...this.lines.keys()]) this.gone(hostId);
    };
  }

  /** What these hosts should have changed: what is new there has all its tries, by its own key. */
  changed(hostIds: readonly string[]): void {
    for (const hostId of hostIds) this.wake(hostId);
  }

  /** A person asked for this one to be done again, also where it is signed in. */
  again(hostIds: readonly string[], credentialId: string): void {
    for (const hostId of hostIds) {
      const line = this.lines.get(hostId);
      if (!line) continue;
      for (const key of [...line.after.keys()].filter((entry) => entry.startsWith(credentialId))) {
        line.failed.delete(key);
        line.after.delete(key);
      }
      line.forced.add(credentialId);
      this.wake(hostId);
    }
  }

  /**
   * The host was registered again: whether its CLIs are signed in is no longer known, for it may be a new machine, so they
   * are signed in at its next connection. ⚠ NOT ON THE PRESENT ONE, which may be the old machine's, nor does an answer count
   * that is still to come from there. `tries` stays: the same machine is still to be signed out of.
   */
  async registeredAgain(hostId: string): Promise<void> {
    const line = this.lines.get(hostId);
    if (line) line.past = true;
    this.gone(hostId);
    const organizationId = await this.rows.scopeOf(hostId);
    if (organizationId === null) return;
    await this.deps.credentials.writing([organizationId], async () => {
      for (const row of (await this.rows.of(hostId)).values()) {
        if (row.kind === "login" && row.wanted && row.state !== "conflict") await this.note(row, { state: "waiting", code: null, appliedRevision: null });
      }
    });
  }

  /** The CLI was installed on this host just now: what failed there for want of it has all its tries again, at once. */
  async installed(hostId: string, cli: string): Promise<void> {
    const line = this.lines.get(hostId);
    if (!line) return;
    for (const row of (await this.rows.of(hostId)).values()) {
      if (row.kind !== "login" || signedIn(row) || loginOf(row.target)?.cli !== cli) continue;
      line.failed.delete(keyOf(row));
      line.after.delete(keyOf(row));
    }
    this.wake(hostId);
  }

  /** The CLI was installed just now and has no sign-in, though it was given one: it is given it once more. Whether one is on its way there. */
  async lost(hostId: string, cli: string): Promise<boolean> {
    const line = this.lines.get(hostId);
    if (!line) return false;
    let given = false;
    for (const row of (await this.rows.of(hostId)).values()) {
      if (row.kind !== "login" || !row.wanted || row.state === "conflict" || loginOf(row.target)?.cli !== cli) continue;
      given = true;
      if (row.state === "applied") line.forced.add(row.credentialId);
    }
    this.wake(hostId);
    return given;
  }

  /** The host is about to be deleted: signs it out of what it was signed in with, for as long as `ms`. */
  async leave(hostId: string, ms: number): Promise<void> {
    const line = this.lines.get(hostId);
    if (!line) return;
    line.leaving = true;
    let cancel = (): void => {};
    const over = new Promise<void>((resolve) => { cancel = this.clock.after(ms, resolve); });
    await Promise.race([this.signOutOfAll(line, ms), over]);
    cancel();
  }

  /** The host was not deleted after all. */
  stays(hostId: string): void {
    const line = this.lines.get(hostId);
    if (!line) return;
    line.leaving = false;
    this.wake(hostId);
  }

  // ---------------------------------------------------------------- when

  /** ⚠ TOLD TWICE of most connections, at the welcome and at the hello: it is one once the hello was read. */
  private connected(hostId: string): void {
    if (this.deps.registry.agentVersion(hostId) === null) return;
    this.gone(hostId);
    this.lines.set(hostId, { hostId, ready: false, running: false, again: false, timer: null, leaving: false, past: false, failed: new Map(), after: new Map(), forced: new Set() });
  }

  /** The host may be signed in from now on, unless something it has stops that. */
  ready(hostId: string): void {
    const line = this.lines.get(hostId);
    if (!line) return;
    line.ready = true;
    this.wake(hostId);
  }

  private gone(hostId: string): void {
    const line = this.lines.get(hostId);
    line?.timer?.();
    this.lines.delete(hostId);
  }

  private wake(hostId: string): void {
    const line = this.lines.get(hostId);
    if (!line?.ready || line.leaving) return;
    line.again = true;
    if (!line.running) void this.work(line);
  }

  private here(line: Line): boolean {
    return this.lines.get(line.hostId) === line && !line.leaving;
  }

  private async work(line: Line): Promise<void> {
    line.running = true;
    try {
      while (line.again && this.here(line)) {
        line.again = false;
        // Most hosts have none, and need neither a turn nor the lock.
        if (![...(await this.rows.of(line.hostId)).values()].some(({ kind }) => kind === "login")) continue;
        const release = this.deps.turns.take(line.hostId);
        // Whoever has the turn wakes this when it is over.
        if (!release) continue;
        let more = false;
        try {
          more = await this.next(line);
        } finally {
          more ||= line.again;
          release();
        }
        // ⚠ THE TURN'S OWN END WOKE THIS TOO, which is no reason to look again.
        line.again = more;
      }
    } catch (error) {
      // The kind of an error only: a database error can quote its parameters.
      this.logger.warn(`Sign in with host credentials failed host=${line.hostId}: ${error instanceof Error ? error.name : "error"}`);
      this.wakeAt(line, this.clock.now() + CREDENTIAL_RETRY_MS[0]);
    } finally {
      line.running = false;
    }
  }

  private wakeAt(line: Line, at: number): void {
    line.timer?.();
    if (!this.here(line)) return;
    line.timer = this.clock.after(Math.max(0, at - this.clock.now()), () => {
      line.timer = null;
      this.wake(line.hostId);
    });
  }

  // ---------------------------------------------------------------- one command

  /** Runs the next command that is due, sign-outs first. False when none is. */
  private async next(line: Line): Promise<boolean> {
    const { hostId } = line;
    const organizationId = await this.rows.scopeOf(hostId);
    if (organizationId === null) return false;
    const task = await this.deps.credentials.writing([organizationId], async (): Promise<Task | null> => {
      if (!this.here(line)) return null;
      const all = await this.rows.of(hostId);
      if (isStopped(all.values())) return null;
      const rows = [...all.values()].filter(({ kind }) => kind === "login");
      const leaving = rows.filter(({ wanted }) => !wanted);
      const due = (key: string): boolean => (line.after.get(key) ?? 0) <= this.clock.now();
      if (!agentAtLeast(this.deps.registry.agentVersion(hostId), "execStdin")) {
        // ⚠ AN OLDER ONE DROPS THE STANDARD INPUT AND RUNS THE COMMAND WITHOUT IT.
        for (const row of rows) if (!row.wanted || (row.state !== "conflict" && !signedIn(row))) await this.note(row, { code: "AGENT_UPDATE_REQUIRED", ...(row.wanted ? { state: "failed" } : {}) });
        return null;
      }
      for (const row of leaving) {
        const key = keyOf(row);
        if (due(key)) return { row, key, login: null, triesBefore: row.tries };
      }
      const { items } = await this.deps.credentials.itemsFor(organizationId, hostId);
      for (const row of rows) {
        const item = items.find(({ id, kind }) => id === row.credentialId && kind === "login");
        if (!item || !row.wanted || (signedIn(row) && !line.forced.has(row.credentialId))) continue;
        const key = keyOf(row);
        if (!due(key)) continue;
        const code = item.value === undefined ? "CREDENTIAL_UNREADABLE"
          // ⚠ NOT OVER A SIGN-IN THAT IS STILL TO BE ENDED: ending it later would end the new one.
          : leaving.some((other) => loginOf(other.target)?.cli === loginOf(row.target)?.cli) ? "CREDENTIAL_LOGOUT_FAILED" : null;
        if (code !== null || item.value === undefined) {
          await this.note(row, { state: "failed", code });
          // Nothing it could try again by itself; the end of the other sign-in lets it (`settle`).
          line.after.set(key, Infinity);
          continue;
        }
        const triesBefore = row.tries;
        await this.rows.set(row, { tries: 1 });
        return { row, key, login: { revision: item.revision, value: item.value }, triesBefore };
      }
      return null;
    });
    if (task === null) {
      const later = [...line.after.values()].filter((at) => Number.isFinite(at));
      if (later.length > 0) this.wakeAt(line, Math.min(...later));
      return false;
    }
    const outcome = await (task.login ? this.signIn(organizationId, hostId, task.row.target, task.login.value) : this.signOut(organizationId, hostId, task.row.target, CREDENTIAL_LOGIN_MS));
    await this.settle(line, organizationId, task, outcome);
    return true;
  }

  private async signIn(organizationId: string, hostId: string, target: string, value: string): Promise<Outcome> {
    const login = loginOf(target);
    if (!login) return { kind: "refused", code: "CREDENTIAL_LOGIN_FAILED" };
    return this.judge(await this.run(organizationId, hostId, login, login.args, CREDENTIAL_LOGIN_MS, value), "CREDENTIAL_LOGIN_FAILED");
  }

  private async signOut(organizationId: string, hostId: string, target: string, ms: number): Promise<Outcome> {
    const login = loginOf(target);
    if (!login) return { kind: "refused", code: "CREDENTIAL_LOGOUT_FAILED" };
    const { args, older, signedOut } = login.logout;
    let result = await this.run(organizationId, hostId, login, args, ms);
    if (older && says(result, older.says)) result = await this.run(organizationId, hostId, login, older.args, ms);
    return signedOut && says(result, signedOut) ? { kind: "done" } : this.judge(result, "CREDENTIAL_LOGOUT_FAILED");
  }

  private async run(organizationId: string, hostId: string, { cli, forget }: { cli: string; forget: readonly string[] }, args: readonly string[], timeoutMs: number, stdin?: string): Promise<ExecResult | Outcome> {
    try {
      return await this.deps.exec.run(organizationId, hostId, { ...withoutVariables(forget, cli, args), timeoutMs, ...(stdin !== undefined ? { stdin } : {}) });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (AWAY.has(code)) return { kind: "away" };
      return { kind: "refused", code: code === "HOST_EXEC_UNSUPPORTED" ? "AGENT_UPDATE_REQUIRED" : code === "EXEC_INVALID" ? code : "CREDENTIAL_FAILED" };
    }
  }

  private judge(result: ExecResult | Outcome, failed: string): Outcome {
    if ("kind" in result) return result;
    if (result.code === "EXEC_BUSY") return { kind: "busy" };
    // 127 is what the shell in between says of it (`cli-shell.ts`).
    if (result.code === "COMMAND_NOT_FOUND" || result.exitCode === 127) return { kind: "refused", code: "COMMAND_NOT_FOUND" };
    // Ended from outside, it may have done its work before.
    if (result.timedOut || result.code === "AGENT_SILENT" || result.exitCode < 0) return { kind: "silent" };
    return result.exitCode === 0 ? { kind: "done" } : { kind: "refused", code: failed };
  }

  // ---------------------------------------------------------------- what became of it

  private async settle(line: Line, organizationId: string, task: Task, outcome: Outcome): Promise<void> {
    const { hostId } = line;
    await this.deps.credentials.writing([organizationId], async () => {
      const row = (await this.rows.of(hostId)).get(task.row.credentialId);
      // Its host is deleted, or its row is.
      if (!row || line.past) return;
      if (task.login) await this.loggedIn(row, task.login.revision, task.triesBefore, outcome);
      else await this.loggedOut(line, row, outcome);
      line.forced.delete(task.row.credentialId);
      if (outcome.kind === "done") {
        line.failed.delete(task.key);
        line.after.delete(task.key);
        return;
      }
      if (outcome.kind === "away") {
        // Until it connects again, or something about it changes.
        line.after.set(task.key, Infinity);
        return;
      }
      const failures = line.failed.get(task.key) ?? 0;
      line.failed.set(task.key, failures + 1);
      line.after.set(task.key, this.clock.now() + (CREDENTIAL_RETRY_MS[failures] ?? (outcome.kind === "busy" ? BUSY_AGAIN_MS : Infinity)));
    });
  }

  private async loggedIn(row: HostCredentialStateRow, revision: string, triesBefore: number, outcome: Outcome): Promise<void> {
    const asked = row.wanted && row.state !== "conflict" && row.wantedRevision === revision;
    if (outcome.kind === "done") return this.note(row, { appliedRevision: revision, tries: 1, ...(asked ? { state: "applied", code: null } : {}) }, revision);
    // Nothing came of it: as before the try. Without an answer it may have.
    const tries = outcome.kind === "silent" ? 1 : triesBefore;
    if (outcome.kind === "away" || outcome.kind === "busy") await this.rows.set(row, { tries });
    else await this.note(row, { tries, ...(asked ? { state: "failed", code: outcome.kind === "silent" ? "CREDENTIAL_NO_ANSWER" : outcome.code } : {}) }, revision);
    // Taken back meanwhile, and there is nothing to take back.
    if (!row.wanted && notHeld(row)) await this.withdrawn(row);
  }

  private async loggedOut(line: Line, row: HostCredentialStateRow, outcome: Outcome): Promise<void> {
    if (outcome.kind === "done") {
      // Those that waited for this one's end.
      for (const [key, at] of [...line.after]) if (at === Infinity) line.after.delete(key);
      return this.withdrawn(row);
    }
    if (!row.wanted && outcome.kind !== "away" && outcome.kind !== "busy") await this.note(row, { code: outcome.kind === "silent" ? "CREDENTIAL_NO_ANSWER" : outcome.code });
  }

  private async withdrawn(row: HostCredentialStateRow): Promise<void> {
    if (row.wanted) await this.rows.set(row, { appliedRevision: null, tries: 0, ...(row.state === "conflict" ? {} : { state: "waiting", code: null }) });
    else await this.rows.drop(row);
    this.rows.record(row, { state: "withdrawn", code: null });
    this.deps.changed(row.hostId);
  }

  private async note(row: HostCredentialStateRow, change: RowChange, revision: string | null = null): Promise<void> {
    if (!(await this.rows.set(row, change))) return;
    this.rows.record(row, { state: row.state, code: row.code, revision });
    this.deps.changed(row.hostId);
  }

  private async signOutOfAll(line: Line, ms: number): Promise<void> {
    const { hostId } = line;
    try {
      const organizationId = await this.rows.scopeOf(hostId);
      if (organizationId === null) return;
      for (const row of (await this.rows.of(hostId)).values()) {
        if (row.kind !== "login" || notHeld(row)) continue;
        const outcome = await this.signOut(organizationId, hostId, row.target, ms);
        if (outcome.kind !== "done") continue;
        await this.deps.credentials.writing([organizationId], async () => {
          const now = (await this.rows.of(hostId)).get(row.credentialId);
          if (now) await this.withdrawn(now);
        });
      }
    } catch (error) {
      this.logger.warn(`Sign a leaving host out failed host=${hostId}: ${error instanceof Error ? error.name : "error"}`);
    }
  }
}

/** One thing to do: a new value and a withdrawal are new ones, with all their tries. */
const keyOf = (row: HostCredentialStateRow): string => `${row.credentialId} ${row.wanted ? row.wantedRevision ?? "" : "out"}`;
const signedIn = (row: HostCredentialStateRow): boolean => row.state === "conflict" || (row.state === "applied" && row.appliedRevision === row.wantedRevision);
const says = (result: ExecResult | Outcome, words: string): boolean => !("kind" in result) && result.exitCode > 0 && result.stderr.includes(words);
