import { afterEach, describe, expect, it } from "bun:test";
import { WORKFLOW_SCHEMA } from "@pdmux/core";

import { cleanTeamFixtures, teamFixture } from "./team-workflow.fixture";
import { cleanFixtures, fixture, mcpOf, ORG, withKey, type Fixture } from "./workflow-http.fixture";
import { WorkflowIssueMemory } from "./workflow-issues";
import { WorkflowIssueRecord } from "./workflow.entity";

afterEach(cleanFixtures);
afterEach(cleanTeamFixtures);

const owner = { id: "owner", name: "Owner", canManage: true };
const definition = {
  schema: WORKFLOW_SCHEMA, name: "Triage", inputs: [], issues: { state: ["seen", "watch"] },
  nodes: [
    { id: "start", type: "trigger.manual", config: {} },
    { id: "say", type: "notify", config: { title: "[{{ subject.state.seen }}]" } },
    { id: "set", type: "subject.set", config: { values: { seen: "saved-literal" } } },
    { id: "end", type: "notify", config: { title: "[{{ subject.state.seen }}]" } },
  ],
  edges: [["start", "say"], ["say", "set"], ["set", "end"]].map(([from, to]) => ({ id: from + "-" + to, from, to, when: "success" })),
};

async function write(f: Pick<Fixture, "db">, workflowId: string, key: string): Promise<void> {
  const memory = new WorkflowIssueMemory(f.db.getRepository(WorkflowIssueRecord), Date.now);
  await memory.write({ workflowId, organizationId: ORG, subject: { key, url: null } }, { values: { seen: "sensitive", watch: "later" }, cleared: [] });
}

async function saved(): Promise<{ f: Fixture; id: string; path: string }> {
  const f = await fixture();
  const { id } = await f.service.create(ORG, owner, definition);
  await write(f, id, "OPS-1");
  return { f, id, path: "/workflows/" + id + "/issues" };
}

describe("[TC-PDAUTO-659] the issue list and who may forget its values", () => {
  it("pages by key, filters literally, and reads a last run only in that workflow", async () => {
    const { f, id, path } = await saved();
    await write(f, id, "OPS-2");
    await write(f, id, "A_%");
    const run = await f.service.runManual(ORG, id, owner, {}, { subject: { key: "OPS-1", url: null } });
    const first = await f.get(path + "?search=ops&limit=1");
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ issues: [{
      subject: { key: "OPS-1", url: null }, state: { seen: "sensitive", watch: "later" }, stage: null, claim: null, giveBack: null,
      lastRun: { id: run.id },
    }], total: 2, cursor: "OPS-1" });
    expect(await (await f.get(path + "?search=ops&cursor=OPS-1")).json()).toMatchObject({ total: 2, issues: [{ subject: { key: "OPS-2" }, lastRun: null }], cursor: null });
    expect(await (await f.get(path + "?search=%25")).json()).toMatchObject({ total: 1, issues: [{ subject: { key: "A_%" } }] });
    expect(await (await f.get(path + "/moves?subject=OPS-1")).json()).toEqual({ moves: [] });
    expect((await f.get(path + "/moves")).status).toBe(400);
    expect((await f.get(path + "?limit=0")).status).toBe(400);
  });

  it("lets a team member read values and moves but never forget, and tells a stranger nothing", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await write(f, id, "OPS-1");
    const path = "/workflows/" + id + "/issues";
    await f.share(id, "view");
    f.as("member");
    expect(await (await f.request("GET", path)).json()).toMatchObject({ issues: [{ state: { seen: "sensitive" } }] });
    expect((await f.request("GET", path + "/moves?subject=OPS-1")).status).toBe(200);
    expect((await f.request("POST", path + "/forget", { subject: "OPS-1" })).status).toBe(403);
    f.as("stranger");
    expect((await f.request("POST", path + "/forget", { subject: "OPS-1" })).status).toBe(404);
    expect((await f.request("GET", path)).status).toBe(404);
    expect((await f.request("GET", path + "/moves?subject=OPS-1")).status).toBe(404);
  });

  it("a read key sees only names over HTTP and MCP, including in a trace or definition", async () => {
    const { f, id, path } = await saved();
    withKey(f, "key", "Reader", [], "read");
    const mcp = mcpOf(f, "read");
    for (const result of [await (await f.get(path)).json(), await mcp.workflowIssuesList(id, {})]) {
      expect(result).toMatchObject({ issues: [{ state: { seen: null, watch: null } }] });
      expect(JSON.stringify(result)).not.toContain("sensitive");
    }
    expect((await f.handle(path + "/forget", JSON.stringify({ subject: "OPS-1" }))).status).toBe(403);
    for (const result of [await mcp.workflowGet(id), await mcp.workflowTrace(id, { subject: "OPS-1" })]) {
      expect(JSON.stringify(result)).not.toMatch(/saved-literal|sensitive/);
    }
  });

  it("only the owner or an administrator may forget, and the audit holds keys and names alone", async () => {
    const { f, id, path } = await saved();
    const subject = "OPS-1";
    await expect(f.service.forgetIssue(ORG, id, { ...owner, id: "member", canManage: false }, { subject })).rejects.toMatchObject({ statusCode: 403 });
    for (const names of [null, [], ["bad name"]]) expect((await f.handle(path + "/forget", JSON.stringify({ subject, names }))).status).toBe(400);
    const response = await f.handle(path + "/forget", JSON.stringify({ subject, names: ["seen"] }));
    expect(await response.json()).toMatchObject({ issue: { state: { watch: "later" } } });
    expect(f.audited.at(-1)).toMatchObject({ action: "workflow.issue.forgotten", target: { metadata: { subject, names: ["seen"] } } });
    expect(JSON.stringify(f.audited)).not.toMatch(/sensitive|later/);
    const result = await f.service.forgetIssue(ORG, id, { ...owner, id: "admin" }, { subject });
    expect(result.issue).toBeNull();
    expect((await f.handle(path + "/forget", JSON.stringify({ subject }))).status).toBe(404);
    expect(await (await f.get(path)).json()).toEqual({ issues: [], total: 0, cursor: null });
  });

  it("MCP previews the names without changing the issue and confirms a reset of tries", async () => {
    const { f, id, path } = await saved();
    const mcp = mcpOf(f, "admin");
    const preview = await mcp.workflowIssueForgetPlan(id, "OPS-1");
    expect(preview.retryWith).toEqual({ workflowId: id, subject: "OPS-1", confirm: true });
    expect(JSON.stringify(preview)).not.toContain("sensitive");
    expect(await (await f.get(path)).text()).toContain("sensitive");
    expect(await mcp.workflowIssueForget(id, "OPS-1")).toEqual({ issue: null });
    expect((await f.db.getRepository(WorkflowIssueRecord).findOneByOrFail({ workflowId: id })).triesFrom).toBeInstanceOf(Date);
  });

  it("[TC-PDAUTO-658] traces the supplied values over both doors, never the stored ones, and never saves them", async () => {
    const { f, id, path } = await saved();
    const args = { subject: "OPS-1", subjectState: { seen: "example" } };
    const post = (input: unknown): Promise<Response> => f.handle("/workflows/" + id + "/trace", JSON.stringify(input));
    for (const result of [await (await post(args)).json(), await mcpOf(f, "admin").workflowTrace(id, args)]) {
      expect(JSON.stringify(result)).toContain("[example]");
      expect(JSON.stringify(result)).toContain("[saved-literal]");
      expect(JSON.stringify(result)).not.toContain("sensitive");
    }
    expect((await post({ subjectState: { other: "x" } })).status).toBe(400);
    expect((await post({ subjectState: { seen: "🗂".repeat(501) } })).status).toBe(400);
    expect(await (await f.get(path)).text()).toContain("sensitive");
  });
});
