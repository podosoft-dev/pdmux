import { afterEach, expect, it, setDefaultTimeout } from "bun:test";
import type { ExecRouteWarning } from "@pdmux/core";

import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { cleanEngineRuns, engineRun, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService } from "./workflows.service";

/** What a save and a read say about a command's outcomes without a line. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const HOST = "11111111-1111-4111-8111-000000000001";
const command: Json = { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "gone", when: { exit: 0, match: "^GONE$" } }] } };
const wait = (id: string): Json => ({ id, type: "delay", config: { ms: 1_000 } });
const follows = (nodeId: string): ExecRouteWarning => ({ nodeId, name: "gone", code: "OUTCOME_FOLLOWS_SUCCESS" as const });

/** The service as the application builds it, with a scope that names no AI. */
async function saving(): Promise<WorkflowsService> {
  const f = await engineRun();
  const repos = { workflows: f.db.getRepository(Workflow), versions: f.db.getRepository(WorkflowVersion), runs: f.db.getRepository(WorkflowRun), steps: f.db.getRepository(WorkflowStep) };
  return new WorkflowsService(repos as never, f.engine, () => f.clock.now, undefined, undefined, { records: async () => [] });
}

/** A command with the outcome `gone` and a success line; `more` draws further lines from it. */
const probe = (more: Array<[string, string, string?]> = [], extra: Json[] = []): Json =>
  flow([command, wait("yes"), ...extra], [["start", "probe"], ["probe", "yes"], ...more]);

it("[TC-PDAUTO-884] a save and a read say it, refuse nothing, and stop saying it once the line is drawn", async () => {
  const service = await saving();
  const made = await service.create(ORG, OWNER, probe());
  expect(made.warnings).toEqual([follows("probe")]);
  expect((await service.get(ORG, made.id)).warnings).toEqual([follows("probe")]);
  const same = await service.update(ORG, made.id, OWNER, probe());
  expect([same.currentVersion, same.warnings]).toEqual([1, [follows("probe")]]);
  const drawn = await service.update(ORG, made.id, OWNER, probe([["probe", "no", "gone"]], [wait("no")]));
  expect(drawn.currentVersion).toBe(2);
  expect(drawn).not.toHaveProperty("warnings");
  expect((await service.update(ORG, made.id, OWNER, probe())).warnings).toEqual([follows("probe")]);
});

it("[TC-PDAUTO-884] it stands beside what is said of an AI that nothing has here", async () => {
  const service = await saving();
  const pick: Json = { id: "pick", type: "session.pick", config: { want: "shell", ai: "lost" } };
  const made = await service.create(ORG, OWNER, probe([["start", "pick"]], [pick]));
  expect(made.warnings).toEqual([follows("probe"), { nodeId: "pick", name: "lost", code: "AI_UNKNOWN" }]);
});

it("[TC-PDAUTO-882] a saved block's command is told by its call and its inner step", async () => {
  const service = await saving();
  const block: Json = {
    id: "look", inputs: [], entry: "probe",
    nodes: [command, wait("yes")].map((node) => ({ ...node, position: { x: 0, y: 0 } })),
    edges: [{ id: "b1", from: "probe", to: "yes", when: "success" }],
    exits: [{ from: "yes", when: "success", result: "done" }],
  };
  const call: Json = { id: "one", type: "block.call", config: { block: "look", inputs: {} } };
  const made = await service.create(ORG, OWNER, flow([call], [["start", "one"]], { blocks: [block] }));
  expect(made.warnings).toEqual([follows("one__probe")]);
  expect((await service.get(ORG, made.id)).warnings).toEqual([follows("one__probe")]);
});

it("[TC-PDAUTO-885] a workflow saved over MCP answers with them", async () => {
  const gateway = new ApiFleetGateway(
    { keyId: "tok-1", userId: "owner", organizationId: ORG, tier: "operate", effectiveTier: "operate", keyName: "laptop", canApprove: false, credential: "mcp-token" },
    { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet", audit: () => undefined,
      workflows: { service: await saving(), enabled: async () => true, programs: { catalog: async () => [] } as never, connections: { list: async () => [] } as never, nameOf: async () => "Owner" } },
  );
  type Answer = { workflow: { id: string; warnings?: unknown[] } };
  const made = (await gateway.workflowCreate({ definition: probe() })) as Answer;
  expect(made.workflow.warnings).toEqual([follows("probe")]);
  const changed = (await gateway.workflowUpdate(made.workflow.id, { definition: { ...probe(), name: "Renamed" } })) as Answer;
  expect(changed.workflow.warnings).toEqual([follows("probe")]);
});
