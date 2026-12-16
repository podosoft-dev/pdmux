import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { apiKeySessionRecord } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import { cleanEngineRuns, flow, HOST, ORG, type Json } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, twoPrompts, type HeldSession } from "./held-session.fixture";
import { takenAt, type TypedSinceEnd } from "./run-leases";
import { workflowRoutes } from "./workflow-http.fixture";
import type { WorkflowActor } from "./workflows.service";

/**
 * A retry, a skip and a continue take the sessions of an ended run again, so all three ask the same about a person's typing
 * there: whatever the run ended of, only a signed-in person who names what they read goes on.
 */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const PERSON: WorkflowActor = { id: "owner", name: "Owner", canManage: false, person: true };
const VIA_MCP = { ...PERSON, canManage: true, viaKey: { kind: "mcp", id: "tok-1", name: "laptop", mayApprove: true } } as unknown as WorkflowActor;
const KEYS = { source: "keys" } as never;

async function refusal(work: Promise<unknown>): Promise<AppException> {
  try {
    await work;
  } catch (error: unknown) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error("Nothing was refused");
}

const typedInto = async (h: HeldSession, runId: string): Promise<TypedSinceEnd[]> => (await h.service.getRun(ORG, runId, PERSON)).typedSinceEnd;
const named = (typed: TypedSinceEnd[]): Array<{ nodeId: string; seen: string }> => typed.map((one) => ({ nodeId: one.nodeId, seen: one.typedAt }));
const runIds = async (h: HeldSession): Promise<string[]> => ((await h.db.query(`SELECT id FROM workflow_runs`)) as Array<{ id: string }>).map((row) => row.id);

/** A person types into the session five seconds on, while the run's turn is under way. */
async function personTypes(h: HeldSession): Promise<void> {
  h.clock.now += 5_000;
  await h.beat({ state: "busy", since: h.seconds(), humanInputAt: h.seconds(), humanInputBy: KEYS });
}

/** A run that ended because a person typed while its first turn was under way: its second prompt was refused. */
async function endedByTyping(): Promise<{ h: HeldSession; runId: string }> {
  const h = await heldSession();
  const { id: runId } = await h.start(twoPrompts());
  await personTypes(h);
  await h.turnEnds();
  expect(await h.run(runId)).toMatchObject({ status: "failed", code: "LEASE_INTERVENED" });
  return { h, runId };
}

describe("[TC-PDAUTO-241] a continue asks about a person's typing as a retry does", () => {
  it("[TC-PDAUTO-241] an API key and MCP cannot continue a run that a person's typing ended, whatever they name", async () => {
    const { h, runId } = await endedByTyping();
    const typed = await typedInto(h, runId);
    expect(typed).toHaveLength(1);
    const state = { enabled: true, session: {} as Json, admins: new Set<string>(["owner"]) };
    const handle = workflowRoutes({ service: h.service, engine: h.engine, state, audited: [], auditedBy: [] });
    for (const tier of ["write", "admin"] as const) {
      const identity = { keyId: `key-${tier}`, name: "deploy script", userId: "owner", tier, scopes: ["workflow:approve"], organizationId: ORG };
      state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: apiKeySessionRecord(identity as never, new Date(Date.now() + 60_000)), apiKey: identity };
      for (const body of [{ nodeId: "second", confirm: true }, { nodeId: "second", confirm: true, typed: named(typed) }]) {
        const answer = await handle(new Request(`http://localhost/workflows/runs/${runId}/continue`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
        expect([tier, answer.status, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([tier, 409, "LEASE_INTERVENED"]);
      }
    }
    for (const seen of [[], named(typed)]) {
      const refused = await refusal(h.service.continueRun(ORG, runId, VIA_MCP, { nodeId: "second", confirm: true, typed: seen }));
      expect(refused).toMatchObject({ code: "LEASE_INTERVENED", statusCode: 409, details: { nodeId: "pick", typed } });
    }
    await h.settleAll();
    expect(await runIds(h)).toEqual([runId]);
    expect(h.prompts()).toEqual(["Fix the test"]);
    // Nothing is held for a run that was not made.
    expect(await h.dispatches.leasesOfRun(ORG, runId)).toEqual([]);
    expect((await h.dispatches.lease(ORG, HOST, { backend: "tmux", sessionKey: "$1" }, { id: "owner", name: "Owner", via: "web" })).leaseId).toBeString();
  });

  it("[TC-PDAUTO-241] a signed-in person continues it by naming what they read, and the new run keeps who let it", async () => {
    const { h, runId } = await endedByTyping();
    const typed = await typedInto(h, runId);
    const later = [{ nodeId: "pick", seen: new Date(h.clock.now + 86_400_000).toISOString() }];
    for (const seen of [[], later]) {
      expect(await refusal(h.service.continueRun(ORG, runId, PERSON, { nodeId: "second", confirm: true, typed: seen }))).toMatchObject({ code: "LEASE_INTERVENED", details: { typed } });
    }
    const next = await h.service.continueRun(ORG, runId, PERSON, { nodeId: "second", confirm: true, typed: named(typed) });
    await h.settleAll();
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
    const made = await h.run(next.id);
    expect(made).toMatchObject({ status: "succeeded", trigger: "continue" });
    expect(made.changes).toEqual([expect.objectContaining({ action: "acknowledge", byId: "owner", byName: "Owner", nodeId: "pick", seen: typed[0]!.typedAt })]);
    // The session was taken anew for the new run: the typing from before that is not asked about again.
    expect(await typedInto(h, next.id)).toEqual([]);
  });

  it("[TC-PDAUTO-241] a run that ended well or was cancelled after a person typed is held to the same", async () => {
    for (const end of ["succeeded", "cancelled"] as const) {
      const h = await heldSession();
      const { id: runId } = await h.start(flow(
        [{ id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, { id: "first", type: "agent.prompt", config: { text: "Fix the test" } }, { id: "turn", type: "agent.wait" }],
        [["start", "pick"], ["pick", "first"], ["first", "turn"]],
      ));
      await personTypes(h);
      if (end === "cancelled") await h.service.cancelRun(ORG, runId, PERSON);
      await h.turnEnds();
      expect((await h.run(runId)).status).toBe(end);
      expect(await refusal(h.service.continueRun(ORG, runId, VIA_MCP, { nodeId: "first", confirm: true }))).toMatchObject({ code: "LEASE_INTERVENED" });
      expect(h.prompts()).toEqual(["Fix the test"]);
    }
  });

  it("[TC-PDAUTO-241] asks about a session the run had let go of itself, when the continue takes it again", async () => {
    const h = await heldSession();
    const { id: runId } = await h.start(flow(
      [{ id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, { id: "first", type: "agent.prompt", config: { text: "Fix the test" } }, { id: "release", type: "lease.release" }],
      [["start", "pick"], ["pick", "first"], ["first", "release"]],
    ));
    expect((await h.run(runId)).status).toBe("succeeded");
    await personTypes(h);
    // The run let the session go: the run itself has nothing to ask. A continue from before that step would hold it again.
    expect(await typedInto(h, runId)).toEqual([]);
    const refused = await refusal(h.service.continueRun(ORG, runId, PERSON, { nodeId: "release" }));
    expect(refused).toMatchObject({ code: "LEASE_INTERVENED", details: { typed: [{ nodeId: "pick", sessionName: "w1" }] } });
    const next = await h.service.continueRun(ORG, runId, PERSON, { nodeId: "release", typed: named((refused.details as { typed: TypedSinceEnd[] }).typed) });
    await h.settleAll();
    expect((await h.run(next.id)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-241] counts a carried session from when the new run took it, and a picked one from its pick", () => {
    const [made, picked] = [new Date("2026-12-16T10:00:00Z"), new Date("2026-12-16T08:00:00Z")];
    const pick = { createdAt: new Date("2026-12-16T07:59:00Z"), finishedAt: picked };
    expect(takenAt({ createdAt: made }, { ...pick, carriedFromRunId: "earlier" })).toBe(made.getTime());
    expect(takenAt({ createdAt: new Date("2026-12-16T07:00:00Z") }, { ...pick, carriedFromRunId: null })).toBe(picked.getTime());
  });

  it("[TC-PDAUTO-241] a key continues as before when nobody typed into the run's session", async () => {
    const h = await heldSession();
    h.refuses.push("Now commit it");
    const { id: runId, status } = await h.start(flow(
      [{ id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, { id: "first", type: "agent.prompt", config: { text: "Fix the test" } }, { id: "second", type: "agent.prompt", config: { text: "Now commit it" } }],
      [["start", "pick"], ["pick", "first"], ["first", "second"]],
    ));
    expect(status).toBe("failed");
    h.refuses.length = 0;
    const next = await h.service.continueRun(ORG, runId, VIA_MCP, { nodeId: "second", confirm: true });
    await h.settleAll();
    const made = await h.run(next.id);
    expect(made).toMatchObject({ status: "succeeded" });
    expect(made.changes ?? []).toEqual([]);
  });
});

/** The first turn, then a command that fails, then a second prompt: a run ended of something other than the typing. */
function failsAtCommand(wait: Array<[string, string, string?]> = [["turn", "cmd"]]): Json {
  return flow(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "first", type: "agent.prompt", config: { text: "Fix the test" } },
      { id: "turn", type: "agent.wait" },
      { id: "cmd", type: "host.exec", config: { hostId: HOST, command: "make" } },
      { id: "second", type: "agent.prompt", config: { text: "Now commit it" } },
    ],
    [["start", "pick"], ["pick", "first"], ["first", "turn"], ...wait, ["cmd", "second"]],
  );
}

interface Ended {
  h: HeldSession;
  runId: string;
  stepId: string;
  revision: number;
}

async function failedAtCommand(between: (h: HeldSession, runId: string) => Promise<void>, wait?: Array<[string, string, string?]>): Promise<Ended> {
  const h = await heldSession();
  h.answers.set("make", { exitCode: 2 });
  const { id: runId } = await h.start(failsAtCommand(wait));
  await between(h, runId);
  await h.turnEnds();
  const run = await h.run(runId);
  expect(run).toMatchObject({ status: "failed", code: "EXIT_NONZERO" });
  h.answers.set("make", { exitCode: 0 });
  return { h, runId, revision: run.revision, stepId: (await h.steps(runId)).get("cmd")!.id };
}

describe("[TC-PDAUTO-242] typing into a run's session is not forgotten when the run ends of something else", () => {
  it("[TC-PDAUTO-242] a key neither retries, skips nor continues past it, and the person's session gets nothing", async () => {
    const { h, runId, stepId, revision } = await failedAtCommand(personTypes);
    const typed = await typedInto(h, runId);
    expect(typed).toMatchObject([{ nodeId: "pick", typedBy: { source: "keys" } }]);
    expect(await refusal(h.service.retryStep(ORG, runId, stepId, VIA_MCP, revision, named(typed)))).toMatchObject({ code: "LEASE_INTERVENED", details: { typed } });
    expect(await refusal(h.service.skipStep(ORG, runId, stepId, VIA_MCP, revision))).toMatchObject({ code: "LEASE_INTERVENED", details: { typed } });
    expect(await refusal(h.service.continueRun(ORG, runId, VIA_MCP, { nodeId: "cmd" }))).toMatchObject({ code: "LEASE_INTERVENED", details: { typed } });
    await h.settleAll();
    expect(await h.run(runId)).toMatchObject({ status: "failed", revision });
    expect(h.prompts()).toEqual(["Fix the test"]);
  });

  it("[TC-PDAUTO-242] a signed-in person who names it goes on", async () => {
    const { h, runId, stepId, revision } = await failedAtCommand(personTypes);
    expect(await refusal(h.service.retryStep(ORG, runId, stepId, PERSON, revision))).toMatchObject({ code: "LEASE_INTERVENED" });
    await h.service.retryStep(ORG, runId, stepId, PERSON, revision, named(await typedInto(h, runId)));
    await h.settleAll();
    expect(await h.run(runId)).toMatchObject({ status: "succeeded" });
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
  });

  it("[TC-PDAUTO-242] typing a person already let the run go on after is not asked about again", async () => {
    const { h, runId, stepId, revision } = await failedAtCommand(async (held, id) => {
      await personTypes(held);
      const [stopped] = (await held.service.getRun(ORG, id, PERSON)).stopped;
      await held.service.acknowledgeLease(ORG, id, stopped!.leaseId, PERSON, new Date(stopped!.intervenedAt));
    });
    expect(await typedInto(h, runId)).toEqual([]);
    await h.service.retryStep(ORG, runId, stepId, VIA_MCP, revision);
    await h.settleAll();
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
  });

  it("[TC-PDAUTO-242] typing a wait took its intervened branch for is not either, and typing after it is", async () => {
    const branched = await failedAtCommand(personTypes, [["turn", "cmd", "idle"], ["turn", "cmd", "intervened"]]);
    expect((await branched.h.steps(branched.runId)).get("turn")).toMatchObject({ branch: "intervened" });
    expect(await typedInto(branched.h, branched.runId)).toEqual([]);
    // Also when the continue runs that wait again, so does not carry it.
    expect((await branched.h.service.continueRun(ORG, branched.runId, VIA_MCP, { nodeId: "turn" })).trigger).toBe("continue");
    const held = await branched.h.service.cancelRun(ORG, (await runIds(branched.h)).find((id) => id !== branched.runId)!, PERSON);
    expect(held.status).toBe("cancelled");
    await personTypes(branched.h);
    expect(await refusal(branched.h.service.retryStep(ORG, branched.runId, branched.stepId, VIA_MCP, branched.revision))).toMatchObject({ code: "LEASE_INTERVENED" });
  });

  it("[TC-PDAUTO-242] a prompt pdmux sent itself is not counted, and typing in the second of that prompt is", async () => {
    const own = await failedAtCommand(async (h) => h.beat({ humanInputAt: h.seconds(), humanInputBy: { source: "prompt" } as never }));
    expect(await typedInto(own.h, own.runId)).toEqual([]);
    await own.h.service.retryStep(ORG, own.runId, own.stepId, VIA_MCP, own.revision);
    await own.h.settleAll();
    expect(own.h.prompts()).toEqual(["Fix the test", "Now commit it"]);
    const keys = await failedAtCommand(async (h) => h.beat({ humanInputAt: h.seconds(), humanInputBy: KEYS }));
    expect(await typedInto(keys.h, keys.runId)).toHaveLength(1);
  });
});
