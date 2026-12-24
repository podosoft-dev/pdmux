import { beforeEach, describe, expect, it } from "bun:test";
import { agentDownstreamSchema, agentJobStateSchema, type AgentJobStart, type AgentJobState } from "@pdmux/protocol";
import { AgentJobsService } from "../agents/agent-jobs.service";
import type { AuditEntry } from "../audit/audit-events";
import type { SignInCaller } from "../fleet/credential-grant";
import { DeviceSignIns, SIGN_IN_KEPT_MS, SIGN_IN_KEY_CHECK_MS, SIGN_IN_MS, SIGN_IN_STARTS, SIGN_IN_STOP_MS, type SignInKeyGone } from "./device-sign-ins";
import { fakeClock } from "./host-credential-delivery.fixture";
import { ORG, OTHER_ORG, refusal } from "./host-credentials.fixture";
import { HostTurns } from "./host-turns";

/** Sign-ins with a device code, against a host that runs jobs as the contract has it (C6-9). */

const HOST = "11111111-1111-4111-8111-111111111111";
const OTHER_HOST = "22222222-2222-4222-8222-222222222222";
const CODE = "QWER-7Z9XK";
const CODEX = `Open https://auth.openai.com/codex/device\n   \u001b[94m${CODE}\u001b[0m\n`;

const person = (userId: string): SignInCaller => ({ userId, key: null });
const keyOf = (userId: string, id: string): SignInCaller => ({ userId, key: { id, name: `${id} name`, used: { id: `${id} permission`, name: "hosts:ai-sign-in", expiresAt: new Date(0) } } });
const [ANN, BOB] = [person("ann"), person("bob")];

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
  /** What is said of a key that is looked at: by its id, "unread" for a look that fails. */
  const keys = new Map<string, SignInKeyGone | "unread">();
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
        return { id: hostId, label: "box", enabled: state.enabled } as never;
      },
      desktopShared: async () => new Set(state.shared ? [HOST] : []),
    },
    jobs, turns, audit: (entry) => { audits.push(entry); }, clock,
    keyGone: async ({ key }) => {
      const said = keys.get(key!.id) ?? null;
      if (said === "unread") throw new Error("the database is away");
      return said;
    },
  });
  jobs.keptBy(signIns);
  jobs.onReady(async (hostId) => signIns.connected(hostId));
  return {
    clock, audits, turns, running, frames, passedOn, state, signIns, jobs, say, keys,
    connect: () => connect(HOST),
    start: (by = ANN, program: "codex" | "gh" = "codex", hostId = HOST) => signIns.start(ORG, hostId, program, by),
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
    expect(made).toEqual({ ...base, state: "preparing", userCode: null, url: null, code: null, apiKey: null } as typeof made);
    expect(h.running.get(made.id)).toMatchObject({ command: "sh", timeoutMs: SIGN_IN_MS, stream: true });
    expect(h.running.get(made.id)!.args.slice(-3)).toEqual(["codex", "login", "--device-auth"]);
    h.prints(made.id, CODEX);
    expect(h.signIns.get(ORG, HOST, made.id, ANN)).toEqual({ ...base, state: "waiting", userCode: CODE, url: "https://auth.openai.com/codex/device", code: null, apiKey: null } as typeof made);
    h.running.delete(made.id);
    await h.say({ jobId: made.id, state: "exited", exitCode: 0 });
    expect(h.signIns.get(ORG, HOST, made.id, ANN)).toEqual({ ...base, state: "signed-in", userCode: null, url: null, code: null, apiKey: null } as typeof made);
    await h.pass(SIGN_IN_KEPT_MS);
    expect((await refusal((async () => h.signIns.get(ORG, HOST, made.id, ANN))())).code).toBe("SIGN_IN_NOT_FOUND");
    expect([h.clock.waiting, h.passedOn]).toEqual([0, []]);
  });

  it("[TC-PDHOST-113] shows no address of another site, and says why one fails", async () => {
    const other = await h.start(ANN, "gh");
    h.prints(other.id, CODEX);
    expect(h.signIns.get(ORG, HOST, other.id, ANN)).toMatchObject({ state: "waiting", userCode: CODE, url: null });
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
      expect(h.signIns.get(ORG, HOST, id, ANN)).toMatchObject({ state, code, userCode: null });
    }
  });

  it("[TC-PDHOST-114] five that are given up leave no command, no timer and the host free", async () => {
    for (let i = 0; i < 5; i += 1) {
      const { id } = await h.start();
      h.prints(id, CODEX);
      expect(h.running.size).toBe(1);
      expect(h.signIns.cancel(ORG, HOST, id, ANN)).toMatchObject({ state: "failed", code: "SIGN_IN_CANCELLED", userCode: null, url: null });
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
    expect([h.signIns.get(ORG, HOST, id, ANN).state, h.running.size]).toEqual(["waiting", 1]);
    await h.pass(1);
    expect([h.signIns.get(ORG, HOST, id, ANN).state, h.signIns.get(ORG, HOST, id, ANN).code, h.running.size]).toEqual(["expired", "SIGN_IN_EXPIRED", 0]);
  });

  it("[TC-PDHOST-114] a host that does not answer is asked until it does, and the host is not free before", async () => {
    const { id } = await h.start();
    h.state.deaf = true;
    h.signIns.cancel(ORG, HOST, id, ANN);
    expect([h.running.size, h.turns.take(HOST)]).toEqual([1, null]);
    await h.pass(SIGN_IN_STOP_MS);
    h.state.deaf = false;
    await h.pass(SIGN_IN_STOP_MS);
    expect(h.running.size).toBe(0);
    // One that never answers: the command's own limit has ended it.
    const lost = await h.start();
    h.state.deaf = true;
    h.signIns.cancel(ORG, HOST, lost.id, ANN);
    await h.pass(SIGN_IN_MS + 3 * SIGN_IN_STOP_MS);
    expect([h.turns.take(HOST) !== null, h.clock.waiting]).toEqual([true, 0]);
  });

  it("[TC-PDHOST-114] a host that was away is told again: to stop, to start what it never heard of, or asked how it stands", async () => {
    const one = await h.start();
    h.state.up = false;
    h.signIns.cancel(ORG, HOST, one.id, ANN);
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
    await h.start(ANN, "gh", OTHER_HOST);
    h.signIns.leave(OTHER_HOST);
    expect(h.running.size).toBe(1);
    h.signIns.close();
    expect([h.running.size, h.clock.waiting]).toEqual([0, 0]);
    const other = "33333333-3333-4333-8333-333333333333";
    await h.say({ jobId: other, state: "running" });
    expect([h.passedOn, h.jobs.takeOutput(HOST, { commandId: other, seq: 0, stdout: "", stderr: "", stdoutCut: false, stderrCut: false })]).toEqual([[other], false]);
  });

  it("[TC-PDHOST-115] only who started it sees it or ends it, on its own host and in its own scope", async () => {
    const { id } = await h.start(ANN);
    h.prints(id, CODEX);
    const refused = [[ORG, HOST, BOB], [ORG, OTHER_HOST, ANN], [OTHER_ORG, HOST, ANN]] as const;
    for (const [org, host, user] of refused) {
      for (const ask of ["get", "cancel"] as const) {
        const said = await refusal((async () => h.signIns[ask](org, host, id, user))());
        expect([said.code, said.status, said.text.includes(CODE)]).toEqual(["SIGN_IN_NOT_FOUND", 404, false]);
      }
    }
    // Another host cannot put a code of its own there, or end it.
    h.prints(id, "code AAAA-BBBBB\n", 0, OTHER_HOST);
    await h.say({ jobId: id, state: "exited", exitCode: 0 }, OTHER_HOST);
    expect(h.signIns.get(ORG, HOST, id, ANN)).toMatchObject({ state: "waiting", userCode: CODE });
    expect(JSON.stringify(h.audits)).not.toContain(CODE);
  });

  it("[TC-PDHOST-112] one on a host: another person's is refused, one's own takes its place, and a value's sign-in is waited for", async () => {
    const first = await h.start(ANN);
    expect((await refusal(h.start(BOB))).code).toBe("SIGN_IN_BUSY");
    const second = await h.start(ANN, "gh");
    expect([[...h.running.keys()], h.signIns.get(ORG, HOST, first.id, ANN).code]).toEqual([[second.id], "SIGN_IN_CANCELLED"]);
    expect(h.turns.take(HOST)).toBeNull();
    h.signIns.cancel(ORG, HOST, second.id, ANN);
    const release = h.turns.take(HOST)!;
    expect((await refusal(h.start())).code).toBe("SIGN_IN_BUSY");
    release();
    expect((await h.start(BOB)).state).toBe("preparing");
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
    expect((await refusal(h.signIns.start(OTHER_ORG, HOST, "codex", ANN))).code).toBe("HOST_NOT_FOUND");
  });

  it("[TC-PDMCP-409] a key reaches only its own: of a person's, another key's or another user's it hears that there is one, whatever it asks", async () => {
    const [mine, other] = [keyOf("ann", "k1"), keyOf("ann", "k2")];
    const NOWHERE = "33333333-3333-4333-8333-333333333333";
    for (const starter of [ANN, other, BOB, keyOf("bob", "k3")]) {
      h = harness();
      const { id } = await h.start(starter);
      h.prints(id, CODEX);
      const asks: (() => unknown)[] = [
        () => h.signIns.get(ORG, HOST, id, mine), () => h.signIns.cancel(ORG, HOST, id, mine), () => h.signIns.get(ORG, HOST, NOWHERE, mine),
        () => h.start(mine), () => h.signIns.plan(ORG, HOST, "codex", mine),
      ];
      const said = await Promise.all(asks.map((ask) => refusal((async () => ask())())));
      // One answer, and nothing in it of the sign-in or of who started it.
      expect(new Set(said.map((each) => JSON.stringify(each)))).toEqual(new Set([JSON.stringify({ code: "SIGN_IN_NOT_OWN", status: 409, text: "A sign-in is under way on this host, and this API key did not start it {}" })]));
      expect([h.signIns.get(ORG, HOST, id, starter).userCode, [...h.running.keys()]]).toEqual([CODE, [id]]);
      // Once it is over there is nothing to say of it, also of its end.
      h.signIns.cancel(ORG, HOST, id, starter);
      expect((await refusal((async () => h.signIns.get(ORG, HOST, id, mine))())).code).toBe("SIGN_IN_NOT_FOUND");
      expect((await h.start(mine)).apiKey).toEqual({ id: "k1", name: "k1 name" });
    }
  });

  it("[TC-PDMCP-408] a person sees and ends what their own key started, is told which key, and does not replace it unasked; another person does not reach it", async () => {
    const mine = keyOf("ann", "k1");
    const { id } = await h.start(mine);
    h.prints(id, CODEX);
    const said = await refusal(h.start(ANN));
    expect([said.code, said.text]).toEqual(["SIGN_IN_BUSY", `One of your API keys is signing this host in ${JSON.stringify({ signInId: id, apiKey: { id: "k1", name: "k1 name" } })}`]);
    const theirs = await refusal(h.start(BOB));
    expect([theirs.code, theirs.text.includes("k1")]).toEqual(["SIGN_IN_BUSY", false]);
    expect((await refusal((async () => h.signIns.get(ORG, HOST, id, BOB))())).code).toBe("SIGN_IN_NOT_FOUND");
    expect(h.signIns.get(ORG, HOST, id, ANN)).toMatchObject({ state: "waiting", userCode: CODE, apiKey: { id: "k1", name: "k1 name" } });
    expect(h.signIns.cancel(ORG, HOST, id, ANN).code).toBe("SIGN_IN_CANCELLED");
    expect(h.signIns.get(ORG, HOST, id, mine).code).toBe("SIGN_IN_CANCELLED");
    expect([(await h.start(ANN)).apiKey, h.running.size]).toEqual([null, 1]);
  });

  it("[TC-PDMCP-408] a key's own next one takes the place of its last, which the plan names, and a key signs in no gh", async () => {
    const mine = keyOf("ann", "k1");
    expect(await h.signIns.plan(ORG, HOST, "codex", mine)).toEqual({ hostId: HOST, label: "box", replaces: null });
    const first = await h.start(mine);
    expect(await h.signIns.plan(ORG, HOST, "codex", mine)).toEqual({ hostId: HOST, label: "box", replaces: first.id });
    expect([...h.running.keys()]).toEqual([first.id]);
    const second = await h.start(mine);
    expect([[...h.running.keys()], h.signIns.get(ORG, HOST, first.id, mine).code]).toEqual([[second.id], "SIGN_IN_CANCELLED"]);
    expect(await refusal(h.start(mine, "gh"))).toMatchObject({ code: "CREDENTIAL_PERSON_REQUIRED", status: 403 });
    expect(h.running.size).toBe(1);
  });

  it("[TC-PDMCP-411] five of a key that fail, are given up, run out or lose the server leave no code, no command and no timer, and a row each", async () => {
    const mine = keyOf("ann", "k1");
    const ends: [string, (id: string) => unknown, object][] = [
      ["failed", (id) => { h.running.delete(id); return h.say({ jobId: id, state: "exited", exitCode: 1 }); }, { state: "failed", code: "SIGN_IN_FAILED" }],
      ["given up by the key", (id) => h.signIns.cancel(ORG, HOST, id, mine), { state: "failed", code: "SIGN_IN_CANCELLED", cancelledBy: "key" }],
      ["given up by the person", (id) => h.signIns.cancel(ORG, HOST, id, ANN), { state: "failed", code: "SIGN_IN_CANCELLED", cancelledBy: "person" }],
      ["run out", () => h.pass(SIGN_IN_MS), { state: "expired", code: "SIGN_IN_EXPIRED" }],
      ["the server stops", () => h.signIns.close(), { state: "failed", code: "SIGN_IN_CANCELLED" }],
    ];
    for (const [how, end, said] of ends) {
      h = harness();
      for (let i = 0; i < 5; i += 1) {
        const { id } = await h.start(mine);
        h.prints(id, CODEX);
        await end(id);
        expect([how, h.signIns.get(ORG, HOST, id, mine).userCode, h.signIns.get(ORG, HOST, id, mine).url, h.running.size]).toEqual([how, null, null, 0]);
        expect([how, h.audits[i]]).toEqual([how, {
          action: "host.sign-in.end", actorId: "ann", targetType: "host", targetId: HOST,
          metadata: { program: "codex", signInId: id, ...said, apiKey: { id: "k1", name: "k1 name" }, permission: { id: "k1 permission", name: "hosts:ai-sign-in" } },
        }]);
      }
      await h.pass(SIGN_IN_KEPT_MS);
      expect([how, h.audits.length, h.clock.waiting, h.turns.take(HOST) !== null, JSON.stringify(h.audits).includes(CODE)]).toEqual([how, 5, 0, true, false]);
    }
  });

  it("[TC-PDMCP-458] one person and all their keys start ten in ten minutes; over it the host hears nothing, what runs goes on, and the answer says when", async () => {
    const [one, two] = [keyOf("ann", "k1"), keyOf("ann", "k2")];
    const { limit, windowMs } = SIGN_IN_STARTS;
    // The oldest is a minute older than the others, so when to try again is its time and not theirs.
    for (let i = 0; i < limit; i += 1) {
      const by = [one, two, ANN][i % 3]!;
      const { id } = await h.start(by);
      if (i < limit - 1) h.signIns.cancel(ORG, HOST, id, by);
      if (i === 0) await h.pass(60_000);
    }
    expect([limit, h.frames.filter((frame) => frame.startsWith("start")).length, h.running.size]).toEqual([10, 10, 1]);
    // The last is the first key's own, which another start of it would replace.
    const [last, frames] = [[...h.running.keys()], h.frames.length];
    const wait = windowMs / 1000 - 60;
    const refused = { code: "RATE_LIMIT_EXCEEDED", status: 429, text: `Too many sign-ins: one person and their API keys start at most 10 in 10 minutes. Try again in ${wait} seconds ${JSON.stringify({ retryAfterSeconds: wait })}` };
    expect(await refusal(h.start(one))).toEqual(refused);
    expect(await refusal(h.signIns.plan(ORG, HOST, "codex", one))).toEqual(refused);
    for (const by of [two, ANN]) expect(await refusal(h.start(by, "codex", OTHER_HOST))).toEqual(refused);
    expect([[...h.running.keys()], h.frames.length, h.signIns.get(ORG, HOST, last[0]!, one).state]).toEqual([last, frames, "preparing"]);
    // Another person is not counted with them.
    expect((await h.start(BOB, "codex", OTHER_HOST)).state).toBe("preparing");
    await h.pass(wait * 1000 - 1);
    expect((await refusal(h.start(one))).text).toContain("Try again in 1 seconds");
    await h.pass(1);
    expect((await h.start(one)).state).toBe("preparing");
  });

  it("[TC-PDMCP-458] a start that reached no host is not counted", async () => {
    const mine = keyOf("ann", "k1");
    const { id } = await h.start(BOB);
    for (let i = 0; i <= SIGN_IN_STARTS.limit; i += 1) expect((await refusal(h.start(mine))).code).toBe("SIGN_IN_NOT_OWN");
    h.signIns.cancel(ORG, HOST, id, BOB);
    h.state.up = false;
    for (let i = 0; i <= SIGN_IN_STARTS.limit; i += 1) expect((await refusal(h.start(mine))).code).toBe("HOST_OFFLINE");
    h.state.up = true;
    expect((await h.start(mine)).state).toBe("preparing");
  });

  it("[TC-PDMCP-459] a permission taken back ends that key's sign-ins at once, on every host, and nobody else's", async () => {
    const [mine, other] = [keyOf("ann", "k1"), keyOf("ann", "k2")];
    const HOSTS = [HOST, OTHER_HOST, "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"];
    const ids: string[] = [];
    for (const [i, by] of [mine, mine, other, ANN].entries()) ids.push((await h.start(by, "codex", HOSTS[i])).id);
    h.prints(ids[0]!, CODEX);
    h.signIns.takenBack("k1");
    expect([...h.running.keys()]).toEqual(ids.slice(2));
    expect(h.signIns.get(ORG, HOST, ids[0]!, ANN)).toMatchObject({ state: "failed", code: "KEY_PERMISSION_GONE", userCode: null, url: null });
    expect(h.audits).toEqual(ids.slice(0, 2).map((id, i) => ({
      action: "host.sign-in.end", actorId: "ann", targetType: "host", targetId: HOSTS[i]!,
      metadata: { program: "codex", signInId: id, state: "failed", code: "KEY_PERMISSION_GONE", apiKey: { id: "k1", name: "k1 name" }, permission: { id: "k1 permission", name: "hosts:ai-sign-in" } },
    })));
    expect(h.turns.take(HOST)).not.toBeNull();
  });

  it("[TC-PDMCP-459] a permission that ended or a key that is gone ends it at the next look; one that cannot be read is looked at again, and a person's is not looked at", async () => {
    const mine = keyOf("ann", "k1");
    for (const gone of ["KEY_PERMISSION_GONE", "KEY_GONE"] as const) {
      h = harness();
      const { id } = await h.start(mine);
      const persons = await h.start(ANN, "codex", OTHER_HOST);
      h.prints(id, CODEX);
      await h.pass(5 * SIGN_IN_KEY_CHECK_MS);
      h.keys.set("k1", "unread");
      await h.pass(2 * SIGN_IN_KEY_CHECK_MS);
      expect([gone, h.signIns.get(ORG, HOST, id, mine).state, h.running.size]).toEqual([gone, "waiting", 2]);
      h.keys.set("k1", gone);
      await h.pass(SIGN_IN_KEY_CHECK_MS);
      expect([gone, h.signIns.get(ORG, HOST, id, ANN), [...h.running.keys()]]).toMatchObject([gone, { state: "failed", code: gone, userCode: null, url: null }, [persons.id]]);
      expect([gone, h.audits]).toMatchObject([gone, [{ action: "host.sign-in.end", metadata: { signInId: id, code: gone, apiKey: { id: "k1" } } }]]);
      h.signIns.cancel(ORG, OTHER_HOST, persons.id, ANN);
      await h.pass(SIGN_IN_KEPT_MS);
      expect([gone, h.clock.waiting]).toEqual([gone, 0]);
    }
  });
});
