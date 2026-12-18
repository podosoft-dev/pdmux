import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { closeEngines, dropSchema, engineFixture, holding, ORG, OWNER } from "./run-places.fixture";

setDefaultTimeout(20_000);
afterEach(closeEngines);
afterAll(dropSchema);

const SHARED = { concurrency: { group: "release", mode: "shared" } };
const ALONE = { concurrency: { group: "release", mode: "exclusive" } };

/** Starts a run by hand and lets the queue settle. */
async function go(h: Awaited<ReturnType<typeof engineFixture>>, workflowId: string): Promise<string> {
  h.clock.now += 1_000;
  const run = await h.service.runManual(ORG, workflowId, OWNER, {});
  await h.drain();
  return run.id;
}
const made = async (h: Awaited<ReturnType<typeof engineFixture>>, definition: unknown): Promise<string> => (await h.service.create(ORG, OWNER, definition)).id;

describe("why a queued run waits", () => {
  it("[TC-PDAUTO-273] a run held back by its owner's limit says so, in the read and in the lists, with the limit and the open count", async () => {
    const h = await engineFixture();
    const plain = await made(h, holding("Plain"));
    for (let n = 0; n < 5; n++) await go(h, plain);
    const late = await go(h, plain);
    expect((await h.run(late)).status).toBe("queued");
    const expected = { code: "OWNER_LIMIT", limit: 5, open: 5 } as const;
    expect((await h.service.getRun(ORG, late)).queueReason).toEqual(expected);
    expect((await h.service.listRuns(ORG, {})).find((run) => run.id === late)?.queueReason).toEqual(expected);
    expect((await h.service.listRunsPage(ORG, {})).runs.find((run) => run.id === late)?.queueReason).toEqual(expected);
    // The five that run have no reason to give.
    expect((await h.service.listRuns(ORG, { status: "running" })).every((run) => run.queueReason === undefined)).toBe(true);
  });

  it("[TC-PDAUTO-274] a run held back by its workflow's maxRuns says so with that limit and the open count", async () => {
    const h = await engineFixture();
    const one = await made(h, holding("One at a time", { concurrency: { maxRuns: 2 } }));
    await go(h, one);
    await go(h, one);
    const late = await go(h, one);
    expect((await h.run(late)).status).toBe("queued");
    expect((await h.service.getRun(ORG, late)).queueReason).toEqual({ code: "WORKFLOW_LIMIT", limit: 2, open: 2 });
  });

  it("[TC-PDAUTO-275] a run queued while the workflow feature is off says the feature is off", async () => {
    let on = true;
    const h = await engineFixture(undefined, { flags: { workflows: async () => on, automation: async () => true } });
    const id = await made(h, holding("Plain"));
    on = false;
    const late = await go(h, id);
    expect((await h.run(late)).status).toBe("queued");
    expect((await h.service.getRun(ORG, late)).queueReason).toEqual({ code: "WORKFLOWS_OFF" });
    // Back on, the run starts and the reason goes.
    on = true;
    await h.engine.sweep();
    await h.drain();
    expect((await h.service.getRun(ORG, late)).queueReason).toBeUndefined();
  });

  it("[TC-PDAUTO-276] a run in its lock group's line keeps only the lock wait and gets no other reason", async () => {
    const h = await engineFixture();
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    const waits = await go(h, await made(h, holding("Issue", SHARED)));
    // The owner's limit is reached too, which would be a reason of its own for a run outside the line.
    const plain = await made(h, holding("Plain"));
    for (let n = 0; n < 4; n++) await go(h, plain);
    expect((await h.run(waits)).lockWaiting).toBe(true);
    const view = await h.service.getRun(ORG, waits);
    expect(view.queueReason).toBeUndefined();
    expect(view.group).toMatchObject({ state: "waiting" });
    expect(deploy).toBeTruthy();
  });

  it("[TC-PDAUTO-277] a run that got its place keeps no reason", async () => {
    const h = await engineFixture();
    const plain = await made(h, holding("Plain"));
    const runs: string[] = [];
    for (let n = 0; n < 5; n++) runs.push(await go(h, plain));
    const late = await go(h, plain);
    expect((await h.service.getRun(ORG, late)).queueReason).toMatchObject({ code: "OWNER_LIMIT" });
    await h.choose(runs[0]!, "ok");
    await h.drain();
    const started = await h.service.getRun(ORG, late);
    expect(started.status).toBe("running");
    expect(started.queueReason).toBeUndefined();
  });
});
