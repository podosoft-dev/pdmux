import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { holding, ORG, OWNER } from "./run-places.fixture";
import { cleanFixtures, fixture, mcpOf, withKey, type Fixture } from "./workflow-http.fixture";
import { Workflow } from "./workflow.entity";

setDefaultTimeout(20_000);
afterEach(cleanFixtures);

const AT = new Date("2026-12-16T01:02:03.000Z");

/** A workflow as the engine leaves one that one of its runs switched off. */
async function paused(f: Fixture): Promise<{ id: string; runId: string }> {
  const { id } = await f.service.create(ORG, OWNER, holding("Deploy", { pauseOn: ["failed"] }));
  const runId = randomUUID();
  await f.db.getRepository(Workflow).update({ id }, { enabled: false, pausedAt: AT, pauseReason: "cmd: CANARY-REASON", pausedByRunId: runId });
  return { id, runId };
}

describe("a paused workflow over HTTP and MCP", () => {
  it("[TC-PDFLOW-949] a key without the approval scope cannot switch it on again, over REST or MCP; with it, and for a person, it can", async () => {
    const f = await fixture();
    const { id } = await paused(f);
    const person = f.state.session;
    const enable = (): Promise<Response> => f.patch(`/workflows/${id}`, JSON.stringify({ enabled: true }));
    withKey(f, "key-w", "deploy script", []);
    const refused = await enable();
    expect([refused.status, await refused.json()]).toEqual([403, { error: { code: "APPROVAL_KEY_NOT_ALLOWED" } }]);
    await expect(mcpOf(f, "admin").workflowSetEnabled(id, true)).rejects.toMatchObject({ code: "APPROVAL_KEY_NOT_ALLOWED" });
    expect(await f.db.getRepository(Workflow).findOneOrFail({ where: { id } })).toMatchObject({ enabled: false, pauseReason: "cmd: CANARY-REASON", pausedAt: AT });

    withKey(f, "key-a", "release desk", ["workflow:approve"]);
    expect((await enable()).status).toBe(200);
    await f.db.getRepository(Workflow).update({ id }, { enabled: false, pausedAt: AT, pauseReason: "again", pausedByRunId: randomUUID() });
    f.state.session = person;
    const on = await enable();
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ enabled: true, paused: null });
  });

  it("[TC-PDFLOW-954] [TC-PDMCP-177] a read key gets that it paused, when and by which run, and not why; the others read why", async () => {
    const f = await fixture();
    const { id, runId } = await paused(f);
    const rest = async (): Promise<unknown[]> => {
      const { workflows } = (await (await f.get("/workflows")).json()) as { workflows: Array<{ paused: unknown }> };
      const { workflow } = (await (await f.get(`/workflows/${id}`)).json()) as { workflow: { paused: unknown } };
      return [workflows[0]!.paused, workflow.paused];
    };
    const mcp = async (tier: "read" | "admin"): Promise<unknown[]> => {
      const { workflows } = (await mcpOf(f, tier).workflowsList()) as { workflows: Array<{ paused: unknown }> };
      const { workflow } = (await mcpOf(f, tier).workflowGet(id)) as { workflow: { paused: unknown } };
      return [workflows[0]!.paused, workflow.paused];
    };
    const whole = { at: AT.toISOString(), runId, reason: "cmd: CANARY-REASON" };
    expect([...(await rest()), ...(await mcp("admin"))]).toEqual([whole, whole, whole, whole]);
    withKey(f, "key-w", "deploy script", []);
    expect(await rest()).toEqual([whole, whole]);
    withKey(f, "key-r", "dashboard", [], "read");
    const narrow = { ...whole, reason: null };
    expect([...(await rest()), ...(await mcp("read"))]).toEqual([narrow, narrow, narrow, narrow]);
  });
});
