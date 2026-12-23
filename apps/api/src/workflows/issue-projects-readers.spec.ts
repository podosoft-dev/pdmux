import { afterAll, afterEach, expect, it, setDefaultTimeout } from "bun:test";

import { closeHarnesses, definition, dropSchema, issueHarness, ORG, OWNER } from "./issue-flow.fixture";
import { Repositories } from "./issue-projects.fixture";
import { runForReadKey, runForSharedReader } from "./run-redaction";

/** Who reads what an `issue.find` over several repositories says of them: the same people who read which issue it found. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

it("[TC-PDAUTO-787] the repositories, their checks and what failed go where the issue's own name goes, and nowhere else", async () => {
  const h = await issueHarness();
  const repos = new Repositories(h);
  repos.add("acme/b", 1);
  const projects = [{ project: "acme/a", base: "main" }, { project: "acme/b", base: "main", check: "make verify" }];
  const { id } = await h.service.create(ORG, OWNER, definition([{ id: "find", type: "issue.find", config: { connection: "github", projects } }], [["start", "find"]]));
  const run = await h.service.getRun(ORG, await h.start(id));
  const said = { key: "acme/b#1", title: "Issue 1", lastProject: "acme/b", projectErrors: [{ project: "acme/a" }], repository: { project: "acme/b", check: "make verify" } };
  const found = (read: typeof run) => read.steps.find(({ nodeId }) => nodeId === "find")?.output;
  expect(found(run)).toMatchObject(said);
  // A member of the team reads the issue, and the workflow with its commands.
  expect(found(runForSharedReader(run))).toMatchObject(said);
  expect(found(runForReadKey(run))).toBeNull();
});
