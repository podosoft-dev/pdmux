import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";

import { holding, ORG, OWNER } from "./run-places.fixture";
import { cleanFixtures, fixture, withKey, type Fixture } from "./workflow-http.fixture";
import { WorkflowRun } from "./workflow.entity";

setDefaultTimeout(20_000);
afterEach(cleanFixtures);

const GROUP = { concurrency: { group: "release", mode: "shared" } };

/** A run of the workflow, as the engine leaves one that stands in line. */
async function waiting(f: Fixture): Promise<WorkflowRun> {
  const workflow = await f.service.create(ORG, OWNER, holding("Issue", GROUP));
  const run = await f.service.runManual(ORG, workflow.id, OWNER, {});
  await f.db.getRepository(WorkflowRun).update({ id: run.id }, { status: "queued", lockGroup: "release", lockMode: "shared", lockWaiting: true, lockWaitSince: new Date() });
  return f.db.getRepository(WorkflowRun).findOneOrFail({ where: { id: run.id } });
}

describe("the lock group routes", () => {
  it("[TC-PDFLOW-929] start-now refuses an API key and a key over MCP's scope, records that it asked, and changes nothing", async () => {
    const f = await fixture();
    const run = await waiting(f);
    const person = f.state.session;
    const recorded: AuditEntry[] = [];
    const restore = setAuditRecorder({ record: async (entry) => { recorded.push(entry); }, recordLater: (entry) => { recorded.push(entry); } });
    for (const scopes of [[], ["workflow:approve"]]) {
      withKey(f, "key-w", "deploy script", scopes);
      const refused = await f.handle(`/workflows/runs/${run.id}/start-now`, JSON.stringify({ revision: run.revision }));
      expect([refused.status, await refused.json()]).toMatchObject([403, { error: { code: "APPROVAL_NEEDS_PERSON" } }]);
    }
    restore();
    // One row for the key and the permission, not one a try.
    expect(recorded).toMatchObject([{ action: "key.permission.refused", targetLabel: "deploy script", metadata: { permission: { name: "runs:override" }, about: { type: "workflow-run", id: run.id } } }]);
    expect(f.audited).toEqual([]);
    expect((await f.db.getRepository(WorkflowRun).findOneOrFail({ where: { id: run.id } })).status).toBe("queued");

    f.state.session = person;
    const started = await f.handle(`/workflows/runs/${run.id}/start-now`, JSON.stringify({ revision: run.revision }));
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ run: { id: run.id, status: "running", group: { name: "release", state: "held" } }, ahead: ["run-ahead"] });
    // [TC-PDFLOW-931] the audit row names the group and the runs it went past.
    expect(f.audited.at(-1)).toMatchObject({ action: "workflow.run.group-skip", target: { type: "workflow-run", id: run.id, metadata: { group: "release", aheadRunIds: ["run-ahead"] } } });
    const again = await f.handle(`/workflows/runs/${run.id}/start-now`, JSON.stringify({ revision: run.revision + 1 }));
    expect([again.status, await again.json()]).toEqual([409, { error: { code: "GROUP_NOT_WAITING" } }]);
  });

  it("[TC-PDFLOW-932] the groups are read, and there is no route that frees one", async () => {
    const f = await fixture();
    const run = await waiting(f);
    const read = await f.get("/workflows/groups");
    expect(await read.json()).toMatchObject({ groups: [{ name: "release", holders: [], waiting: [{ runId: run.id }], workflows: [{ name: "Issue", mode: "shared" }] }] });
    for (const path of ["/workflows/groups", "/workflows/groups/release", "/workflows/groups/release/release", "/workflows/groups/release/unlock"]) {
      expect((await f.handle(path, "{}")).status, path).toBe(404);
    }
    expect((await f.get(`/workflows/runs/${randomUUID()}`)).status).toBe(404);
  });
});
