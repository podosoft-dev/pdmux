import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { WORKFLOW_APPROVE_SCOPE } from "../mcp/approval-right";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import { mcpOf, workflowRoutes, withKey, type Fixture } from "./workflow-http.fixture";
import { Workflow, WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

/**
 * A run a webhook starts is the run of the key that made the webhook's address, for everything that asks which key started it. The
 * real engine and service, beside the same run started by the key itself.
 */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const MAKER = "key-1";
const OTHER = "key-2";
const owner: WorkflowActor = { id: "owner", name: "Owner", canManage: true, person: true };
const key = (id: string): WorkflowActor => ({ id: "owner", name: "Owner", canManage: true, viaKey: { id, name: "laptop" } });
const exec = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id } });
const gate: Json = { id: "gate", type: "approval", timeoutMs: 60_000, config: { title: "Ship it?", options: [{ id: "ok", label: "Ship" }, { id: "no", label: "Stop" }] } };
const steps = (trigger: Json | undefined, nodes: Json[], edges: Array<[string, string, string?]>, asks = false): Json =>
  flow(nodes, edges, { ...(trigger ? { trigger } : {}), requireStartApproval: asks });
const hook: Json = { type: "trigger.webhook" };
const GATED: [Json[], Array<[string, string, string?]>] = [[gate, exec("deploy")], [["start", "gate"], ["gate", "deploy", "ok"]]];

interface Made {
  e: EngineRun;
  workflowId: string;
}
async function made(definition: Json, e?: EngineRun): Promise<Made> {
  const run = e ?? (await engineRun());
  run.answers.set("choose", { exitCode: 2 }); // No matching outcome. A person has to decide what to do.
  const { id: workflowId } = await run.service.create(ORG, owner, definition);
  await run.db.getRepository(Workflow).update({ id: workflowId }, { enabled: true });
  return { e: run, workflowId };
}
const rotate = async ({ e, workflowId }: Made, by: WorkflowActor): Promise<string> => (await e.service.rotateWebhook(ORG, workflowId, by)).token;
const deliver = async ({ e }: Made, token: string, delivery?: string): Promise<{ id: string; duplicate: boolean }> => {
  const { run, duplicate } = await e.service.receiveWebhook(token, new Headers(delivery ? { "x-pdmux-delivery": delivery, "x-github-delivery": delivery } : {}), "{}", async () => true);
  await e.settle();
  return { id: run.id, duplicate };
};
const keyOf = async ({ e }: Made, id: string): Promise<string | null> => (await e.run(id)).startedViaKeyId;
const code = (act: Promise<unknown>): Promise<string | null> => act.then(() => null, (error: { code?: string }) => error.code ?? String(error));
const stepOf = async (e: EngineRun, id: string, nodeId: string): Promise<string> => (await e.steps(id)).get(nodeId)!.id;

/** The same workflow started by the key itself, and by a webhook whose address it made. */
const STARTS: Array<[string, (nodes: Json[], edges: Array<[string, string, string?]>) => Promise<{ e: EngineRun; id: string }>]> = [
  ["started it", async (nodes, edges) => {
    const one = await made(steps(undefined, nodes, edges));
    const { id } = await one.e.service.runManual(ORG, one.workflowId, key(MAKER), {});
    await one.e.settle();
    return { e: one.e, id };
  }],
  ["made the address of the webhook that started it", async (nodes, edges) => {
    const one = await made(steps(hook, nodes, edges));
    return { e: one.e, id: (await deliver(one, await rotate(one, key(MAKER)))).id };
  }],
];

describe.each(STARTS)("[TC-PDAUTO-641] a key that %s", (_what, start) => {
  it("answers none of the run's approvals; another key and a person do", async () => {
    for (const [by, refused] of [[key(MAKER), "APPROVAL_STARTED_BY_THIS_KEY"], [key(OTHER), null], [owner, null]] as const) {
      const { e, id } = await start(...GATED);
      expect(await code(e.service.decide(ORG, await stepOf(e, id, "gate"), by, "ok"))).toBe(refused);
    }
  });

  it.each(["REST", "MCP"] as const)("is refused the answer over %s, with the approval right", async (door) => {
    const { e, id } = await start(...GATED);
    const step = await stepOf(e, id, "gate");
    if (door === "MCP") {
      const gateway = (keyId: string): ReturnType<typeof mcpOf> => mcpOf({ service: e.service } as unknown as Fixture, "admin", { keyId, keyName: "laptop", canApprove: true }, () => undefined);
      expect(await code(gateway(MAKER).workflowApprovalDecide(step, "ok"))).toBe("APPROVAL_STARTED_BY_THIS_KEY");
      expect(await code(gateway(OTHER).workflowApprovalDecide(step, "ok"))).toBeNull();
      return;
    }
    const answer = async (keyId: string): Promise<string | null> => {
      const state = { enabled: true, session: {} as Json, admins: new Set(["owner"]) };
      withKey({ state } as unknown as Fixture, keyId, "laptop", [WORKFLOW_APPROVE_SCOPE], "write");
      const handle = workflowRoutes({ service: e.service, engine: e.engine, state, audited: [], auditedBy: [] });
      const answered = await handle(new Request(`http://localhost/workflows/approvals/${step}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ option: "ok" }) }));
      return ((await answered.json()) as { error?: { code: string } }).error?.code ?? null;
    };
    expect(await answer(MAKER)).toBe("APPROVAL_STARTED_BY_THIS_KEY");
    expect(await answer(OTHER)).toBeNull();
  });

  it("is shown no answer of its own on the run", async () => {
    const { e, id } = await start(...GATED);
    for (const [by, yours] of [[key(MAKER), false], [key(OTHER), true], [owner, true]] as const) {
      const { steps: shown } = await e.service.getRun(ORG, id, by);
      expect(shown.find((step) => step.nodeId === "gate")?.answer?.yours).toBe(yours);
    }
  });

  it("skips nothing that goes around an approval, and edits none away", async () => {
    const around: typeof GATED = [[{ ...exec("choose"), config: { hostId: HOST, command: "choose", outcomes: [{ name: "ship", when: { exit: 3 } }, { name: "ask", when: { exit: 4 } }] } }, gate, exec("deploy")],
      [["start", "choose"], ["choose", "deploy", "ship"], ["choose", "gate", "ask"], ["gate", "deploy", "ok"]]];
    const ahead: typeof GATED = [[{ id: "wait", type: "delay", config: { ms: 30_000 } }, gate, exec("deploy")], [["start", "wait"], ["wait", "gate"], ["gate", "deploy", "ok"]]];
    for (const [by, skipped, edited] of [[key(MAKER), "SKIP_NEEDS_APPROVER", "EDIT_NEEDS_APPROVER"], [key(OTHER), null, null]] as const) {
      const one = await start(...around);
      const { revision } = await one.e.run(one.id);
      expect((await one.e.run(one.id)).status).toBe("failed");
      expect(await code(one.e.service.skipStep(ORG, one.id, await stepOf(one.e, one.id, "choose"), by, revision, [], "ship"))).toBe(skipped);
      const two = await start(...ahead);
      const node = { type: "host.exec", config: { hostId: HOST, command: "extra" } };
      const change = { revision: (await two.e.run(two.id)).revision, action: "insert" as const, nodeId: "deploy", position: "before" as const, node };
      expect(await code(two.e.service.editRun(ORG, two.id, by, change))).toBe(edited);
    }
  });
});

describe("[TC-PDAUTO-641] the key of a webhook's address", () => {
  const waiting = (): Promise<Made> => made(steps(hook, [exec("build")], [["start", "build"]], true));

  it("starts the runs it brings: it neither lets one start nor continues one nobody let start", async () => {
    for (const [by, answered, continued] of [[key(MAKER), "APPROVAL_STARTED_BY_THIS_KEY", "CONTINUE_NEEDS_APPROVER"], [key(OTHER), null, null], [owner, null, null]] as const) {
      const one = await waiting();
      const token = await rotate(one, key(MAKER));
      const { id } = await deliver(one, token, "first");
      expect((await one.e.run(id)).status).toBe("pending");
      expect(await code(one.e.service.decide(ORG, await stepOf(one.e, id, "start"), by, "approve"))).toBe(answered);
      const refused = await deliver(one, token, "second");
      await one.e.service.decide(ORG, await stepOf(one.e, refused.id, "start"), owner, "reject");
      await one.e.settle();
      expect(await code(one.e.service.continueRun(ORG, refused.id, by, { nodeId: "build", confirm: true }))).toBe(continued);
    }
  });

  it("is the last one asked for: a person's clears a key's, and a key's replaces a person's and another key's", async () => {
    const one = await waiting();
    const seen: Array<string | null> = [];
    for (const by of [key(MAKER), owner, key(MAKER), key(OTHER)]) seen.push(await keyOf(one, (await deliver(one, await rotate(one, by))).id));
    expect(seen).toEqual([MAKER, null, MAKER, OTHER]);
  });

  it("stays with the runs there are when the address is replaced, also for a delivery sent again", async () => {
    const one = await waiting();
    const first = await deliver(one, await rotate(one, key(MAKER)), "same");
    const again = await deliver(one, await rotate(one, owner), "same");
    expect(again).toEqual({ id: first.id, duplicate: true });
    expect(await keyOf(one, first.id)).toBe(MAKER);
  });

  it("is not known for an address from before it was written down: such a run is nobody's key's", async () => {
    const one = await waiting();
    const token = await rotate(one, key(MAKER));
    await one.e.db.getRepository(Workflow).update({ id: one.workflowId }, { webhookKeyId: null });
    const { id } = await deliver(one, token);
    expect(await keyOf(one, id)).toBeNull();
    expect(await code(one.e.service.decide(ORG, await stepOf(one.e, id, "start"), key(MAKER), "approve"))).toBeNull();
  });

  it("does not travel: a workflow made from an export has no address and no key", async () => {
    const one = await waiting();
    await rotate(one, key(MAKER));
    const exported = await one.e.service.definition(ORG, one.workflowId);
    expect(JSON.stringify(exported)).not.toContain(MAKER);
    const copy = await made(exported as unknown as Json, one.e);
    expect(await one.e.db.getRepository(Workflow).findOneByOrFail({ id: copy.workflowId })).toMatchObject({ webhookTokenHash: null, webhookKeyId: null });
    // And the same workflow keeps both through a save.
    await one.e.service.update(ORG, one.workflowId, owner, exported as unknown as Json);
    expect(await one.e.db.getRepository(Workflow).findOneByOrFail({ id: one.workflowId })).toMatchObject({ webhookKeyId: MAKER });
  });

  it("shows on the run as a key's address, without saying which key, and not through a share", async () => {
    const one = await waiting();
    const byKey = await deliver(one, await rotate(one, key(MAKER)));
    const shown = await one.e.service.getRun(ORG, byKey.id, owner);
    expect(shown).toMatchObject({ trigger: "webhook", startedByName: null, webhookByKey: true });
    expect(JSON.stringify(shown)).not.toContain(MAKER);
    expect(await one.e.service.getRun(ORG, byKey.id, { ...owner, id: "friend", canManage: false, viaTeam: { teamId: "team" } })).not.toHaveProperty("webhookByKey");
    const byPerson = await deliver(one, await rotate(one, owner));
    expect(await one.e.service.getRun(ORG, byPerson.id, owner)).not.toHaveProperty("webhookByKey");
    // A run the key started itself says so nowhere either.
    const direct = await made(steps(undefined, [exec("build")], [["start", "build"]]), one.e);
    const { id } = await one.e.service.runManual(ORG, direct.workflowId, key(MAKER), {});
    expect((await one.e.db.getRepository(WorkflowRun).findOneByOrFail({ id })).startedViaKeyId).toBe(MAKER);
    expect(await one.e.service.getRun(ORG, id, owner)).not.toHaveProperty("webhookByKey");
  });
});
