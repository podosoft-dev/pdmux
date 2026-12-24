import { afterEach, describe, expect, it } from "bun:test";

import type { AppException } from "../common/app-exception";
import { KEY_PERMISSION_NAMES } from "../key-permissions/key-permissions.service";
import { HOST } from "./engine.fixture";
import { closeKeyed, flow, GIVEN, keyed, type Door, type Json } from "./node-run-key.fixture";

/** A key with `runs:override` runs one judge node by itself, over REST and MCP (docs/WORKFLOWS.md §5.10). */

type Tier = "read" | "write" | "admin";

afterEach(closeKeyed);

describe("a key and one node by itself", () => {
  it("[TC-PDMCP-403] with runs:override it runs one, saved or a draft, by either door with one answer, and the record names the permission and no value", async () => {
    const answers: string[][] = [];
    for (const index of [0, 1]) {
      const { h, id, permissions, doors } = await keyed();
      const [given] = await permissions.give("owner", "key-1", ["runs:override"], 7);
      const door = doors()[index]!;
      const { status, body } = await door.run(id, { ...GIVEN, definition: flow("DRAFTED {{ nodes.read.output.stdout }}") });
      const run = body.run as Json;
      expect([door.name, status, run.onlyNodeId, run.dryRun]).toEqual([door.name, 200, "judge", true]);
      expect(await h.run(String(run.id))).toMatchObject({ startedById: "owner", startedViaKeyId: "key-1" });
      await h.drain();
      expect(JSON.stringify(h.execs)).toContain("DRAFTED a secret plan");
      expect(door.done).toMatchObject([{ runId: run.id, nodeId: "judge", draft: true, permission: { id: given?.id, name: "runs:override" } }]);
      expect(JSON.stringify(door.done)).not.toContain("secret");
      answers.push(Object.keys(run).sort());
    }
    expect(answers[1]).toEqual(answers[0]!);
  });

  it("[TC-PDMCP-403] without it, with another one, after its end or with too low a tier it is refused, and told which is missing", async () => {
    const { h, db, id, clock, permissions, doors } = await keyed();
    const refused = async (when: string, tier?: Tier): Promise<void> => {
      // The same for a workflow that is not there: a key without the permission learns nothing of either.
      for (const door of doors(tier)) for (const workflowId of [id, "00000000-0000-4000-8000-000000000000"]) {
        expect([when, door.name, await door.run(workflowId, GIVEN)]).toMatchObject([when, door.name, { status: 403, body: { code: "NODE_RUN_NEEDS_PERSON", details: { permission: "runs:override" } } }]);
      }
    };
    await refused("none");
    await permissions.give("owner", "key-1", KEY_PERMISSION_NAMES.filter((name) => name !== "runs:override"), 7);
    await refused("another", "admin");
    await permissions.give("owner", "key-1", ["runs:override"], 1);
    await refused("read tier", "read");
    clock.now += 86_400_000;
    await refused("ended");
    await h.drain();
    expect([await db.getRepository("workflow_runs").count(), h.execs.length]).toEqual([0, 0]);
  });

  it("[TC-PDMCP-403] the plan names the node and the host, changes nothing, and is refused as the run would be", async () => {
    const { h, db, id, permissions, gateway } = await keyed();
    const plan = (body: Json, workflowId = id): Promise<unknown> => gateway().workflowNodeRunPlan(workflowId, body as never).catch((error: unknown) => (error as AppException).code);
    expect(await plan(GIVEN)).toBe("NODE_RUN_NEEDS_PERSON");
    await permissions.give("owner", "key-1", ["runs:override"], 7);
    expect(await plan(GIVEN)).toMatchObject({ willDestroy: [{ id: "judge", label: "build box", note: expect.stringContaining(HOST) }], retryWith: { workflowId: id, ...GIVEN, confirm: true } });
    expect(await plan({ nodeId: "judge" })).toBe("NODE_RUN_VALUES_MISSING");
    expect(await plan({ ...GIVEN, definition: flow("{{ nodes.read.output.stdout }}", { hostScope: { hostIds: [], tags: ["other"] } }) })).toBe("HOST_OUT_OF_SCOPE");
    await h.drain();
    expect([await db.getRepository("workflow_runs").count(), h.execs.length]).toEqual([0, 0]);
  });

  it("[TC-PDMCP-403] a person's keys ask ten times a minute, REST and MCP together, and a plan or a refused key counts for nothing", async () => {
    const { id, permissions, doors, gateway } = await keyed();
    for (const door of doors()) expect((await door.run(id, GIVEN)).status).toBe(403);
    await permissions.give("owner", "key-1", ["runs:override"], 7);
    for (let turn = 0; turn < 3; turn += 1) await gateway().workflowNodeRunPlan(id, GIVEN as never);
    const [rest, mcp] = doors() as [Door, Door];
    const said: unknown[] = [];
    // The first stays open, so the others are refused for that: an ask counts, whatever came of it.
    for (let turn = 0; turn < 11; turn += 1) said.push((await (turn % 2 === 0 ? rest : mcp).run(id, GIVEN)).body.code ?? "ran");
    expect(said).toEqual(["ran", ...Array<string>(9).fill("NODE_RUN_BUSY"), "RATE_LIMIT_EXCEEDED"]);
    expect((await mcp.run(id, GIVEN)).body.code).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("[TC-PDMCP-403] over MCP too it is refused while workflows are turned off on the server", async () => {
    const { h, id, permissions, server, gateway } = await keyed();
    await permissions.give("owner", "key-1", ["runs:override"], 7);
    server.workflowsOn = false;
    await expect(gateway().workflowNodeRun(id, GIVEN as never)).rejects.toMatchObject({ code: "WORKFLOWS_DISABLED" });
    await h.drain();
    expect(h.execs).toEqual([]);
  });
});
