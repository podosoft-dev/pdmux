import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { afterEach, describe, expect, it } from "bun:test";

import { failureForReadKey } from "./run-redaction";
import { WorkflowRun, WorkflowVersion } from "./workflow.entity";
import { at, cleanFixtures, fixture, mcpOf, ORG, type Fixture } from "./workflow-http.fixture";

afterEach(cleanFixtures);

const PLACE = "22222222-2222-4222-8222-222222222222";
/** What a reader who may not see a command's output may not learn of an `agent.run`. */
const WITHHELD = ["PROMPT-OF-THE-OWNER", PLACE, "/srv/private-folder"];

/** A workflow with one `agent.run`, and a finished run of it. */
async function saved(f: Fixture): Promise<{ workflowId: string; runId: string }> {
  const workflow = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, {
    schema: WORKFLOW_SCHEMA, name: "Work", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "work", type: "agent.run", config: { hostId: PLACE, cwd: "/srv/private-folder", prompt: "PROMPT-OF-THE-OWNER", timeLimitMinutes: 60 }, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "work", when: "success" }],
  });
  const version = await f.db.getRepository(WorkflowVersion).findOneOrFail({ where: { workflowId: workflow.id } });
  const runId = crypto.randomUUID();
  await f.db.getRepository(WorkflowRun).insert({
    id: runId, organizationId: ORG, workflowId: workflow.id, versionId: version.id, version: version.version, definition: version.definition, ownerId: "owner", ownerName: "Owner",
    ownerTier: null, trigger: "manual", deliveryId: null, status: "failed", revision: 1, inputs: {}, triggerData: null,
    code: "STEP_FAILED", message: "The step failed", startedById: null, startedByName: null, startedAt: new Date(), finishedAt: new Date(), dryRun: false,
  });
  return { workflowId: workflow.id, runId };
}

describe("who may not see what a command printed may not see what an agent.run was asked, nor where it works", () => {
  it("[TC-PDAUTO-384] no route gives a read key its prompt or its place, and a write key gets them", async () => {
    const f = await fixture();
    const { workflowId, runId } = await saved(f);
    const paths = ["/workflows", `/workflows/${workflowId}`, `/workflows/${workflowId}/versions/1`, `/workflows/${workflowId}/export`, `/workflows/runs/${runId}`];
    const read = async (tier: "read" | "write"): Promise<string[]> => {
      f.state.session = { ...f.state.session, apiKey: { keyId: "key-1", name: "ci", userId: "owner", tier, scopes: [], organizationId: ORG } };
      return Promise.all(paths.map(async (path) => (await f.get(path)).text()));
    };
    const [, ...written] = await read("write");
    // ⚠ FIRST THAT EACH ROUTE HAS THEM TO GIVE: a route that answered an error would hold none of it either.
    for (const text of written) for (const secret of WITHHELD) expect(text).toContain(secret);
    const texts = await read("read");
    for (const text of texts.slice(1)) expect(text).toContain("agent.run");
    for (const text of texts) for (const secret of WITHHELD) expect(text).not.toContain(secret);
  });

  it("[TC-PDAUTO-384] nor does an MCP tool, the trace's filled-in texts among them", async () => {
    const f = await fixture();
    const { workflowId, runId } = await saved(f);
    const read = async (tier: "read" | "admin"): Promise<string[]> => {
      const mcp = mcpOf(f, tier);
      return (await Promise.all([mcp.workflowGet(workflowId), mcp.workflowExport(workflowId), mcp.workflowRunGet(runId), mcp.workflowTrace(workflowId, {})])).map((answer) => JSON.stringify(answer));
    };
    for (const text of await read("admin")) expect(text).toContain("PROMPT-OF-THE-OWNER");
    for (const text of await read("read")) {
      expect(text).toContain("agent.run");
      for (const secret of WITHHELD) expect(text).not.toContain(secret);
    }
  });

  it("[TC-PDAUTO-384] a sentence that quotes Claude or names a folder is not a read key's: the code says what happened", () => {
    for (const code of ["AGENT_RUN_FAILED", "AGENT_RUN_NO_RESULT", "JOB_START_FAILED"]) expect(failureForReadKey<{ code: string | null; message: string | null }>({ code, message: "chdir /srv/private-folder" })).toEqual({ code, message: null });
    expect(failureForReadKey({ code: "AGENT_RUN_LOST", message: "Not known" }).message).toBe("Not known");
  });
});
