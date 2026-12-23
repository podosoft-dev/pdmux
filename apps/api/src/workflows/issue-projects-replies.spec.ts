import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { FakeComments } from "../issue-trackers/comments.fixture";
import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, type IssueHarness, type Json } from "./issue-flow.fixture";
import { Repositories } from "./issue-projects.fixture";

/** `issue.find` over a list of repositories (`projects`) with `reopen`: replies come first, and new work still gets its share of the time. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const A = "acme/a", B = "acme/b", C = "acme/c";
const STAGES = [{ id: "waiting", github: { state: "open" } }, { id: "review", github: { state: "closed" } }];

/** A workflow over three repositories that did one issue in A, which now waits for an answer. `slow`: how long a request takes. */
async function bench(): Promise<{ h: IssueHarness; repos: Repositories; said: FakeComments; slow: { ms: number }; run: () => Promise<{ status?: string; output: Json }> }> {
  const h = await issueHarness();
  const repos = new Repositories(h);
  const said = new FakeComments();
  const slow = { ms: 0 };
  const github = h.github.answer.bind(h.github);
  h.github.answer = (sent) => {
    h.clock.now += slow.ms;
    return said.github(sent.method, sent.path, sent.query) ?? github(sent);
  };
  const waits = repos.add(A, 1);
  for (const name of [B, C]) repos.of(name);
  const config = { connection: "github", projects: [A, B, C].map((project) => ({ project, base: "main" })), stage: ["waiting"], reopen: { stages: ["review"], quietMinutes: 1 }, skip: { held: "any", maxAttempts: 5 } };
  const { id } = await h.service.create(ORG, OWNER, definition([{ id: "find", type: "issue.find", config, timeoutMs: 30_000 }], [["start", "find"]], { issues: { stages: STAGES } }));
  const run = async (): Promise<{ status?: string; output: Json }> => {
    h.clock.now += 1_000;
    const step = await h.step(await h.start(id), "find");
    return { status: step?.status, output: (step?.output ?? {}) as Json };
  };
  expect((await run()).output.key).toBe(`${A}#1`);
  waits.closed = true;
  h.clock.now += 5 * MIN;
  h.github.sent.length = 0;
  return { h, repos, said, slow, run };
}

describe("[TC-PDAUTO-786] looking for replies leaves time for new issues", () => {
  it("[TC-PDAUTO-786] a slow round of replies does not keep a new issue from being found, run after run", async () => {
    const { repos, slow, run } = await bench();
    repos.add(B, 1);
    repos.add(C, 1);
    // The requests of one round of replies take the whole of the step's time.
    slow.ms = 60_000;
    const found = [(await run()).output, (await run()).output];
    expect(found.map(({ key }) => key).sort()).toEqual([`${B}#1`, `${C}#1`]);
    for (const output of found) expect(output).not.toHaveProperty("projectErrors");
  });

  it("[TC-PDAUTO-786] a reply that is found late in its share is still taken with all of the step's time", async () => {
    const { h, repos, said, slow, run } = await bench();
    repos.add(B, 1);
    said.say(`${A}#1`, { id: "reader" }, h.clock.now - 2 * MIN);
    // Quick enough to come to the reply, and too slow to be done with it within the share.
    slow.ms = 24_000;
    expect((await run()).output).toMatchObject({ key: `${A}#1`, reopened: true });
  });

  it("[TC-PDAUTO-786] a reply that no share was long enough for has its turn as the round goes on", async () => {
    const { h, repos, said, slow, run } = await bench();
    for (const name of [B, C]) repos.add(name, 1);
    said.say(`${A}#1`, { id: "reader" }, h.clock.now - 2 * MIN);
    slow.ms = 32_000;
    const found = [(await run()).output, (await run()).output];
    expect(found.map(({ key, reopened }) => [key, reopened])).toEqual([[`${B}#1`, undefined], [`${A}#1`, true]]);
  });

  it("[TC-PDAUTO-786] a step whose time is up in both rounds still says what it did not look at", async () => {
    const { slow, run } = await bench();
    slow.ms = 170_000;
    const { status, output } = await run();
    expect([status, output]).toEqual(["succeeded", { found: false, lastProject: B, projectsNotLooked: 2 }]);
  });
});
