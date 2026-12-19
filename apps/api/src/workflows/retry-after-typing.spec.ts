import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { apiKeySessionRecord } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import { cleanEngineRuns, flow, HOST, ORG, type Json } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import { acknowledgedUpTo, type TypedSinceEnd } from "./run-leases";
import { runForReadKey } from "./run-redaction";
import { workflowRoutes } from "./workflow-http.fixture";
import type { WorkflowActor } from "./workflows.service";

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const PERSON: WorkflowActor = { id: "owner", name: "Owner", canManage: false, person: true };
const VIA_MCP = { ...PERSON, canManage: true, viaKey: { kind: "mcp", id: "tok-1", name: "laptop", mayApprove: true } } as unknown as WorkflowActor;

async function refusal(work: Promise<unknown>): Promise<AppException> {
  try {
    await work;
  } catch (error: unknown) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error("Nothing was refused");
}

/** A prompt the host takes and a second one it refuses, which ends the run: it has no clean-up, so a step can be tried again. */
const FAILS = flow(
  [
    { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
    { id: "first", type: "agent.prompt", config: { text: "Fix the test" } },
    { id: "second", type: "agent.prompt", config: { text: "Now commit it" } },
  ],
  [["start", "pick"], ["pick", "first"], ["first", "second"]],
  { name: "Fix" },
);

interface Failed {
  h: HeldSession;
  runId: string;
  stepId: string;
  revision: number;
}

async function failedRun(): Promise<Failed> {
  const h = await heldSession();
  h.refuses.push("Now commit it");
  const { id: runId, status, revision } = await h.start(FAILS);
  expect(status).toBe("failed");
  expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
  h.refuses.length = 0;
  const { steps } = await h.service.getRun(ORG, runId, PERSON);
  return { h, runId, revision, stepId: steps.find((step) => step.nodeId === "second")!.id };
}

/** A person types into the session of the ended run, a minute later. */
async function personTypes({ h }: Failed, by: Json = { source: "keys" }): Promise<void> {
  h.clock.now += 60_000;
  await h.beat({ state: "idle", since: h.seconds(), humanInputAt: h.seconds(), humanInputBy: by as never });
}

const sinceEnd = async ({ h, runId }: Failed): Promise<TypedSinceEnd[]> => (await h.service.getRun(ORG, runId, PERSON)).typedSinceEnd;
const named = (typed: TypedSinceEnd[]): Array<{ nodeId: string; seen: string }> => typed.map((one) => ({ nodeId: one.nodeId, seen: one.typedAt }));

/** Nothing was taken or sent: the run is as it ended, the session is free, the host got no prompt. */
async function untouched({ h, runId, revision }: Failed): Promise<void> {
  await h.settleAll();
  expect(await h.run(runId)).toMatchObject({ status: "failed", revision });
  expect(await h.dispatches.leasesOfRun(ORG, runId)).toEqual([]);
  expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
}

describe("a failed run whose session a person typed into after it ended", () => {
  it("[TC-PDAUTO-187] is not tried again by an API key or over MCP, whatever they name, and nothing is sent", async () => {
    const run = await failedRun();
    const { h, runId, stepId, revision } = run;
    await personTypes(run);
    const typed = await sinceEnd(run);
    const state = { enabled: true, session: {} as Json, admins: new Set<string>() };
    const handle = workflowRoutes({ service: h.service, engine: h.engine, state, audited: [], auditedBy: [] });
    for (const tier of ["write", "admin"] as const) {
      const identity = { keyId: `key-${tier}`, name: "deploy script", userId: "owner", tier, scopes: ["workflow:approve"], organizationId: ORG };
      state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: apiKeySessionRecord(identity as never, new Date(Date.now() + 60_000)), apiKey: identity };
      for (const verb of ["retry", "skip"]) {
        for (const body of [{ revision }, { revision, typed: named(typed) }]) {
          const answer = await handle(new Request(`http://localhost/workflows/runs/${runId}/steps/${stepId}/${verb}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
          expect([tier, verb, answer.status, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([tier, verb, 409, "LEASE_INTERVENED"]);
        }
      }
    }
    for (const seen of [[], named(typed)]) {
      expect(await refusal(h.service.retryStep(ORG, runId, stepId, VIA_MCP, revision, seen))).toMatchObject({ code: "LEASE_INTERVENED", statusCode: 409 });
      expect(await refusal(h.service.skipStep(ORG, runId, stepId, VIA_MCP, revision, seen))).toMatchObject({ code: "LEASE_INTERVENED" });
    }
    await untouched(run);
  });

  it("[TC-PDAUTO-187] says which session and when to whoever may read it, never what was typed", async () => {
    const run = await failedRun();
    await personTypes(run, { source: "prompt", tag: "relay-next", origin: "typed" });
    const typed = await sinceEnd(run);
    expect(typed).toEqual([{
      nodeId: "pick", hostId: HOST, hostLabel: "build-1", backend: "tmux", sessionKey: SESSION.sessionKey, sessionName: "w1",
      typedAt: new Date(run.h.seconds() * 1000).toISOString(), typedBy: { source: "prompt", tag: "relay-next", origin: "typed" },
    }]);
    const refused = await refusal(run.h.service.retryStep(ORG, run.runId, run.stepId, PERSON, run.revision));
    expect(refused).toMatchObject({ code: "LEASE_INTERVENED", details: { revision: run.revision, nodeId: "pick", typed } });
    expect(refused.message).toContain("w1");
    expect(runForReadKey(await run.h.service.getRun(ORG, run.runId, PERSON)).typedSinceEnd).toEqual([]);
  });

  it("[TC-PDAUTO-187] is not taken for untouched when its host cannot be read", async () => {
    const run = await failedRun();
    run.h.broken.view = true;
    await expect(run.h.service.retryStep(ORG, run.runId, run.stepId, VIA_MCP, run.revision)).rejects.toThrow("The host could not be read");
    expect(await run.h.run(run.runId)).toMatchObject({ status: "failed", revision: run.revision });
    expect(run.h.prompts()).toHaveLength(2);
  });

  it("[TC-PDAUTO-188] is tried again as before when nobody typed, by a key too", async () => {
    const run = await failedRun();
    const { h, runId, stepId, revision } = run;
    expect(await sinceEnd(run)).toEqual([]);
    await h.service.retryStep(ORG, runId, stepId, VIA_MCP, revision);
    await h.settleAll();
    expect(await h.run(runId)).toMatchObject({ status: "succeeded" });
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it", "Now commit it"]);
    expect((await h.run(runId)).changes).toEqual([expect.not.objectContaining({ typed: expect.anything() })]);
  });

  it("[TC-PDAUTO-188] is tried again as before when the typing is older than its hold on the session, or is a prompt pdmux sent itself", async () => {
    const run = await failedRun();
    const { h, runId, stepId, revision } = run;
    const ended = Math.floor((await h.run(runId)).finishedAt!.getTime() / 1000);
    h.clock.now += 60_000;
    await h.beat({ state: "idle", humanInputAt: ended - 1, humanInputBy: { source: "keys" } as never });
    expect(await sinceEnd(run)).toEqual([]);
    // The run took the session and ended in one second here, and that second counts as its own: typed in it by a person, it is asked about …
    await h.beat({ humanInputAt: ended, humanInputBy: { source: "keys" } as never });
    expect(await sinceEnd(run)).toHaveLength(1);
    // … and the prompt pdmux sent in it is not: an older agent reports that one as a person's.
    await h.beat({ humanInputAt: ended, humanInputBy: { source: "prompt" } as never });
    expect(await sinceEnd(run)).toEqual([]);
    await h.service.retryStep(ORG, runId, stepId, VIA_MCP, revision);
    await h.settleAll();
    expect(await h.run(runId)).toMatchObject({ status: "succeeded" });
  });

  it("[TC-PDAUTO-189] is tried again by a person who read the typing, and refused once the person typed again", async () => {
    const run = await failedRun();
    const { h, runId, stepId, revision } = run;
    await personTypes(run);
    const read = await sinceEnd(run);
    await personTypes(run);
    const now = await sinceEnd(run);
    expect(now).not.toEqual(read);
    const tomorrow = [{ nodeId: "pick", seen: new Date(h.clock.now + 86_400_000).toISOString() }];
    for (const seen of [[], named(read), tomorrow, [{ nodeId: "first", seen: now[0]!.typedAt }]]) {
      expect(await refusal(h.service.retryStep(ORG, runId, stepId, PERSON, revision, seen))).toMatchObject({ code: "LEASE_INTERVENED", details: { typed: now } });
    }
    await untouched(run);
    await h.service.retryStep(ORG, runId, stepId, PERSON, revision, named(now));
    await h.settleAll();
    const after = await h.run(runId);
    expect(after).toMatchObject({ status: "succeeded" });
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it", "Now commit it"]);
    // The run keeps what its owner had read, and a wait in it does not stop for that typing again.
    expect(after.changes).toEqual([expect.objectContaining({ action: "retry", byId: "owner", nodeId: "second", typed: named(now) })]);
    expect(acknowledgedUpTo(after.changes, { nodeId: "pick", pass: 0 })).toBe(Date.parse(now[0]!.typedAt));
    expect(acknowledgedUpTo(after.changes, { nodeId: "second", pass: 0 })).toBeNull();
  });

  it("[TC-PDAUTO-189] is skipped past by a person who read the typing", async () => {
    const run = await failedRun();
    await personTypes(run);
    expect(await refusal(run.h.service.skipStep(ORG, run.runId, run.stepId, PERSON, run.revision))).toMatchObject({ code: "LEASE_INTERVENED" });
    await run.h.service.skipStep(ORG, run.runId, run.stepId, PERSON, run.revision, named(await sinceEnd(run)));
    await run.h.settleAll();
    expect(await run.h.run(run.runId)).toMatchObject({ status: "succeeded" });
  });
});
