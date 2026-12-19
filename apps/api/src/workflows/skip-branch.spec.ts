import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { WORKFLOW_APPROVE_SCOPE } from "../mcp/approval-right";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import { mcpOf, workflowRoutes, withKey, type Fixture } from "./workflow-http.fixture";

/** Passing over a step that has branches: which way the run goes on is said by the person, and never an approval's answer. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

type Edges = Array<[string, string, string?]>;
const exec = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });
/** A command that says which way to go by its exit code; here it stops the run with a code it has no way for. */
const choose = (extra: Json = {}): Json => exec("choose", { config: { hostId: HOST, command: "choose", outcomes: [{ name: "ship", when: { exit: 3 } }, { name: "ask", when: { exit: 4 } }, { name: "unused", when: { exit: 5 } }] }, ...extra });
const gate = (extra: Json = {}): Json => ({ id: "gate", type: "approval", timeoutMs: 60_000, config: { title: "Ship it?", options: [{ id: "ok", label: "Ship" }, { id: "no", label: "Stop" }] }, ...extra });
const ran = (e: EngineRun): unknown[] => e.out.filter((one) => one.kind === "exec").map((one) => one.what.command);

interface Skip {
  e: EngineRun;
  runId: string;
  revision: number;
  audited: Fixture["audited"];
  /** Skips the step `nodeId` over REST, as the person signed in or as a key with these scopes. */
  skip(nodeId: string, branch?: string, scopes?: string[]): Promise<{ status: number; code: string | null; details: Json | undefined }>;
}

async function stopped(definition: Json, bad = "choose"): Promise<Skip> {
  const e = await engineRun();
  e.answers.set(bad, { exitCode: 2 });
  const { id: runId } = await e.start(definition);
  // An approval nobody answers stops the run at its time limit.
  e.clock.now += 120_000;
  await e.sweep();
  await e.settle();
  const run = await e.run(runId);
  expect(run.status).toBe("failed");
  const audited: Fixture["audited"] = [];
  return {
    e, runId, revision: run.revision, audited,
    async skip(nodeId, branch, scopes) {
      const state = { enabled: true, session: { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } } as Json, admins: new Set(["owner"]) };
      if (scopes) withKey({ state } as unknown as Fixture, "key-1", "laptop", scopes, "write");
      const handle = workflowRoutes({ service: e.service, engine: e.engine, state, audited, auditedBy: [] });
      const row = (await e.steps(runId)).get(nodeId)!;
      const body = JSON.stringify({ revision: (await e.run(runId)).revision, ...(branch === undefined ? {} : { branch }) });
      const answer = await handle(new Request(`http://localhost/workflows/runs/${runId}/steps/${row.id}/skip`, { method: "POST", headers: { "content-type": "application/json" }, body }));
      const { error } = (await answer.json()) as { error?: { code: string; details?: Json } };
      await e.settle();
      return { status: answer.status, code: error?.code ?? null, details: error?.details };
    },
  };
}

const OK = { status: 200, code: null, details: undefined };
const fork = (extra: Edges = []): Json => flow([choose(), exec("deploy"), exec("other")], [["start", "choose"], ["choose", "deploy", "ship"], ["choose", "other", "ask"], ...extra]);

describe("a step that is passed over by a branch", () => {
  it("[TC-PDAUTO-497] goes on along that branch and no other, and the run's record says which", async () => {
    const one = await stopped(fork());
    expect(await one.skip("choose", "ship")).toEqual(OK);
    expect(ran(one.e)).toEqual(["choose", "deploy"]);
    const run = await one.e.run(one.runId);
    expect(run.status).toBe("succeeded");
    expect(run.changes).toMatchObject([{ action: "skip", nodeId: "choose", branch: "ship", byId: "owner" }]);
    expect((await one.e.steps(one.runId)).get("choose")).toMatchObject({ status: "skipped", branch: "ship", code: "SKIPPED_BY_PERSON" });
    expect(one.audited).toMatchObject([{ action: "workflow.run.skip", target: { metadata: { nodeId: "choose", branch: "ship" } } }]);
  });

  it("[TC-PDAUTO-497] starts the next pass where the branch asks for one, and ends the group by it where the group has its edge", async () => {
    const loop = (leaves: Edges): Json => flow([{ id: "loop", type: "repeat", config: { max: 2 } }, choose({ group: "loop" }), exec("after"), ...(leaves.some((edge) => edge[1] === "handled") ? [exec("handled")] : [])],
      [["start", "loop"], ["loop", "after", "exhausted"], ...leaves]);
    const again = await stopped(loop([["choose", "loop", "ship"]]));
    expect(await again.skip("choose", "ship")).toEqual(OK);
    expect(ran(again.e)).toEqual(["choose", "choose"]);
    const out = await stopped(loop([["loop", "handled", "ask"]]));
    expect(await out.skip("choose", "ask")).toEqual(OK);
    expect(ran(out.e)).toEqual(["choose", "handled"]);
    // The group itself, by one of its own ends.
    const whole = await stopped(loop([]));
    expect(await whole.skip("loop", "exhausted")).toEqual(OK);
    expect(ran(whole.e)).toEqual(["choose", "after"]);
  });

  it("[TC-PDAUTO-497] a step with a success edge is passed over as before, without a branch", async () => {
    const one = await stopped(fork([["choose", "deploy"]]));
    expect(await one.skip("choose")).toEqual(OK);
    expect(ran(one.e)).toEqual(["choose", "deploy"]);
    expect((await one.e.run(one.runId)).changes?.[0]).not.toHaveProperty("branch");
  });
});

describe("a step that is passed over into nothing", () => {
  it("[TC-PDAUTO-498] is refused with the branches that can be chosen, and the run stays as it ended", async () => {
    const one = await stopped(fork());
    expect(await one.skip("choose")).toEqual({ status: 409, code: "SKIP_BRANCH_REQUIRED", details: { nodeId: "choose", branches: ["ship", "ask"] } });
    for (const branch of ["unused", "success", "nope"]) {
      expect(await one.skip("choose", branch)).toEqual({ status: 409, code: "SKIP_BRANCH_INVALID", details: { nodeId: "choose", branches: ["ship", "ask"] } });
    }
    expect((await one.skip("choose", "a b")).code).toBe("VALIDATION_ERROR");
    expect(await one.e.run(one.runId)).toMatchObject({ status: "failed", revision: one.revision });
    const mcp = mcpOf({ service: one.e.service } as unknown as Fixture, "admin", { keyId: "tok-1", keyName: "laptop", canApprove: false });
    const { id } = (await one.e.steps(one.runId)).get("choose")!;
    await expect(mcp.workflowStepSkip(one.runId, id, one.revision)).rejects.toMatchObject({ code: "SKIP_BRANCH_REQUIRED", details: { branches: ["ship", "ask"] } });
    await mcp.workflowStepSkip(one.runId, id, one.revision, "ask");
    await one.e.settle();
    expect(ran(one.e)).toEqual(["choose", "other"]);
  });

  it("[TC-PDAUTO-498] an approval's answer is given by nobody who skips it, nor by skipping the group that holds it", async () => {
    const asked = await stopped(flow([gate(), exec("deploy")], [["start", "gate"], ["gate", "deploy", "ok"]]));
    for (const branch of [undefined, "ok", "no"]) {
      expect(await asked.skip("gate", branch)).toEqual({ status: 409, code: "SKIP_DECIDES_APPROVAL", details: { nodeId: "gate", approval: "gate" } });
    }
    const group = await stopped(flow([{ id: "loop", type: "repeat", config: { max: 2 } }, gate({ group: "loop" }), exec("deploy"), exec("stop")], [["start", "loop"], ["loop", "deploy", "done"], ["loop", "stop", "no"]]));
    for (const branch of [undefined, "done", "no"]) {
      expect(await group.skip("loop", branch)).toEqual({ status: 409, code: "SKIP_DECIDES_APPROVAL", details: { nodeId: "loop", approval: "gate" } });
    }
    expect([...ran(asked.e), ...ran(group.e)]).toEqual([]);
  });

  it("[TC-PDAUTO-498] a key names no branch around an approval another branch leads to; a person and a key with the right do", async () => {
    const around = (): Json => flow([choose(), gate(), exec("deploy"), exec("report")], [["start", "choose"], ["choose", "deploy", "ship"], ["choose", "gate", "ask"], ["gate", "deploy", "ok"], ["choose", "report", "unused"]]);
    const one = await stopped(around());
    expect(await one.skip("choose", "ship", [])).toMatchObject({ status: 403, code: "APPROVAL_NEEDS_PERSON", details: { approval: "gate" } });
    expect(one.audited).toMatchObject([{ action: "workflow.run.skip", target: { metadata: { refused: "APPROVAL_NEEDS_PERSON" } } }]);
    const mcp = mcpOf({ service: one.e.service } as unknown as Fixture, "admin", { keyId: "tok-1", keyName: "laptop", canApprove: false });
    await expect(mcp.workflowStepSkip(one.runId, (await one.e.steps(one.runId)).get("choose")!.id, one.revision, "ship")).rejects.toMatchObject({ code: "APPROVAL_NEEDS_PERSON" });
    expect(ran(one.e)).toEqual(["choose"]);
    // Towards the approval, and where nothing is guarded, it may.
    expect(await one.skip("choose", "ask", [])).toEqual(OK);
    expect((await one.e.steps(one.runId)).get("gate")?.status).toBe("waiting");
    const free = await stopped(around());
    expect(await free.skip("choose", "unused", [])).toEqual(OK);
    expect(ran(free.e)).toEqual(["choose", "report"]);
    // A branch that leads to the approval itself asks it, whatever else runs beside it.
    const asks = await stopped(flow([choose(), gate(), exec("deploy"), exec("test"), exec("report")],
      [["start", "choose"], ["choose", "gate", "ship"], ["choose", "test", "ship"], ["gate", "deploy", "ok"], ["deploy", "report"], ["test", "report"], ["choose", "report", "unused"]]));
    expect(await asks.skip("choose", "ship", [])).toEqual(OK);
    expect((await asks.e.steps(asks.runId)).get("gate")?.status).toBe("waiting");
    for (const scopes of [undefined, [WORKFLOW_APPROVE_SCOPE]]) {
      const allowed = await stopped(around());
      expect(await allowed.skip("choose", "ship", scopes)).toEqual(OK);
      expect(ran(allowed.e)).toEqual(["choose", "deploy"]);
    }
  });

  it("[TC-PDAUTO-560] a key ends no pass by a branch before an approval in it, or one its next pass asks, was asked", async () => {
    const loop = { id: "loop", type: "repeat", config: { max: 2 } };
    const inside = { group: "loop" };
    // The approval is on the way beside the step that stopped.
    const beside = flow([loop, exec("first", inside), choose(inside), { id: "build", type: "delay", config: { ms: 30_000 }, ...inside }, gate(inside), exec("pack", inside), exec("deploy")],
      [["start", "loop"], ["first", "choose"], ["first", "build"], ["build", "gate"], ["gate", "pack", "ok"], ["choose", "loop", "ask"], ["loop", "deploy", "ship"], ["loop", "deploy", "done"]]);
    // Only a second pass asks, and the other branch asks for one.
    const later = flow([loop, { id: "once", type: "condition", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "1" }, ...inside }, gate(inside), exec("fix", inside), choose(inside), exec("deploy")],
      [["start", "loop"], ["once", "fix", "true"], ["once", "gate", "false"], ["gate", "fix", "ok"], ["fix", "choose"], ["choose", "loop", "ask"], ["loop", "deploy", "ship"]]);
    for (const [raw, refused] of [[beside, ["ship", "ask"]], [later, ["ship"]]] as Array<[Json, string[]]>) {
      const one = await stopped(raw);
      for (const branch of refused) expect(await one.skip("choose", branch, [])).toMatchObject({ status: 403, code: "APPROVAL_NEEDS_PERSON", details: { approval: "gate" } });
      const mcp = mcpOf({ service: one.e.service } as unknown as Fixture, "admin", { keyId: "tok-1", keyName: "laptop", canApprove: false });
      const { id } = (await one.e.steps(one.runId)).get("choose")!;
      await expect(mcp.workflowStepSkip(one.runId, id, one.revision, "ship")).rejects.toMatchObject({ code: "APPROVAL_NEEDS_PERSON" });
      // What it looked at is the run the skip would change, or it says so.
      await expect(mcp.workflowStepSkip(one.runId, id, one.revision - 1, "ship")).rejects.toMatchObject({ code: "RUN_REVISION_CHANGED", details: { revision: one.revision } });
      expect(ran(one.e)).not.toContain("deploy");
      expect(await one.e.run(one.runId)).toMatchObject({ status: "failed", revision: one.revision });
      expect(await one.skip("choose", "ship")).toEqual(OK);
      expect(ran(one.e)).toContain("deploy");
    }
    const asks = await stopped(later);
    expect(await asks.skip("choose", "ask", [])).toEqual(OK);
    expect((await asks.e.steps(asks.runId)).get("gate")?.status).toBe("waiting");
  });

  it("[TC-PDAUTO-498] the same in a repeat group, where the pass ends into what the approval guards", async () => {
    const one = await stopped(flow([{ id: "loop", type: "repeat", config: { max: 2 } }, choose({ group: "loop" }), gate({ group: "loop" }), exec("small", { group: "loop" }), exec("release")],
      [["start", "loop"], ["choose", "gate", "ask"], ["choose", "small", "ship"], ["gate", "loop", "no"], ["loop", "release", "done"]]));
    expect(await one.skip("choose", "ship", [])).toMatchObject({ status: 403, code: "APPROVAL_NEEDS_PERSON", details: { approval: "gate" } });
    expect(await one.skip("choose", "ship")).toEqual(OK);
    expect(ran(one.e)).toEqual(["choose", "small", "release"]);
  });
});
