import { randomUUID } from "node:crypto";
import type { AgentJobState, ExecOutput } from "@pdmux/protocol";
import type { AgentJobsService } from "../agents/agent-jobs.service";
import type { AuditEntry } from "../audit/audit-events";
import { AppException } from "../common/app-exception";
import { SIGN_IN_NEEDS_PERSON, type SignInCaller } from "../fleet/credential-grant";
import type { HostsService } from "../hosts/hosts.service";
import { permissionAudit } from "../key-permissions/key-permissions.service";
import { DEVICE_SIGN_INS, KEY_SIGN_IN_PROGRAMS, type SignInProgram } from "./cli-commands";
import { SYSTEM_CLOCK, type DeliveryClock } from "./host-credential-delivery";
import type { HostTurns } from "./host-turns";
import { deviceCodeIn, SignInOutput } from "./sign-in-output";

/** How long a person has: as long as the CLIs' own codes. The host ends the command by itself then too. */
export const SIGN_IN_MS = 15 * 60_000;
/** How long the outcome can be read. */
export const SIGN_IN_KEPT_MS = 5 * 60_000;
/** How often a host is asked again to stop a command it has not said is over. */
export const SIGN_IN_STOP_MS = 10_000;
/** How often it is looked at whether a key that has one running may still sign hosts in. */
export const SIGN_IN_KEY_CHECK_MS = 10_000;
/**
 * How many one person and all their keys start in this time, REST and MCP together: each has the vendor make a code. A
 * person enters each code by hand, so they do not come to one a minute for long.
 */
export const SIGN_IN_STARTS = { limit: 10, windowMs: 10 * 60_000 };

export interface SignInView {
  id: string;
  hostId: string;
  program: SignInProgram;
  state: "preparing" | "waiting" | "signed-in" | "expired" | "failed";
  /** What the person types on the sign-in page; null until the CLI has printed it, and once it is over. */
  userCode: string | null;
  /** The sign-in page; null unless it is on the program's own site. */
  url: string | null;
  expiresAt: string;
  /** Why it failed. */
  code: string | null;
  /** The API key that started it; null when a person did. */
  apiKey: { id: string; name: string | null } | null;
}

/** What a start would do, for whoever asks first. */
export interface SignInPlan {
  hostId: string;
  label: string;
  /** The caller's own sign-in there, which this one would take the place of. */
  replaces: string | null;
}

interface SignIn {
  view: SignInView;
  organizationId: string;
  by: SignInCaller;
  output: SignInOutput | null;
  timer: () => void;
  /** Takes back the next look at its key. */
  unwatch: () => void;
}

/** A command on a host that is not known to be over. */
interface Job {
  id: string;
  hostId: string;
  program: SignInProgram;
  start: () => boolean;
  /** The host said that it has it. */
  seen: boolean;
  /** Asks again to stop it; set once it is to stop. */
  stopping: (() => void) | null;
  until: number;
}

/** Why a key's sign-in was ended for it: the permission is gone, or the key itself. */
export type SignInKeyGone = "KEY_PERMISSION_GONE" | "KEY_GONE";

export interface SignInDeps {
  hosts: Pick<HostsService, "get" | "desktopShared">;
  jobs: Pick<AgentJobsService, "ability" | "streams" | "start" | "stop" | "check">;
  turns: HostTurns;
  audit(entry: AuditEntry): void;
  /** Why this caller's key may no longer sign hosts in, looked up now; null while it may. Throws when that cannot be read. */
  keyGone(by: SignInCaller): Promise<SignInKeyGone | null>;
  clock?: DeliveryClock;
}

/**
 * Sign-ins with a device code, run on a host and finished by a person in a browser (`docs/CONTRACTS.md` C8-3).
 *
 * ⚠ THE CODE IS IN THIS MEMORY AND IN THE ANSWER TO WHO STARTED IT. Whoever types it in signs the host in to THEIR
 * account, so it is not in the database, a log, the audit trail or an event, and not in the clear in the host's files
 * (`sign-in-output.ts`).
 *
 * ⚠ A KEY REACHES ONLY WHAT THIS SAME KEY STARTED: of any other sign-in it hears that there is one, and no more. A person
 * also reaches what their own keys started, and is told which key did (`reaches`).
 *
 * ⚠ A KEY'S SIGN-IN ENDS WITH WHAT LET THE KEY START IT: at once when the permission is taken back here, and at the next
 * look (`SIGN_IN_KEY_CHECK_MS`) when its time ran out, the key is gone, or another server process took it back.
 *
 * ⚠ A COMMAND IS OVER WHEN ITS HOST SAYS SO. Until then the host is asked again to stop it, also after it was away.
 */
export class DeviceSignIns {
  private readonly signIns = new Map<string, SignIn>();
  private readonly jobs = new Map<string, Job>();
  private readonly turnsHeld = new Map<string, () => void>();
  /** The starts of the last `SIGN_IN_STARTS.windowMs` that reached a host, oldest first. In this process's memory. */
  private starts: { userId: string; at: number }[] = [];
  private readonly clock: DeliveryClock;

  constructor(private readonly deps: SignInDeps) {
    this.clock = deps.clock ?? SYSTEM_CLOCK;
  }

  /** What `start` would do, refused as that would be. Starts nothing and asks the host nothing. */
  async plan(organizationId: string, asked: string, program: SignInProgram, by: SignInCaller): Promise<SignInPlan> {
    const { id: hostId, label } = await this.hostFor(organizationId, asked, program, by);
    const replaces = this.replacedBy(by, hostId)?.view.id ?? null;
    this.judgeStarts(by.userId);
    return { hostId, label, replaces };
  }

  /** The host, when a sign-in can run on it. */
  private async hostFor(organizationId: string, asked: string, program: SignInProgram, by: SignInCaller): Promise<{ id: string; label: string }> {
    // gh is no AI program: what the key was given does not say that it signs a host in to GitHub.
    if (by.key && !KEY_SIGN_IN_PROGRAMS.some((name) => name === program)) {
      throw new AppException(SIGN_IN_NEEDS_PERSON.code, `Signing ${program} in needs a signed-in person: an API key signs in AI programs only`, SIGN_IN_NEEDS_PERSON.status);
    }
    const { id: hostId, label, enabled } = await this.deps.hosts.get(organizationId, asked);
    if (!enabled) throw new AppException("HOST_DISABLED", "This host is disabled", 409);
    // The person's own computer, as for every other credential.
    if ((await this.deps.hosts.desktopShared([hostId])).has(hostId)) throw new AppException("CREDENTIAL_HOST_DESKTOP", "A computer shared by a desktop app signs in on its own", 409);
    const ability = this.deps.jobs.ability(hostId);
    if (ability === "away") throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
    if (ability === "none" || !this.deps.jobs.streams(hostId)) throw new AppException("AGENT_UPDATE_REQUIRED", "This host's agent is too old for this, or its system cannot do it", 409);
    return { id: hostId, label };
  }

  /** The caller's own sign-in on this host that a new one takes the place of. Throws when there is one that it may not. */
  private replacedBy(by: SignInCaller, hostId: string): SignIn | undefined {
    const running = this.runningOn(hostId);
    if (!running) return undefined;
    if (!reaches(by, running)) throw by.key ? notOwn() : busy();
    const { id, apiKey } = running.view;
    // The person is told, and decides: theirs does not silently take the place of what their key is doing.
    if (apiKey && !by.key) throw busy({ signInId: id, apiKey });
    return running;
  }

  private runningOn(hostId: string): SignIn | undefined {
    return [...this.signIns.values()].find(({ view, output }) => view.hostId === hostId && output !== null);
  }

  async start(organizationId: string, asked: string, program: SignInProgram, by: SignInCaller): Promise<SignInView> {
    const { id: hostId } = await this.hostFor(organizationId, asked, program, by);
    // Nothing waits from here to the start, so two requests cannot both find the host free.
    const running = this.replacedBy(by, hostId);
    this.judgeStarts(by.userId);
    if (!this.turnsHeld.has(hostId)) {
      const release = this.deps.turns.take(hostId);
      if (!release) throw busy();
      this.turnsHeld.set(hostId, release);
    }

    const id = randomUUID();
    const output = new SignInOutput();
    const what = { jobId: id, ...output.command(DEVICE_SIGN_INS[program]), cwd: null, timeoutMs: SIGN_IN_MS, stream: true };
    const until = this.clock.now() + SIGN_IN_MS;
    const job: Job = { id, hostId, program, start: () => this.deps.jobs.start(hostId, what), seen: false, stopping: null, until };
    this.jobs.set(id, job);
    // ⚠ AFTER THE NEW ONE IS NOTED: the end of the host's last command gives its turn away.
    if (running) this.end(running, "failed", "SIGN_IN_CANCELLED");
    if (!job.start()) {
      this.over(job);
      throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
    }
    this.starts.push({ userId: by.userId, at: this.clock.now() });
    const signIn: SignIn = {
      view: { id, hostId, program, state: "preparing", userCode: null, url: null, expiresAt: new Date(until).toISOString(), code: null, apiKey: by.key && { id: by.key.id, name: by.key.name } },
      organizationId, by, output, timer: this.clock.after(SIGN_IN_MS, () => this.end(signIn, "expired", "SIGN_IN_EXPIRED")), unwatch: () => undefined,
    };
    this.signIns.set(id, signIn);
    if (by.key) this.watch(signIn);
    return { ...signIn.view };
  }

  /** ⚠ BEFORE ANYTHING IS SENT, HELD OR ENDED: over the limit the host hears nothing and what runs goes on. */
  private judgeStarts(userId: string): void {
    const now = this.clock.now();
    this.starts = this.starts.filter(({ at }) => now - at < SIGN_IN_STARTS.windowMs);
    const own = this.starts.filter((start) => start.userId === userId);
    const oldest = own[own.length - SIGN_IN_STARTS.limit];
    if (oldest) throw tooMany(Math.ceil((oldest.at + SIGN_IN_STARTS.windowMs - now) / 1000));
  }

  /** ⚠ TO WHO STARTED IT ONLY, and to the person whose key did. For any other person there is none. */
  get(organizationId: string, hostId: string, id: string, by: SignInCaller): SignInView {
    return { ...this.find(organizationId, hostId, id, by).view };
  }

  /** Gives it up. One that is over already is as it was. */
  cancel(organizationId: string, hostId: string, id: string, by: SignInCaller): SignInView {
    const signIn = this.find(organizationId, hostId, id, by);
    this.end(signIn, "failed", "SIGN_IN_CANCELLED", by);
    return { ...signIn.view };
  }

  /** ⚠ THE CALLER HAS JUDGED THE HOST: a key is told that somebody else's sign-in is under way on it. */
  private find(organizationId: string, hostId: string, id: string, by: SignInCaller): SignIn {
    const found = this.signIns.get(id.toLowerCase());
    if (!found || !reaches(by, found) || found.organizationId !== organizationId || found.view.hostId !== hostId.toLowerCase()) {
      const running = this.runningOn(hostId.toLowerCase());
      // Whatever id it asked for, so that the answer does not say whether it guessed one.
      if (by.key && running && !reaches(by, running)) throw notOwn();
      throw new AppException("SIGN_IN_NOT_FOUND", "Sign-in not found", 404);
    }
    return found;
  }

  // ---------------------------------------------------------------- what the host says

  /** What a job printed. False when it is none of these. */
  takeOutput(hostId: string, { commandId, seq, stdout }: ExecOutput): boolean {
    const id = commandId.toLowerCase();
    if (this.jobs.get(id)?.hostId !== hostId) return false;
    const signIn = this.signIns.get(id);
    if (!signIn?.output) return true;
    signIn.output.take(seq, stdout);
    const { userCode, url } = deviceCodeIn(signIn.output.lines(), DEVICE_SIGN_INS[signIn.view.program].domain);
    if (userCode !== null) signIn.view = { ...signIn.view, state: "waiting", userCode, url };
    return true;
  }

  /** Where a job is. False when it is none of these. */
  takeState(hostId: string, state: AgentJobState): boolean {
    const id = state.jobId.toLowerCase();
    const job = this.jobs.get(id);
    if (job?.hostId !== hostId) return false;
    if (state.state === "running") {
      const first = !job.seen;
      job.seen = true;
      // Its stop may have come before its start was done. After that the timer asks again.
      if (first && job.stopping) this.deps.jobs.stop(hostId, id);
      return true;
    }
    this.over(job);
    const signIn = this.signIns.get(id);
    if (!signIn?.output) return true;
    if (state.state === "exited" && state.exitCode === 0) this.end(signIn, "signed-in", null);
    else if (state.timedOut) this.end(signIn, "expired", "SIGN_IN_EXPIRED");
    else if (state.exitCode === 127) this.end(signIn, "failed", "COMMAND_NOT_FOUND");
    // The agent's own reasons only: its sentence can hold what the command printed.
    else this.end(signIn, "failed", state.code !== null && /^[A-Z]+(_[A-Z]+)*$/.test(state.code) ? state.code : "SIGN_IN_FAILED");
    return true;
  }

  /** A host is there again: what it may not have heard is said once more. */
  connected(hostId: string): void {
    if (this.deps.jobs.ability(hostId) !== "jobs") return;
    for (const job of [...this.jobs.values()].filter((entry) => entry.hostId === hostId)) {
      if (job.stopping) this.deps.jobs.stop(hostId, job.id);
      // The same id starts nothing twice.
      else if (!job.seen) job.start();
      else this.deps.jobs.check(hostId, [job.id]);
    }
  }

  // ---------------------------------------------------------------- the key that started it

  /** The permission of this key was taken back. */
  takenBack(keyId: string): void {
    for (const signIn of [...this.signIns.values()]) if (signIn.by.key?.id === keyId) this.end(signIn, "failed", "KEY_PERMISSION_GONE");
  }

  private watch(signIn: SignIn): void {
    signIn.unwatch = this.clock.after(SIGN_IN_KEY_CHECK_MS, () => void this.lookAtKey(signIn));
  }

  private async lookAtKey(signIn: SignIn): Promise<void> {
    // What cannot be read now is read at the next look; the sign-in's own end is the bound.
    const gone = await this.deps.keyGone(signIn.by).catch(() => null);
    if (signIn.output === null) return;
    if (gone) this.end(signIn, "failed", gone);
    else this.watch(signIn);
  }

  /** The host is about to be deleted. */
  leave(hostId: string): void {
    for (const signIn of [...this.signIns.values()]) if (signIn.view.hostId === hostId) this.end(signIn, "failed", "SIGN_IN_CANCELLED");
  }

  /** The server stops: every command is asked to, while the hosts can still hear it. */
  close(): void {
    for (const signIn of [...this.signIns.values()]) {
      this.end(signIn, "failed", "SIGN_IN_CANCELLED");
      signIn.timer();
    }
    for (const job of this.jobs.values()) job.stopping?.();
  }

  // ---------------------------------------------------------------- the end

  private end(signIn: SignIn, state: SignInView["state"], code: string | null, cancelledBy?: SignInCaller): void {
    if (signIn.output === null) return;
    const { id, hostId, program, apiKey } = signIn.view;
    signIn.output = null;
    signIn.view = { ...signIn.view, state, code, userCode: null, url: null };
    signIn.unwatch();
    signIn.timer();
    signIn.timer = this.clock.after(SIGN_IN_KEPT_MS, () => this.signIns.delete(id));
    const { userId, key } = signIn.by;
    this.deps.audit({
      action: "host.sign-in.end", actorId: userId, targetType: "host", targetId: hostId,
      metadata: {
        program, signInId: id, state, code,
        ...(key ? { apiKey, ...permissionAudit(key.used), ...(cancelledBy ? { cancelledBy: cancelledBy.key ? "key" : "person" } : {}) } : {}),
      },
    });
    const job = this.jobs.get(id);
    if (job) this.stop(job);
  }

  private stop(job: Job): void {
    job.stopping = this.clock.after(SIGN_IN_STOP_MS, () => {
      // Past its own time limit the host has ended it, whether or not it ever says so.
      if (this.clock.now() > job.until + SIGN_IN_STOP_MS) this.over(job);
      else this.stop(job);
    });
    this.deps.jobs.stop(job.hostId, job.id);
  }

  private over(job: Job): void {
    job.stopping?.();
    this.jobs.delete(job.id);
    this.freeTurn(job.hostId);
  }

  private freeTurn(hostId: string): void {
    if ([...this.jobs.values()].some((job) => job.hostId === hostId)) return;
    const release = this.turnsHeld.get(hostId);
    this.turnsHeld.delete(hostId);
    release?.();
  }
}

/** ⚠ THE ONE RULE OF WHOSE A SIGN-IN IS: the same person's, and for a key the same key's. */
function reaches(by: SignInCaller, { by: starter }: SignIn): boolean {
  return starter.userId === by.userId && (by.key === null || starter.key?.id === by.key.id);
}

const busy = (details?: { signInId: string; apiKey: SignInView["apiKey"] }): AppException =>
  new AppException("SIGN_IN_BUSY", details ? "One of your API keys is signing this host in" : "Something else is signing in or out on this host", 409, details);
const tooMany = (retryAfterSeconds: number): AppException =>
  new AppException("RATE_LIMIT_EXCEEDED", `Too many sign-ins: one person and their API keys start at most ${SIGN_IN_STARTS.limit} in ${SIGN_IN_STARTS.windowMs / 60_000} minutes. Try again in ${retryAfterSeconds} seconds`, 429, { retryAfterSeconds });
/** ⚠ NOT WHO, NOT WHAT: a key learns only that it has to wait. */
const notOwn = (): AppException => new AppException("SIGN_IN_NOT_OWN", "A sign-in is under way on this host, and this API key did not start it", 409);
