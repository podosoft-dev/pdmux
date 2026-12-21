import { afterEach, describe, expect, it } from "bun:test";
import type { WorkflowDefinition } from "@pdmux/core";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { cleanTeamFixtures, teamFixture } from "./team-workflow.fixture";
import { cleanFixtures, fixture, mcpOf, withKey } from "./workflow-http.fixture";
import type { WorkflowDetail } from "./workflows.service";

afterEach(async () => {
  await cleanEngineRuns();
  await cleanFixtures();
  await cleanTeamFixtures();
});

const command = { type: "host.exec", config: { hostId: HOST, command: "check", args: ["{{ block.item }}"] } };
const agent = { type: "agent.run", config: { hostId: HOST, cwd: "/work", prompt: "private {{ block.item }}", timeLimitMinutes: 30 } };
const reader = { hostPaths: true, readKey: false };

/** Two calls to the same step, with a different argument at each site. */
function twice(step: Json = command, when = "success"): Json {
  const call = (id: string, item: string, x: number): Json => ({
    id, type: "block.call", config: { block: "check", inputs: { item } }, position: { x, y: 180 },
  });
  return flow([call("first", "alpha", 140), call("second", "beta", 360)], [["start", "first"], ["first", "second", "done"]], {
    blocks: [{
      id: "check", name: "Check", entry: "work", inputs: ["item"],
      nodes: [{ id: "work", position: { x: 42, y: 150 }, ...step }],
      edges: [], exits: [{ from: "work", when, result: "done" }],
    }],
  });
}

describe("blocks in a workflow's own definition", () => {
  it("[TC-PDAUTO-699] keeps the source and the places of cards on a save, read, export, import and edit", async () => {
    const f = await fixture();
    const original = twice();
    const saved = await f.service.create(ORG, OWNER, original);
    expect(saved.definition as unknown).toEqual(original);
    const path = `/workflows/${saved.id}`;
    expect(await (await f.get(path)).json()).toMatchObject({ workflow: { definition: original } });
    expect(await (await f.get(`${path}/versions/1`)).json()).toEqual({ definition: original });
    const exported = await (await f.get(`${path}/export`)).json();
    expect(exported).toEqual(original);
    const imported = await f.handle("/workflows/import", JSON.stringify(exported));
    expect(imported.status).toBe(201);
    expect((await imported.json() as WorkflowDetail).definition as unknown).toEqual(original);

    const bare = await (await f.get(`${path}/export?positions=omit`)).json();
    expect(JSON.stringify(bare)).not.toContain('"position"');
    expect((await f.service.update(ORG, saved.id, OWNER, bare)).currentVersion).toBe(1);
    await expect(f.service.update(ORG, saved.id, OWNER, { ...original, blocks: [] })).rejects.toMatchObject({ code: "WORKFLOW_INVALID" });
    expect(await f.service.definition(ORG, saved.id) as unknown).toEqual(original);
  });

  it("[TC-PDAUTO-700] retries a single expanded step after restart, still using the version at start", async () => {
    const f = await engineRun();
    f.answers.set("check", { exitCode: 1 });
    const run = await f.start(twice());
    expect(run.status).toBe("failed");
    const graph = (await f.service.getRun(ORG, run.id)).definition;
    expect(graph?.nodes.map(({ id }) => id)).toEqual(["start", "first__work", "second__work"]);
    expect(graph?.blocks).toBeUndefined();
    const first = (await f.steps(run.id)).get("first__work")!;
    await f.service.update(ORG, run.workflowId, OWNER, twice({ ...command, config: { ...command.config, command: "other" } }));
    f.restart();
    f.answers.clear();
    await f.engine.retryStep(run, first, run.revision, OWNER);
    await f.settle();
    expect((await f.run(run.id)).status).toBe("succeeded");
    const steps = await f.steps(run.id);
    expect(steps.get("first__work")).toMatchObject({ id: first.id, status: "succeeded", attempt: 1 });
    expect(steps.get("first__work")?.output?.previousAttempts).toHaveLength(1);
    expect(steps.get("second__work")).toMatchObject({ status: "succeeded", attempt: 0 });
    expect(steps.get("second__work")?.output?.previousAttempts).toBeUndefined();
    expect(f.out.map(({ what }) => [what.command, what.args])).toEqual([["check", ["alpha"]], ["check", ["alpha"]], ["check", ["beta"]]]);
  });

  it("[TC-PDAUTO-700] can edit and reopen one step of a 201-step snapshot without changing another call", async () => {
    const f = await engineRun();
    const nodes = Array.from({ length: 100 }, (_, i) => ({ id: `pause${i}`, type: "delay", config: { ms: 1000 } }));
    const block = {
      id: "check", entry: nodes[0]!.id, inputs: ["item"], nodes,
      edges: nodes.slice(1).map(({ id }, i) => ({ id: `line${i}`, from: nodes[i]!.id, to: id, when: "success" })),
      exits: [{ from: nodes.at(-1)!.id, when: "success", result: "done" }],
    };
    const { id, definition } = await f.service.create(ORG, OWNER, { ...twice(), blocks: [block] });
    const run = await f.service.runManual(ORG, id, OWNER, {});
    const row = await f.run(run.id);
    await f.service.editRun(ORG, row.id, { ...OWNER, person: true }, {
      revision: row.revision, action: "update", nodeId: "second__pause3", node: { config: { ms: 2000 } },
    });
    f.restart();
    const { definition: graph } = await f.engine.runDefinition(await f.run(row.id));
    expect(graph.nodes).toHaveLength(201);
    expect(graph.nodes.find((n) => n.id === "first__pause3")?.config.ms).toBe(1000);
    expect(graph.nodes.find((n) => n.id === "second__pause3")?.config.ms).toBe(2000);
    expect(await f.service.definition(ORG, id)).toEqual(definition);
  });

  it("[TC-PDAUTO-701] traces both draft and saved calls without sending a command", async () => {
    const f = await engineRun();
    const definition = twice();
    const { id } = await f.service.create(ORG, OWNER, definition);
    for (const input of [{ version: 1 }, { definition }]) {
      const trace = await f.service.trace(ORG, id, input, reader);
      expect(trace.visits.map((visit) => visit.nodeId)).toEqual(["start", "first__work", "second__work"]);
      expect(trace.visits.slice(1).map((visit) => visit.inputs.find(({ field }) => field === "args.0")?.value)).toEqual(["alpha", "beta"]);
    }
    expect(f.out).toEqual([]);
    expect(await f.runsOf(id)).toEqual([]);
  });

  it("[TC-PDAUTO-701] a dry run holds back the jobs in both calls", async () => {
    const f = await engineRun();
    const run = await f.start(twice(agent), {}, { dryRun: true });
    expect(run.status).toBe("succeeded");
    const steps = await f.steps(run.id);
    for (const id of ["first__work", "second__work"]) {
      expect(steps.get(id)?.output).toMatchObject({ sent: false, wouldSend: { kind: "agent-run" } });
    }
    expect(f.out).toEqual([]);
  });

  it("[TC-PDAUTO-702] applies the read-key rules to the body and withholds arguments, including on export", async () => {
    const f = await fixture();
    const { id } = await f.service.create(ORG, OWNER, twice(agent));
    withKey(f, "reader", "Reader", [], "read");
    const response = await f.get(`/workflows/${id}/export`);
    expect(response.status).toBe(200);
    const exported = await response.json() as WorkflowDefinition;
    expect(exported.nodes[1]?.config).toEqual({ block: "check" });
    expect(exported.blocks?.[0]?.nodes[0]?.config).toEqual({ timeLimitMinutes: 30 });
    expect(await mcpOf(f, "read").workflowExport(id)).toEqual(exported);
    const trace = await f.service.trace(ORG, id, {}, { hostPaths: false, readKey: true });
    expect(trace.visits.map(({ nodeId }) => nodeId)).toContain("first__work");
    expect(JSON.stringify(trace)).not.toMatch(/alpha|beta|private/);
    expect(await f.service.definition(ORG, id) as unknown).toEqual(twice(agent));
  });

  it("[TC-PDAUTO-702] a team reader sees calls and bodies without arguments or host settings", async () => {
    const team = await teamFixture();
    const id = await team.save(twice(agent));
    await team.share(id, "view");
    team.as("member");
    const response = await team.request("GET", `/workflows/${id}/versions/1`);
    expect(response.status).toBe(200);
    const { definition } = await response.json() as { definition: WorkflowDefinition };
    expect(definition.nodes[2]?.config).toEqual({ block: "check" });
    expect(definition.blocks?.[0]?.nodes[0]?.config).toEqual({ prompt: agent.config.prompt, timeLimitMinutes: 30 });
    expect(JSON.stringify(definition)).not.toMatch(/alpha|beta|hostId|cwd/);
  });

  it("[TC-PDAUTO-702] a key cannot remove a person's approval by changing a block or editing an expanded run", async () => {
    const f = await fixture();
    const gate = { type: "approval", config: { title: "Check {{ block.item }}?", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } };
    const stranger = twice({ ...gate, config: { ...gate.config, approvers: ["stranger"] } }, "go");
    await expect(f.service.create(ORG, { ...OWNER, person: true }, stranger)).rejects.toMatchObject({
      code: "APPROVER_NOT_MEMBER", details: { approval: "first__work", approvers: ["stranger"] },
    });
    const before = twice(gate, "go");
    const { id } = await f.service.create(ORG, { ...OWNER, person: true }, before);
    const run = await f.service.runManual(ORG, id, OWNER, {});
    withKey(f, "writer", "Writer");
    const put = (definition: Json): Promise<Response> => f.put(`/workflows/${id}`, JSON.stringify({ definition }));
    expect((await put(before)).status).toBe(200);
    const refused = await put(twice());
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "APPROVAL_NEEDS_PERSON" } });
    const edit = { revision: 0, action: "update", nodeId: "first__work", node: { ...gate, config: { ...gate.config, title: "Go anyway?" } } };
    const changed = await f.handle(`/workflows/runs/${run.id}/edits`, JSON.stringify(edit));
    expect(changed.status).toBe(403);
    expect(await changed.json()).toMatchObject({ error: { code: "APPROVAL_NEEDS_PERSON" } });
  });
});
