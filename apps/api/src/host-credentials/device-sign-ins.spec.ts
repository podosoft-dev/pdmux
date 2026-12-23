import { beforeEach, describe, expect, it } from "bun:test";
import { agentDownstreamSchema, agentJobStateSchema, type AgentJobStart, type AgentJobState } from "@pdmux/protocol";
import { AgentJobsService } from "../agents/agent-jobs.service";
import type { AuditEntry } from "../audit/audit-events";
import { DeviceSignIns, SIGN_IN_KEPT_MS, SIGN_IN_MS, SIGN_IN_STOP_MS } from "./device-sign-ins";
import { fakeClock } from "./host-credential-delivery.fixture";
import { ORG, OTHER_ORG, refusal } from "./host-credentials.fixture";
import { HostTurns } from "./host-turns";

/** Sign-ins with a device code, against a host that runs jobs as the contract has it (C6-9). */

const HOST = "11111111-1111-4111-8111-111111111111";
const OTHER_HOST = "22222222-2222-4222-8222-222222222222";
const CODE = "QWER-7Z9XK";
const CODEX = `Open https://auth.openai.com/codex/device\n   \u001b[94m${CODE}\u001b[0m\n`;

/** What the host's shell prints of a CLI's text: each letter added to the pad that came with the job. */
function printed(job: AgentJobStart, text: string): string {
  const letters = job.args[3]!;
  const pad = job.stdin!.split("\n");
  return text.split("\n").slice(0, -1).map((line, i) => `${i}:${[...line].map((letter, at) =>
    String((letters.indexOf(letter) + Number(pad[i]!.slice(at * 2, at * 2 + 2))) % 97).padStart(2, "0")).join("")}\n`).join("");
}

function harness() {
  const clock = fakeClock();
  const audits: AuditEntry[] = [];
  const turns = new HostTurns();
  /** What runs on the hosts, by job. */
  const running = new Map<string, AgentJobStart>();
  const frames: string[] = [];
  const passedOn: string[] = [];
  const state = { up: true, jobs: true, streams: true, enabled: true, shared: false, deaf: false };
  let connect: (hostId: string) => void = () => {};
  const say = (job: Partial<AgentJobState> & { jobId: string; state: AgentJobState["state"] }, hostId = HOST): Promise<void> => jobs.take(hostId, agentJobStateSchema.parse(job));
  const jobs: AgentJobsService = new AgentJobsService({
    isWelcomed: () => state.up,
    commandAbility: () => ({ jobs: state.jobs, execOutput: state.streams }) as never,
    onHostConnect: (handler) => { connect = (hostId) => void handler(hostId); return () => {}; },
    sendToHost: (hostId, frame) => {
      if (!state.up) return false;
      const parsed = agentDownstreamSchema.parse(JSON.parse(JSON.stringify(frame)));
      if (state.deaf) return true;
      if (parsed.type === "jobStart") {
        frames.push(`start ${parsed.job.jobId}`);
        running.set(parsed.job.jobId, parsed.job);
        void say({ jobId: parsed.job.jobId, state: "running" }, hostId);
      } else if (parsed.type === "jobStop") {
        frames.push(`stop ${parsed.jobId}`);
        void say({ jobId: parsed.jobId, state: running.delete(parsed.jobId) ? "stopped" : "unknown" }, hostId);
      } else if (parsed.type === "jobCheck") frames.push(`check ${parsed.jobIds.join()}`);
      return true;
    },
  });
  jobs.onState(async (_hostId, job) => { passedOn.push(job.jobId); });
  const signIns = new DeviceSignIns({
    hosts: {
      get: async (organizationId: string, hostId: string) => {
        if (organizationId !== ORG) throw Object.assign(new Error("Host not found"), { code: "HOST_NOT_FOUND", statusCode: 404 });
        return { id: hostId, enabled: state.enabled } as never;
      },
      desktopShared: async () => new Set(state.shared ? [HOST] : []),
    },
    jobs, turns, audit: (entry) => { audits.push(entry); }, clock,
  });
  jobs.keptBy(signIns);
  jobs.onReady(async (hostId) => signIns.connected(hostId));
  return {
    clock, audits, turns, running, frames, passedOn, state, signIns, jobs, say,
    connect: () => connect(HOST),
    start: (userId = "ann", program: "codex" | "gh" = "codex", hostId = HOST) => signIns.start(ORG, hostId, program, userId),
    prints: (id: string, text: string, seq = 0, hostId = HOST) => jobs.takeOutput(hostId, { commandId: id, seq, stdout: printed(running.get(id)!, text), stderr: "", stdoutCut: false, stderrCut: false }),
    pass: (ms: number) => clock.pass(ms, async () => { await Bun.sleep(0); }),
  };
}
let h: ReturnType<typeof harness>;
beforeEach(() => { h = harness(); });

describe("a sign-in with a device code", () => {
  it("[TC-PDHOST-113] prepares, shows the code and the address, and is done when the CLI ends well", async () => {
    const made = await h.start();
    const base = { id: made.id, hostId: HOST, program: "codex", expiresAt: new Date(h.clock.now() + SIGN_IN_MS).toISOString() };
    expect(made).toEqual({ ...base, state: "preparing", userCode: null, url: null, code: null } as typeof made);
    expect(h.running.get(made.id)).toMatchObject({ command: "sh", timeoutMs: SIGN_IN_MS, stream: true });
    expect(h.running.get(made.id)!.args.slice(-3)).toEqual(["codex", "login", "--device-auth"]);
    h.prints(made.id, CODEX);
    expect(h.signIns.get(ORG, HOST, made.id, "ann")).toEqual({ ...base, state: "waiting", userCode: CODE, url: "https://auth.openai.com/codex/device", code: null } as typeof made);
    h.running.delete(made.id);
    await h.say({ jobId: made.id, state: "exited", exitCode: 0 });
    expect(h.signIns.get(ORG, HOST, made.id, "ann")).toEqual({ ...base, state: "signed-in", userCode: null, url: null, code: null } as typeof made);
    await h.pass(SIGN_IN_KEPT_MS);
    expect((await refusal((async () => h.signIns.get(ORG, HOST, made.id, "ann"))())).code).toBe("SIGN_IN_NOT_FOUND");
    expect([h.clock.waiting, h.passedOn]).toEqual([0, []]);
  });

  it("[TC-PDHOST-113] shows no address of another site, and says why one fails", async () => {
    const other = await h.start("ann", "gh");
    h.prints(other.id, CODEX);
    expect(h.signIns.get(ORG, HOST, other.id, "ann")).toMatchObject({ state: "waiting", userCode: CODE, url: null });
    const ends: [Partial<AgentJobState>, string, string][] = [
      [{ state: "exited", exitCode: 127 }, "failed", "COMMAND_NOT_FOUND"],
      [{ state: "exited", exitCode: 1, message: CODE }, "failed", "SIGN_IN_FAILED"],
      [{ state: "unknown", code: "JOB_LIMIT" }, "failed", "JOB_LIMIT"],
      [{ state: "unknown", code: `x ${CODE}` }, "failed", "SIGN_IN_FAILED"],
      [{ state: "exited", exitCode: -1, timedOut: true }, "expired", "SIGN_IN_EXPIRED"],
    ];
    for (const [end, state, code] of ends) {
      const { id } = await h.start();
      h.running.delete(id);
      await h.say({ jobId: id, state: "exited", ...end });
      expect(h.signIns.get(ORG, HOST, id, "ann")).toMatchObject({ state, code, userCode: null });
    }
  });

  it("[TC-PDHOST-114] five that are given up leave no command, no timer and the host free", async () => {
    for (let i = 0; i < 5; i += 1) {
      const { id } = await h.start();
      h.prints(id, CODEX);
      expect(h.running.size).toBe(1);
      expect(h.signIns.cancel(ORG, HOST, id, "ann")).toMatchObject({ state: "failed", code: "SIGN_IN_CANCELLED", userCode: null, url: null });
      expect(h.running.size).toBe(0);
    }
    await h.pass(SIGN_IN_KEPT_MS);
    expect(h.clock.waiting).toBe(0);
    expect(h.turns.take(HOST)).not.toBeNull();
    expect(h.audits.map(({ action, actorId, metadata }) => [action, actorId, metadata?.code])).toEqual(Array.from({ length: 5 }, () => ["host.sign-in.end", "ann", "SIGN_IN_CANCELLED"]));
  });

  it("[TC-PDHOST-114] is over after a quarter of an hour, and the host is told", async () => {
    const { id } = await h.start();
    h.prints(id, CODEX);
    await h.pass(SIGN_IN_MS - 1);
    expect([h.signIns.get(ORG, HOST, id, "ann").state, h.running.size]).toEqual(["waiting", 1]);
    await h.pass(1);
    expect([h.signIns.get(ORG, HOST, id, "ann").state, h.signIns.get(ORG, HOST, id, "ann").code, h.running.size]).toEqual(["expired", "SIGN_IN_EXPIRED", 0]);
  });

  it("[TC-PDHOST-114] a host that does not answer is asked until it does, and the host is not free before", async () => {
    const { id } = await h.start();
    h.state.deaf = true;
    h.signIns.cancel(ORG, HOST, id, "ann");
    expect([h.running.size, h.turns.take(HOST)]).toEqual([1, null]);
    await h.pass(SIGN_IN_STOP_MS);
    h.state.deaf = false;
    await h.pass(SIGN_IN_STOP_MS);
    expect(h.running.size).toBe(0);
    // One that never answers: the command's own limit has ended it.
    const lost = await h.start();
    h.state.deaf = true;
    h.signIns.cancel(ORG, HOST, lost.id, "ann");
    await h.pass(SIGN_IN_MS + 3 * SIGN_IN_STOP_MS);
    expect([h.turns.take(HOST) !== null, h.clock.waiting]).toEqual([true, 0]);
  });

  it("[TC-PDHOST-114] a host that was away is told again: to stop, to start what it never heard of, or asked how it stands", async () => {
    const one = await h.start();
    h.state.up = false;
    h.signIns.cancel(ORG, HOST, one.id, "ann");
    expect(h.running.size).toBe(1);
    h.state.up = true;
    h.connect();
    expect(h.running.size).toBe(0);
    h.state.deaf = true;
    const two = await h.start();
    h.state.deaf = false;
    h.connect();
    expect([...h.running.keys()]).toEqual([two.id]);
    h.connect();
    expect(h.frames.at(-1)).toBe(`check ${two.id}`);
  });

  it("[TC-PDHOST-114] the server's end and the host's deletion stop it, and a job of somebody else is left to them", async () => {
    await h.start();
    await h.start("ann", "gh", OTHER_HOST);
    h.signIns.leave(OTHER_HOST);
    expect(h.running.size).toBe(1);
    h.signIns.close();
    expect([h.running.size, h.clock.waiting]).toEqual([0, 0]);
    const other = "33333333-3333-4333-8333-333333333333";
    await h.say({ jobId: other, state: "running" });
    expect([h.passedOn, h.jobs.takeOutput(HOST, { commandId: other, seq: 0, stdout: "", stderr: "", stdoutCut: false, stderrCut: false })]).toEqual([[other], false]);
  });

  it("[TC-PDHOST-115] only who started it sees it or ends it, on its own host and in its own scope", async () => {
    const { id } = await h.start("ann");
    h.prints(id, CODEX);
    const refused = [[ORG, HOST, "bob"], [ORG, OTHER_HOST, "ann"], [OTHER_ORG, HOST, "ann"]] as const;
    for (const [org, host, user] of refused) {
      for (const ask of ["get", "cancel"] as const) {
        const said = await refusal((async () => h.signIns[ask](org, host, id, user))());
        expect([said.code, said.status, said.text.includes(CODE)]).toEqual(["SIGN_IN_NOT_FOUND", 404, false]);
      }
    }
    // Another host cannot put a code of its own there, or end it.
    h.prints(id, "code AAAA-BBBBB\n", 0, OTHER_HOST);
    await h.say({ jobId: id, state: "exited", exitCode: 0 }, OTHER_HOST);
    expect(h.signIns.get(ORG, HOST, id, "ann")).toMatchObject({ state: "waiting", userCode: CODE });
    expect(JSON.stringify(h.audits)).not.toContain(CODE);
  });

  it("[TC-PDHOST-112] one on a host: another person's is refused, one's own takes its place, and a value's sign-in is waited for", async () => {
    const first = await h.start("ann");
    expect((await refusal(h.start("bob"))).code).toBe("SIGN_IN_BUSY");
    const second = await h.start("ann", "gh");
    expect([[...h.running.keys()], h.signIns.get(ORG, HOST, first.id, "ann").code]).toEqual([[second.id], "SIGN_IN_CANCELLED"]);
    expect(h.turns.take(HOST)).toBeNull();
    h.signIns.cancel(ORG, HOST, second.id, "ann");
    const release = h.turns.take(HOST)!;
    expect((await refusal(h.start())).code).toBe("SIGN_IN_BUSY");
    release();
    expect((await h.start("bob")).state).toBe("preparing");
  });

  it("[TC-PDHOST-112] is refused at once where it cannot run", async () => {
    const cases: [Partial<typeof h.state>, string][] = [
      [{ up: false }, "HOST_OFFLINE"], [{ jobs: false }, "AGENT_UPDATE_REQUIRED"], [{ streams: false }, "AGENT_UPDATE_REQUIRED"], [{ enabled: false }, "HOST_DISABLED"], [{ shared: true }, "CREDENTIAL_HOST_DESKTOP"],
    ];
    for (const [change, code] of cases) {
      h = harness();
      Object.assign(h.state, change);
      const said = await refusal(h.start());
      expect([said.code, said.status, h.frames, h.turns.take(HOST) !== null]).toEqual([code, 409, [], true]);
    }
    expect((await refusal(h.signIns.start(OTHER_ORG, HOST, "codex", "ann"))).code).toBe("HOST_NOT_FOUND");
  });
});
