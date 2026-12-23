import { afterEach, describe, expect, it } from "bun:test";
import { WORKFLOW_SCHEMA } from "@pdmux/core";

import { AppException } from "../common/app-exception";
import { Workflow, WorkflowVersion } from "./workflow.entity";
import { at, cleanFixtures, fixture, mcpOf, type Fixture } from "./workflow-http.fixture";

afterEach(cleanFixtures);

const document = (row: Record<string, unknown>): Record<string, unknown> => ({
  schema: WORKFLOW_SCHEMA, name: "Round", inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at },
    { id: "find", type: "issue.find", config: { connection: "github", projects: [{ project: "acme/app", base: "main", ...row }] }, position: at },
  ],
  edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
});
const UNCHECKED = [{ land: "base" }, { land: "base", check: "" }, { land: "base", check: " \n " }];
const REFUSED = [{ code: "ISSUE_PROJECT_CHECK_REQUIRED", path: "nodes[1].config.projects[0].check" }];

/** The body each route takes a definition in. */
const SAVES: ReadonlyArray<[string, (definition: unknown) => string]> = [["/workflows", (definition) => JSON.stringify({ definition })], ["/workflows/import", (definition) => JSON.stringify(definition)]];

/** What a save was refused with: the problems an answer over HTTP or a tool's error lists. */
const issuesOf = (value: unknown): unknown => (value as { issues?: unknown } | undefined)?.issues;
async function refusal(work: Promise<unknown>): Promise<unknown> {
  const error = await work.then(() => null, (thrown: unknown) => thrown);
  if (!(error instanceof AppException)) throw new Error("It was not refused");
  return issuesOf(error.details);
}

describe("[TC-PDAUTO-753] no way of saving takes land base without a check", () => {
  const versions = (f: Fixture): Promise<number> => f.db.getRepository(WorkflowVersion).count();

  it("[TC-PDAUTO-753] the API and an import refuse it, and store nothing", async () => {
    const f = await fixture();
    for (const row of UNCHECKED) for (const [path, body] of SAVES) {
      const answer = await f.handle(path, body(document(row)));
      expect(answer.status, path).toBe(400);
      expect(issuesOf(((await answer.json()) as { error: { details: unknown } }).error.details), path).toMatchObject(REFUSED);
    }
    expect(await f.db.getRepository(Workflow).count()).toBe(0);
    for (const [path, body] of SAVES) expect((await f.handle(path, body(document({ land: "base", check: "make test" })))).status, path).toBe(201);
  });

  it("[TC-PDAUTO-753] a new version of a saved workflow is refused the same", async () => {
    const f = await fixture();
    const { id } = (await (await f.handle("/workflows", JSON.stringify({ definition: document({ check: "make test" }) }))).json()) as { id: string };
    const refused = await f.put(`/workflows/${id}`, JSON.stringify({ definition: document({ land: "base" }) }));
    expect(refused.status).toBe(400);
    expect(issuesOf(((await refused.json()) as { error: { details: unknown } }).error.details)).toMatchObject(REFUSED);
    expect(await versions(f)).toBe(1);
  });

  it("[TC-PDAUTO-753] so are the tools of an MCP key", async () => {
    const f = await fixture();
    const mcp = mcpOf(f, "admin");
    for (const row of UNCHECKED) expect(await refusal(mcp.workflowCreate({ definition: document(row) }))).toMatchObject(REFUSED);
    const made = (await mcp.workflowCreate({ definition: document({ check: "make test" }) })) as { workflow: { id: string } };
    expect(await refusal(mcp.workflowUpdate(made.workflow.id, { definition: document({ land: "base" }) }))).toMatchObject(REFUSED);
    expect(await versions(f)).toBe(1);
  });
});
