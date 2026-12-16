import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, ORG } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, twoPrompts, type HeldSession } from "./held-session.fixture";
import type { TypedSinceEnd } from "./run-leases";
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

interface Ended {
  h: HeldSession;
  runId: string;
  stepId: string;
  revision: number;
}

/** A run a person typed into while its first turn was under way, which ended when its second prompt was refused for it. */
async function endedByTyping(): Promise<Ended> {
  const h = await heldSession();
  const { id: runId } = await h.start(twoPrompts());
  h.clock.now += 5_000;
  await h.beat({ state: "busy", since: h.seconds(), humanInputAt: h.seconds(), humanInputBy: { source: "keys" } as never });
  await h.turnEnds();
  const run = await h.run(runId);
  expect(run).toMatchObject({ status: "failed", code: "LEASE_INTERVENED" });
  expect(h.prompts()).toEqual(["Fix the test"]);
  const { steps } = await h.service.getRun(ORG, runId, PERSON);
  return { h, runId, revision: run.revision, stepId: steps.find((step) => step.nodeId === "second")!.id };
}

const sinceEnd = async ({ h, runId }: Ended): Promise<TypedSinceEnd[]> => (await h.service.getRun(ORG, runId, PERSON)).typedSinceEnd;
const named = (typed: TypedSinceEnd[]): Array<{ nodeId: string; seen: string }> => typed.map((one) => ({ nodeId: one.nodeId, seen: one.typedAt }));

/** Nothing was taken or sent: the run is as it ended, the session is free, the host got no new prompt. */
async function untouched({ h, runId, revision }: Ended): Promise<void> {
  await h.settleAll();
  expect(await h.run(runId)).toMatchObject({ status: "failed", revision });
  expect(await h.dispatches.leasesOfRun(ORG, runId)).toEqual([]);
  expect(h.prompts()).toEqual(["Fix the test"]);
}

describe("[TC-PDAUTO-232] a run that ended because a person typed is not tried again without that person reading it", () => {
  it("[TC-PDAUTO-232] is refused to a key and to MCP, retry and skip, though nobody typed after its end", async () => {
    const run = await endedByTyping();
    const typed = await sinceEnd(run);
    expect(typed).toHaveLength(1);
    for (const actor of [VIA_MCP, PERSON]) {
      expect(await refusal(run.h.service.retryStep(ORG, run.runId, run.stepId, actor, run.revision))).toMatchObject({ code: "LEASE_INTERVENED", details: { typed } });
      expect(await refusal(run.h.service.skipStep(ORG, run.runId, run.stepId, actor, run.revision))).toMatchObject({ code: "LEASE_INTERVENED" });
    }
    // A key names nothing, so what it names is not read either.
    expect(await refusal(run.h.service.retryStep(ORG, run.runId, run.stepId, VIA_MCP, run.revision, named(typed)))).toMatchObject({ code: "LEASE_INTERVENED" });
    await untouched(run);
  });

  it("[TC-PDAUTO-232] is tried again by a signed-in person who names what they read", async () => {
    const run = await endedByTyping();
    await run.h.service.retryStep(ORG, run.runId, run.stepId, PERSON, run.revision, named(await sinceEnd(run)));
    await run.h.settleAll();
    expect(run.h.prompts()).toEqual(["Fix the test", "Now commit it"]);
  });
});

describe("[TC-PDAUTO-234] skipping asks about typing since the end as trying again does, and takes no session before it is answered", () => {
  it("[TC-PDAUTO-234] refuses a skip that names nothing or another time, holding no lease and sending nothing, then skips once it is named", async () => {
    const run = await endedByTyping();
    const typed = await sinceEnd(run);
    const later = [{ nodeId: "pick", seen: new Date(run.h.clock.now + 86_400_000).toISOString() }];
    for (const seen of [[], later]) {
      expect(await refusal(run.h.service.skipStep(ORG, run.runId, run.stepId, PERSON, run.revision, seen))).toMatchObject({ code: "LEASE_INTERVENED", details: { typed } });
    }
    await untouched(run);
    await run.h.service.skipStep(ORG, run.runId, run.stepId, PERSON, run.revision, named(typed));
    await run.h.settleAll();
    expect(await run.h.run(run.runId)).toMatchObject({ status: "succeeded" });
  });
});
