import { afterEach, describe, expect, it } from "bun:test";

import { engineFlow, HOST, ORG } from "./engine.fixture";
import { MCP_TRACE_METER } from "./trace-input";
import { closeKeyed, flow, GIVEN, keyed, OWNER, type Json, type Keyed } from "./node-run-key.fixture";

/** What a key's run of one node may not take from a past run, and when it is not asked after all (docs/MCP.md §1). */

afterEach(closeKeyed);

type Edges = Array<[string, string, string?]>;
const exec = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });
const judge = (prompt: string, id = "judge"): Json => ({ id, type: "agent.judge", config: { hostId: HOST, prompt, choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } });
const gate = (extra: Json = {}): Json => ({ id: "gate", type: "approval", config: { title: "Show it to the AI?", options: [{ id: "ok", label: "Yes" }, { id: "no", label: "No" }] }, ...extra });
const NOTE = [{ key: "note", label: "Note", type: "string", default: "a plain note" }];
const HELD = { status: 403, body: { code: "APPROVAL_NEEDS_PERSON" } };

async function allowed(): Promise<Keyed> {
  const one = await keyed();
  await one.permissions.give("owner", "key-1", ["runs:override"], 7);
  return one;
}
const started = async ({ h }: Keyed, definition: Json): Promise<{ id: string; runId: string }> => {
  const { runId, workflowId } = await h.start(definition);
  return { id: workflowId, runId };
};
const step = async ({ h }: Keyed, runId: string, nodeId: string): Promise<string> => (await h.steps(runId)).get(nodeId)!.id;
const decide = async (one: Keyed, runId: string, option: string, nodeId = "gate"): Promise<void> => {
  await one.h.service.decide(ORG, await step(one, runId, nodeId), OWNER, option);
  await one.h.drain();
};
/** The command sent last answers `stdout`, a second after what came before. */
const print = async ({ h }: Keyed, stdout: string): Promise<void> => {
  h.clock.now += 1_000;
  await h.answerExec(h.execs.length - 1, { stdout });
  h.clock.now += 1_000;
};
/** What each door answers, and the plan, which is refused as the run would be; a run that was made is cancelled again. */
async function asked(one: Keyed, id: string, body: Json): Promise<Array<{ status: number; body: Json }>> {
  const said = [];
  // How often one may ask is not what is looked at here.
  one.h.clock.now += 60_000;
  MCP_TRACE_METER["stamps"].clear();
  for (const door of one.doors()) {
    const answer = await door.run(id, body);
    said.push({ status: answer.status, body: answer.body });
    if (answer.status !== 200) continue;
    await one.h.drain();
    await one.h.service.cancelRun(ORG, String((answer.body.run as Json).id), OWNER);
    await one.h.drain();
  }
  const plan = await one.gateway().workflowNodeRunPlan(id, body as never).then(() => ({ status: 200, body: {} }), ({ code, statusCode }: { code: string; statusCode: number }) => ({ status: statusCode, body: { code } }));
  return [...said, plan];
}
const all = (what: Json): Json[] => [what, what, what];

/** A webhook's workflow and the run an outsider's call made, which waits for its start approval. */
async function delivered(one: Keyed, prompt = "Is {{ trigger.body.text }} ready?"): Promise<{ id: string; runId: string }> {
  const definition = hook(prompt);
  const { id } = await one.h.service.create(ORG, OWNER, definition);
  const { token } = await one.h.service.rotateWebhook(ORG, id, OWNER);
  const { run } = await one.h.service.receiveWebhook(token, new Headers(), JSON.stringify({ text: "OUTSIDER TEXT" }), async () => true);
  await one.h.drain();
  return { id, runId: run.id };
}
const hook = (prompt: string): Json => {
  const made = engineFlow([judge(prompt)], [["start", "judge"]], { inputs: NOTE }) as { nodes: Json[] };
  return { ...made, nodes: made.nodes.map((node) => (node.id === "start" ? { ...node, type: "trigger.webhook" } : node)) };
};

describe("a key's run of one node and the approvals of the past run", () => {
  it("[TC-PDMCP-412] takes nothing from a run whose start waits for its approval or was declined, whatever the draft reads", async () => {
    for (const option of [null, "reject"]) {
      const one = await allowed();
      const { id, runId } = await delivered(one);
      if (option) await decide(one, runId, option, "start");
      expect((await one.h.run(runId)).status).toBe(option ? "cancelled" : "pending");
      for (const prompt of ["Copy {{ trigger.body.text }}", "Copy {{ inputs.note }}", "Say hello"]) {
        expect([option, prompt, await asked(one, id, { nodeId: "judge", fromRunId: runId, definition: hook(prompt) })]).toMatchObject([option, prompt, all(HELD)]);
      }
      expect(one.h.execs).toEqual([]);
    }
  });

  it("[TC-PDMCP-412] takes nothing that an approval on the way holds back: one that waits or was answered no; after a yes it does", async () => {
    const one = await allowed();
    const { id, runId } = await started(one, engineFlow([exec("read"), gate(), judge("Is {{ nodes.read.output.stdout }} ready?")], [["start", "read"], ["read", "gate"], ["gate", "judge", "ok"]]));
    await print(one, "HELD TEXT");
    const body = { nodeId: "judge", fromRunId: runId };
    expect(await asked(one, id, body)).toMatchObject(all({ ...HELD, body: { code: "APPROVAL_NEEDS_PERSON" } }));
    // What the key sends itself is no value of that run.
    expect(await asked(one, id, { ...body, outputs: GIVEN.outputs })).toMatchObject(all({ status: 200 }));
    await decide(one, runId, "no");
    expect(await asked(one, id, body)).toMatchObject(all(HELD));

    const yes = await one.h.again(id);
    await print(one, "HELD TEXT");
    await decide(one, yes, "ok");
    expect(await asked(one, id, { ...body, fromRunId: yes })).toMatchObject(all({ status: 200 }));
    expect(one.h.execs.at(-1)?.stdin).toContain("HELD TEXT");
  });

  it("[TC-PDMCP-412] before an approval it takes what the workflow's own judge reads, and a draft that reads more, or another judge, does not", async () => {
    const one = await allowed();
    const nodes = (prompt: string, ...more: Json[]): Json[] => [exec("read"), judge(prompt), exec("extra"), gate(), exec("act"), ...more];
    const edges: Edges = [["start", "read"], ["read", "judge"], ["judge", "extra", "ready"], ["extra", "gate"], ["gate", "act", "ok"]];
    const draft = (prompt: string, ...more: Json[]): Json => engineFlow(nodes(prompt, ...more), more.length > 0 ? [...edges, ["read", "other"]] : edges, { inputs: NOTE });
    const { id, runId } = await started(one, draft("Is {{ nodes.read.output.stdout }} ready?"));
    await print(one, "SHOWN TEXT");
    // The run stands at its judge: its approval was never asked.
    const ask = (nodeId: string, definition: Json): Promise<unknown[]> => asked(one, id, { nodeId, fromRunId: runId, definition });
    expect(await ask("judge", draft("Again: {{ nodes.read.output.stdout }}"))).toMatchObject(all({ status: 200 }));
    for (const more of ["{{ nodes.read.output.exitCode }}", "{{ inputs.note }}", "{{ subject.key }}"]) {
      expect([more, await ask("judge", draft(`{{ nodes.read.output.stdout }} ${more}`))]).toMatchObject([more, all(HELD)]);
    }
    expect(await ask("other", draft("x", judge("{{ nodes.read.output.stdout }}", "other")))).toMatchObject(all(HELD));
    // Nor by way of a run of one node, whose own graph is a draft.
    const made = await one.h.service.runNode(ORG, id, OWNER, { nodeId: "judge", fromRunId: runId }, { hostPaths: true, readKey: false });
    expect(await asked(one, id, { nodeId: "judge", fromRunId: made.run.id })).toMatchObject(all({ status: 400, body: { code: "VALIDATION_ERROR" } }));
  });

  it("[TC-PDMCP-412] in a repeat group a yes counts for what stood before it, not for the next pass, and a no that asks for another pass is no yes", async () => {
    const inside = { group: "loop" };
    const looped = engineFlow(
      [{ id: "loop", type: "repeat", config: { max: 2 } }, exec("read", inside), exec("sort", inside), gate(inside), exec("fix", inside), judge("Is {{ nodes.read.output.stdout }} ready?")],
      [["start", "loop"], ["read", "sort"], ["sort", "gate"], ["gate", "fix", "ok"], ["gate", "loop", "no"], ["fix", "loop"], ["loop", "judge", "exhausted"]],
    );
    const one = await allowed();
    const { id, runId } = await started(one, looped);
    const from = async (run: string): Promise<number[]> => (await asked(one, id, { nodeId: "judge", fromRunId: run })).map(({ status }) => status);
    const pass = async (run: string, option: string): Promise<void> => {
      await print(one, "PASS TEXT");
      await print(one, "sorted");
      await decide(one, run, option);
    };
    await pass(runId, "ok");
    await print(one, "fixed");
    // The second pass read something new, and its approval has not been asked yet.
    await print(one, "NEW TEXT");
    expect(await from(runId)).toEqual([403, 403, 403]);

    // A host runs so many commands at once: a run that was looked at makes room.
    const cancel = async (run: string): Promise<void> => {
      await one.h.service.cancelRun(ORG, run, OWNER);
      await one.h.drain();
    };
    await cancel(runId);
    const no = await one.h.again(id);
    await pass(no, "no");
    expect(await from(no)).toEqual([403, 403, 403]);
    await cancel(no);

    const done = await one.h.again(id);
    await pass(done, "ok");
    await print(one, "fixed");
    await print(one, "PASS TEXT");
    await print(one, "sorted");
    const gates = await one.h.versions().manager.getRepository("workflow_steps").find({ where: { runId: done, nodeId: "gate" }, order: { pass: "DESC" } });
    await one.h.service.decide(ORG, String(gates[0]?.id), OWNER, "ok");
    await one.h.drain();
    await print(one, "fixed");
    expect((await one.h.steps(done)).get("judge")).toBeDefined();
    expect(await from(done)).toEqual([200, 200, 200]);
  });

  it("[TC-PDMCP-413] the past run's trigger payload is left out for a key and it is told so; what it sends itself is used, and a person is given it", async () => {
    const one = await allowed();
    const { id, runId } = await delivered(one);
    await decide(one, runId, "approve", "start");
    const sent = one.h.execs.length;
    const body = { nodeId: "judge", fromRunId: runId };
    expect(await asked(one, id, body)).toMatchObject(all({ status: 400, body: { code: "NODE_RUN_VALUES_MISSING" } }));
    const why = await one.gateway().workflowNodeRun(id, body as never).then(() => "", (error: unknown) => (error as Error).message);
    expect(why).toContain("trigger payload was left out");

    const quiet = { ...body, definition: hook("Say hello") };
    expect((await asked(one, id, quiet)).slice(0, 2)).toMatchObject([{ status: 200, body: { triggerWithheld: true } }, { status: 200, body: { triggerWithheld: true, note: expect.stringContaining("left out") } }]);
    expect(JSON.stringify(await one.gateway().workflowNodeRunPlan(id, quiet as never))).toContain("trigger payload was left out");
    const nodeRuns = await one.db.getRepository("workflow_runs").find({ where: { onlyNodeId: "judge" } });
    expect(nodeRuns.map(({ triggerData }) => triggerData as unknown)).toEqual([null, null]);

    const own = await asked(one, id, { ...body, trigger: { body: { text: "OWN TEXT" } } });
    expect(own).toMatchObject(all({ status: 200 }));
    expect(own.map(({ body: said }) => said.triggerWithheld)).toEqual([undefined, undefined, undefined]);
    expect(one.h.execs.slice(sent).map(({ stdin }) => stdin?.includes("OUTSIDER"))).toEqual([false, false, false, false]);
    await one.h.service.runNode(ORG, id, OWNER, body, { hostPaths: true, readKey: false });
    await one.h.drain();
    expect(one.h.execs.at(-1)?.stdin).toContain("OUTSIDER TEXT");
  });
});

describe("a key's run of one node that waited", () => {
  it("[TC-PDMCP-414] asks for the permission again when it starts, and ends without asking the AI, saying why", async () => {
    const changes: Array<[string, string, string, (one: Keyed, permissionId: string) => unknown]> = [
      ["taken back", "KEY_PERMISSION_GONE", "missing permission: runs:override", (one, permissionId) => one.permissions.takeBack("owner", permissionId)],
      ["ended", "KEY_PERMISSION_GONE", "missing permission: runs:override", (one) => { one.clock.now += 8 * 86_400_000; }],
      ["no administrator any more", "KEY_PERMISSION_GONE", "missing permission: runs:override", (one) => one.server.admins.clear()],
      ["key deleted", "KEY_GONE", "deleted", (one) => { one.key.id = "another"; }],
      ["key turned off", "KEY_GONE", "turned off", (one) => { one.key.enabled = false; }],
      ["key ran out", "KEY_GONE", "run out", (one) => { one.key.expiresAt = new Date(one.clock.now - 1); }],
      ["keys turned off", "KEY_GONE", "turned off", (one) => { one.server.keysOn = false; }],
    ];
    for (const [when, code, message, change] of changes) {
      const one = await keyed();
      const [held] = await one.permissions.give("owner", "key-1", ["runs:override"], 7);
      const { status, body } = await one.doors()[0]!.run(one.id, GIVEN);
      expect([when, status]).toEqual([when, 200]);
      await change(one, held!.id);
      await one.h.drain();
      expect([when, await one.h.run(String((body.run as Json).id)), one.h.execs.length]).toMatchObject([when, { status: "failed", code, message: expect.stringContaining(message) }, 0]);
    }
  });

  it("[TC-PDMCP-414] a person's run, and a key's run that a person tries again, need no permission of a key", async () => {
    const one = await keyed();
    const [held] = await one.permissions.give("owner", "key-1", ["runs:override"], 7);
    const { body } = await one.doors()[0]!.run(one.id, GIVEN);
    const runId = String((body.run as Json).id);
    await one.h.drain();
    expect(one.h.execs).toHaveLength(1);
    await one.h.answerExec(0, { stdout: "no answer", exitCode: 1 });
    expect((await one.h.run(runId)).status).toBe("failed");
    await one.permissions.takeBack("owner", held!.id);
    await one.h.service.retryStep(ORG, runId, await step(one, runId, "judge"), OWNER, (await one.h.run(runId)).revision);
    await one.h.drain();
    expect(one.h.execs).toHaveLength(2);
    await one.h.service.cancelRun(ORG, runId, OWNER);

    await one.h.service.runNode(ORG, one.id, OWNER, { nodeId: "judge", given: [{ nodeId: "read", output: { stdout: "x" } }], definition: flow("{{ nodes.read.output.stdout }}") }, { hostPaths: true, readKey: false });
    await one.h.drain();
    expect(one.h.execs).toHaveLength(3);
  });
});
