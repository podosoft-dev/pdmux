import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { WORKFLOW_APPROVE_SCOPE } from "../mcp/approval-right";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { mcpOf, workflowRoutes, withKey, type Fixture } from "./workflow-http.fixture";

/** A repeat group whose approval nobody answered ended the run. Skipping the group lets the run go on as if somebody had. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const exec = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });
const gate = (extra: Json = {}): Json => ({ id: "gate", type: "approval", timeoutMs: 60_000, config: { title: "Ship it?", options: [{ id: "ship", label: "Ship" }, { id: "stop", label: "Stop" }] }, ...extra });
type Edges = Array<[string, string, string?]>;

/** start → work[ gate(ship: deploy, stop: another pass) ] → release. A skipped group goes on by `success`; `done` is the end a finished pass takes. */
const withApproval = (extra: Edges = [], end: "success" | "done" = "success"): Json => flow(
  [{ id: "work", type: "repeat", config: { max: 2 } }, gate({ group: "work" }), exec("deploy", { group: "work" }), exec("release")],
  [["start", "work"], ["gate", "deploy", "ship"], ["gate", "work", "stop"], ["work", "release", end], ...extra],
);
/** The approval is on one branch of the group only, and this run took it. */
const onOneBranch = (): Json => flow(
  [{ id: "work", type: "repeat", config: { max: 2 } }, { id: "check", type: "condition", group: "work", config: { left: "{{ run.id }}", op: "exists" } }, gate({ group: "work" }), exec("quick", { group: "work" }), exec("release")],
  [["start", "work"], ["check", "gate", "true"], ["check", "quick", "false"], ["gate", "work", "stop"], ["work", "release"]],
);
/** The same group with no approval in it: its command fails. */
const withoutApproval = (): Json => flow([{ id: "work", type: "repeat", config: { max: 2 } }, exec("build", { group: "work" }), exec("release")], [["start", "work"], ["work", "release"]]);

interface Doors {
  audited: Fixture["audited"];
  as(scopes: string[] | null): void;
  call(method: string, path: string, body: unknown): Promise<{ status: number; code: string | null }>;
}

function doorsOf(e: EngineRun): Doors {
  const audited: Fixture["audited"] = [];
  const state = { enabled: true, session: {} as Json, admins: new Set(["owner"]) };
  const handle = workflowRoutes({ service: e.service, engine: e.engine, state, audited, auditedBy: [] });
  return {
    audited,
    // A personal key with these scopes, or the person signed in.
    as(scopes) {
      if (scopes) withKey({ state } as unknown as Fixture, "key-1", "laptop", scopes, "write");
      else state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } };
    },
    async call(method, path, body) {
      const answer = await handle(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      return { status: answer.status, code: ((await answer.json()) as { error?: { code: string } }).error?.code ?? null };
    },
  };
}

interface Stopped {
  e: EngineRun;
  runId: string;
  revision: number;
  stepId: string;
}

async function stopped(definition: Json): Promise<Stopped> {
  const e = await engineRun();
  e.answers.set("build", { exitCode: 2 });
  const { id: runId } = await e.start(definition);
  for (let i = 0; i < 4; i++) {
    e.clock.now += 120_000;
    await e.sweep();
    await e.settle();
  }
  const run = await e.run(runId);
  expect(run.status).toBe("failed");
  return { e, runId, revision: run.revision, stepId: (await e.steps(runId)).get("work")!.id };
}

const released = (e: EngineRun): boolean => e.out.some((sent) => sent.what.command === "release");
const overMcp = (e: EngineRun, canApprove: boolean) => mcpOf({ service: e.service } as unknown as Fixture, "admin", { keyId: "tok-1", keyName: "laptop", canApprove });
const codeOf = (work: Promise<unknown>): Promise<string> => work.then(() => "accepted", (error: { code?: string }) => String(error.code));

describe("[TC-PDAUTO-245] a key without the approval right does not skip a group that holds an approval", () => {
  it("[TC-PDAUTO-245] is refused over REST and MCP alike, the run stays as it ended, and the refusal is audited", async () => {
    for (const definition of [withApproval(), onOneBranch()]) {
      const { e, runId, revision, stepId } = await stopped(definition);
      const doors = doorsOf(e);
      doors.as([]);
      expect(await doors.call("POST", `/workflows/runs/${runId}/steps/${stepId}/skip`, { revision })).toEqual({ status: 403, code: "APPROVAL_NEEDS_PERSON" });
      expect(doors.audited).toMatchObject([{ action: "workflow.run.skip", target: { metadata: { stepId, refused: "APPROVAL_NEEDS_PERSON" } } }]);
      expect(await codeOf(overMcp(e, false).workflowStepSkip(runId, stepId, revision))).toBe("APPROVAL_NEEDS_PERSON");
      await e.settle();
      expect(await e.run(runId)).toMatchObject({ status: "failed", revision });
      expect(released(e)).toBe(false);
    }
  });
});

describe("[TC-PDAUTO-246] skipping a group is otherwise as it was", () => {
  it("[TC-PDAUTO-246] a group with no approval, by a key without the right, over REST and MCP", async () => {
    const rest = await stopped(withoutApproval());
    const doors = doorsOf(rest.e);
    doors.as([]);
    expect(await doors.call("POST", `/workflows/runs/${rest.runId}/steps/${rest.stepId}/skip`, { revision: rest.revision })).toEqual({ status: 200, code: null });
    await rest.e.settle();
    expect(released(rest.e)).toBe(true);
    const mcp = await stopped(withoutApproval());
    expect(await codeOf(overMcp(mcp.e, false).workflowStepSkip(mcp.runId, mcp.stepId, mcp.revision))).toBe("accepted");
  });

  it("[TC-PDAUTO-246] a group with one, by a key with the right and by a person signed in", async () => {
    for (const scopes of [[WORKFLOW_APPROVE_SCOPE], null]) {
      const { e, runId, revision, stepId } = await stopped(withApproval());
      const doors = doorsOf(e);
      doors.as(scopes);
      expect(await doors.call("POST", `/workflows/runs/${runId}/steps/${stepId}/skip`, { revision })).toEqual({ status: 200, code: null });
      await e.settle();
      expect(released(e)).toBe(true);
    }
    const { e, runId, revision, stepId } = await stopped(withApproval());
    expect(await codeOf(overMcp(e, true).workflowStepSkip(runId, stepId, revision))).toBe("accepted");
  });
});

describe("[TC-PDAUTO-247] a key saves no line around a group that holds an approval", () => {
  it("[TC-PDAUTO-247] is refused a new version over REST and MCP, and a person signed in is not", async () => {
    const e = await engineRun();
    const { id } = await e.service.create(ORG, OWNER, withApproval([], "done"));
    const doors = doorsOf(e);
    const around = withApproval([["start", "release"]], "done");
    for (const scopes of [[], [WORKFLOW_APPROVE_SCOPE]]) {
      doors.as(scopes);
      expect(await doors.call("PUT", `/workflows/${id}`, { definition: around })).toEqual({ status: 403, code: "APPROVAL_NEEDS_PERSON" });
      expect(await doors.call("PUT", `/workflows/${id}`, { definition: withApproval([], "done") })).toEqual({ status: 200, code: null });
    }
    expect(await codeOf(overMcp(e, true).workflowUpdate(id, { definition: around }))).toBe("APPROVAL_NEEDS_PERSON");
    doors.as(null);
    expect(await doors.call("PUT", `/workflows/${id}`, { definition: around })).toEqual({ status: 200, code: null });
  });

  it("[TC-PDAUTO-247] is refused an edit of an open run that lets a pass end without the approval", async () => {
    // start → first → work[ look → gate(ship: deploy) ] → release, waiting at an approval before the group.
    const e = await engineRun();
    const look = (choices: string[]): Json => ({ hostId: HOST, prompt: "Is it ready?", choices: choices.map((id) => ({ id, description: id })) });
    const run = await e.start(flow(
      [{ id: "first", type: "approval", config: { title: "Begin?", options: [{ id: "go", label: "Go" }] } }, { id: "work", type: "repeat", config: { max: 2 } }, { id: "look", type: "agent.judge", group: "work", config: look(["ready", "asks"]) }, gate({ group: "work" }), exec("deploy", { group: "work" }), exec("release")],
      [["start", "first"], ["first", "work", "go"], ["look", "gate", "ready"], ["look", "gate", "asks"], ["gate", "deploy", "ship"], ["gate", "work", "stop"], ["work", "release", "done"]],
    ));
    const open = await e.run(run.id);
    const doors = doorsOf(e);
    doors.as([]);
    const edit = (body: Json) => doors.call("POST", `/workflows/runs/${run.id}/edits`, { revision: open.revision, ...body });
    // A third choice leads nowhere in the group, so the pass ends there and the run goes on to `release`.
    expect(await edit({ action: "update", nodeId: "look", node: { config: look(["ready", "asks", "skip"]) } })).toEqual({ status: 403, code: "APPROVAL_NEEDS_PERSON" });
    expect((await e.run(run.id)).revision).toBe(open.revision);
    // A step after the group is put in as before.
    expect(await edit({ action: "insert", nodeId: "release", position: "before", node: { type: "notify", config: { title: "Releasing" } } })).toEqual({ status: 200, code: null });
  });
});
