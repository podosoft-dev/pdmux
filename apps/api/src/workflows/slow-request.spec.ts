/** A request that takes long holds back nothing but its own step, and nothing that happens meanwhile sends it twice. */
import { afterEach, describe, expect, it } from "bun:test";

import type { EgressRequest, EgressResponse } from "../http-connections/http-egress";
import { cleanEngineRuns, flow, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { BUILD, saveFlow } from "./issue-save.fixture";
import { FLOW_STEP_JOB } from "./workflow-engine";

afterEach(cleanEngineRuns);

const MIN = 60_000;
const request = (id: string, path: string, method = "GET"): Json => ({ id, type: "http.request", config: { connection: "api", method, path }, timeoutMs: 2 * MIN });
const download: Json = { id: "slow", type: "issue.get", config: { connection: "jira", issue: "OPS-1", comments: 0, hostId: BUILD, save: { folder: "work/one", attachments: true } } };
const ALONE = { concurrency: { group: "release", mode: "exclusive" } };

/** An engine whose requests to a path with `slow` in it stay open until the test answers them. */
async function slowServer() {
  const open: Array<() => void> = [];
  const asked: string[] = [];
  const answer = (type: string, body: string): EgressResponse => ({ status: 200, headers: { "content-type": type }, body: Buffer.from(body), truncated: false, address: "203.0.113.1" });
  const e: EngineRun = await saveFlow({
    connections: {
      resolve: async (_organizationId, name) => ({
        id: name, name, kind: name === "jira" ? "jira" : "http", deployment: "cloud", siteUrl: null, methods: ["GET", "POST", "PUT"], headers: {}, internal: false,
        target: { origin: name === "jira" ? "https://acme.atlassian.net" : "https://api.example.test", basePath: "" },
      }) as never,
    },
    http: async ({ method, url }: EgressRequest) => {
      const path = url.pathname;
      if (path.endsWith("/issue/OPS-1")) {
        const attachment = [{ id: "1", filename: "log.txt", size: 5, mimeType: "text/plain", content: "https://acme.atlassian.net/rest/api/3/attachment/content/slow" }];
        return answer("application/json", JSON.stringify({ id: "1", key: "OPS-1", fields: { summary: "Title", description: null, labels: [], status: { name: "To Do" }, attachment } }));
      }
      // Whose the connection is: a read beside the issue's, not one of the requests counted here.
      if (path.endsWith("/myself")) return answer("application/json", JSON.stringify({ accountId: "robot" }));
      asked.push(`${method} ${path}`);
      if (path.includes("slow")) await new Promise<void>((resolve) => open.push(resolve));
      return answer(path.includes("attachment") ? "text/plain" : "application/json", path.includes("attachment") ? "a log" : "{}");
    },
  });
  e.held = true;
  /** Runs what is due until `done` says so; a job that waits for the slow answer would never let it. */
  const until = async (done: () => Promise<boolean>): Promise<void> => {
    for (let tries = 0; tries < 500; tries++) {
      await e.settle();
      if (await done()) return;
      await Bun.sleep(2);
    }
    throw new Error("It never came to that");
  };
  return {
    e, open, asked, until,
    ended: (runId: string) => until(async () => (await e.run(runId)).status === "succeeded"),
    /** Saved and asked to start, with no job run yet. */
    async queued(raw: Json): Promise<string> {
      const workflow = await e.service.create(ORG, OWNER, raw);
      return (await e.service.runManual(ORG, workflow.id, OWNER, {})).id;
    },
    answerAll() {
      for (const resolve of open.splice(0)) resolve();
    },
  };
}

describe("a step whose request takes long", () => {
  for (const [what, slow] of [["a request of two minutes", request("slow", "/slow")], ["the download of an issue's file", download]] as const) {
    it(`[TC-PDAUTO-446] ${what}: another run starts, sends its own request and ends while it is open`, async () => {
      const h = await slowServer();
      const held = await h.e.start(flow([slow], [["start", "slow"]]));
      await h.until(async () => h.open.length === 1);
      const other = await h.e.start(flow([request("quick", "/quick"), request("then", "/then")], [["start", "quick"], ["quick", "then"]]));
      await h.ended(other.id);
      expect([h.open.length, h.asked.slice(1)]).toEqual([1, ["GET /quick", "GET /then"]]);
      expect((await h.e.steps(held.id)).get("slow")).toMatchObject({ status: "waiting", wakeKind: "http" });
      h.answerAll();
      await h.ended(held.id);
    });
  }

  it("[TC-PDAUTO-447] is sent once, however often and by however many servers its step is looked at", async () => {
    for (const slow of [request("slow", "/slow", "POST"), download]) {
      const h = await slowServer();
      const two = [h.e.engine, h.e.beside()];
      h.e.lost.job = FLOW_STEP_JOB;
      const { id } = await h.e.start(flow([slow, request("then", "/then", "POST")], [["start", "slow"], ["slow", "then"]]));
      h.e.lost.job = null;
      const stepId = (await h.e.steps(id)).get("slow")?.id;
      expect((await h.e.steps(id)).get("slow")).toMatchObject({ status: "queued" });
      await Promise.all([...two, ...two].map((engine) => engine.step({ stepId })));
      await h.until(async () => h.open.length > 0);
      // And again while it is open, beside the minute's sweep of both.
      await Promise.all([...two.map((engine) => engine.step({ stepId })), ...two.map((engine) => engine.sweep())]);
      h.e.clock.now += MIN;
      for (const engine of two) await engine.sweep();
      await h.until(async () => true);
      expect([h.open.length, h.asked.length]).toEqual([1, 1]);
      h.answerAll();
      await h.until(async () => ((await h.e.steps(id)).get("slow")?.output as Json | undefined)?.result !== undefined || (await h.e.run(id)).status === "succeeded");
      await Promise.all([...two, ...two].map((engine) => engine.step({ stepId })));
      await h.ended(id);
      expect(h.asked.slice(1)).toEqual(["POST /then"]);
    }
  });

  it("[TC-PDAUTO-447] two runs of one exclusive lock group, started at once on two servers, never have a request open together", async () => {
    const h = await slowServer();
    const two = [h.e.engine, h.e.beside()];
    const runs = [await h.queued(flow([request("slow", "/slow")], [["start", "slow"]], ALONE)), await h.queued(flow([request("slow", "/slow")], [["start", "slow"]], ALONE))];
    await Promise.all(runs.flatMap((runId) => two.map((engine) => engine.start({ runId }))));
    await h.until(async () => h.open.length > 0);
    const statuses = async () => (await Promise.all(runs.map(async (id) => (await h.e.run(id)).status))).sort();
    expect([h.open.length, h.asked.length, await statuses()]).toEqual([1, 1, ["queued", "running"]]);
    h.answerAll();
    await h.until(async () => h.open.length > 0);
    expect([h.open.length, h.asked.length, await statuses()]).toEqual([1, 2, ["running", "succeeded"]]);
    h.answerAll();
    for (const id of runs) await h.ended(id);
    expect(h.asked).toHaveLength(2);
  });

  it("[TC-PDAUTO-447] a cancel and a pause meanwhile hold: the answer that comes later starts nothing after it", async () => {
    const h = await slowServer();
    const after = (): Json => flow([request("slow", "/slow"), request("then", "/then")], [["start", "slow"], ["slow", "then"]]);
    const cancelled = await h.e.start(after());
    const paused = await h.e.start(after());
    await h.until(async () => h.open.length === 2);
    await h.e.service.cancelRun(ORG, cancelled.id, OWNER);
    await h.e.service.pauseRun(ORG, paused.id, OWNER, (await h.e.run(paused.id)).revision);
    h.answerAll();
    await h.until(async () => (await h.e.steps(paused.id)).get("slow")?.status === "succeeded");
    await h.until(async () => true);
    expect([(await h.e.run(cancelled.id)).status, (await h.e.run(paused.id)).status, h.asked]).toEqual(["cancelled", "paused", ["GET /slow", "GET /slow"]]);
    await h.e.service.resumeRun(ORG, paused.id, OWNER, (await h.e.run(paused.id)).revision);
    await h.ended(paused.id);
    expect(h.asked.slice(2)).toEqual(["GET /then"]);
    expect((await h.e.steps(cancelled.id)).get("slow")?.status).toBe("cancelled");
  });
});
