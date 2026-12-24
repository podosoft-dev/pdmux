import { beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { DataSource, type DataSourceOptions } from "typeorm";

import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { Host } from "../src/hosts/host.entity";
import { RUN_CONVERSATION, runHarnesses, STREAM, type RunHarness } from "../src/workflows/agent-run.fixture";
import { engineFlow, HOST, ORG, OWNER } from "../src/workflows/engine.fixture";
import { WorkflowCostMark } from "../src/workflows/workflow.entity";

/**
 * A job on a host (`agent.run`, a detached `host.exec`) that two connections write about at the same moment, on PostgreSQL: one end
 * heard twice, two steps that report one conversation, two steps that go on in one, a host that is removed. SQLite takes one transaction after another, so
 * nothing there shows that the rows and the conversation are locked.
 * Run by `bun run test:migrations` against its own PostgreSQL; it makes databases of its own.
 *
 * ⚠ EACH UNDER BOTH DEFAULTS OF THE SERVER. The product's connections ask for READ COMMITTED (`isolation-postgres.spec.ts`), and the
 * transactions name it: under a server whose default is stricter, who waited for a lock would otherwise read what was there before it waited,
 * or be refused.
 */
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this fixture only through bun run test:migrations: it needs the gate's throwaway PostgreSQL");
}
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
const DEFAULTS = ["read committed", "repeatable read"] as const;
const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
const migrated = `pdmux_job_locks_${randomUUID().replaceAll("-", "")}`;
/** The default isolation of the next test's database. */
let isolation: (typeof DEFAULTS)[number] = "read committed";

async function admin(...statements: string[]): Promise<void> {
  const source = await new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions).initialize();
  try {
    for (const statement of statements) await source.query(statement);
  } finally {
    await source.destroy();
  }
}

/** A database of its own for each test, as the product's migrations make it. */
async function database(): Promise<DataSource> {
  const name = `${migrated}_${randomUUID().slice(0, 8)}`;
  await admin(`CREATE DATABASE "${name}" TEMPLATE "${migrated}"`, `ALTER DATABASE "${name}" SET default_transaction_isolation = '${isolation}'`);
  return createAppDataSource({ ...base, database: name } as DataSourceOptions).initialize();
}

beforeAll(async () => {
  await admin(`CREATE DATABASE "${migrated}"`);
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: migrated }, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
});

const made = runHarnesses(database);
const by = { id: OWNER.id, name: OWNER.name, person: true };
const suite = (id = "work", over: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, detached: true, timeLimitMinutes: 60, report: true }, ...over });
const quick = (id = "work"): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, report: true } });
const claude = (id = "work", config: Json = {}, over: Json = {}): Json => ({ id, type: "agent.run", config: { prompt: `Do ${id}`, timeLimitMinutes: 60, ...(config.resume ? {} : { hostId: HOST }), ...config }, ...over });
const says = (total: number): string => `pdmux-report: ${JSON.stringify({ conversationId: RUN_CONVERSATION, totalCostUsd: total })}\n`;
const printed = (total: number): string => STREAM.replace(/"total_cost_usd":[\d.]+/, `"total_cost_usd":${total}`);
const endings = (h: RunHarness): Json[] => h.audits.filter((entry) => ["workflow.exec", "workflow.agent-run"].includes(entry.action)).map((entry) => entry.metadata as Json).filter((row) => "exitCode" in row);
const jobOf = async (h: RunHarness, runId: string, nodeId: string): Promise<string> => (await h.steps(runId)).get(nodeId)?.dispatchId ?? "";
/** Every job of `ended` ends with what it printed, and what their host says of that is not heard yet. */
const ending = (h: RunHarness, ended: Record<string, string>) => {
  for (const [id, stdout] of Object.entries(ended)) h.host.end(id, { stdout });
  return h.host.outbox.splice(0);
};

/**
 * From here on a step is written slowly: whoever else asks in that time is inside this transaction. ⚠ WITHOUT IT one connection is
 * mostly done before the other begins, and a missing lock shows once in a while only.
 */
const slowly = async (h: RunHarness): Promise<void> => {
  await h.versions().query(`CREATE FUNCTION slowly() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.1); RETURN NEW; END $$`);
  await h.versions().query(`CREATE TRIGGER slowly AFTER UPDATE ON "workflow_steps" FOR EACH ROW EXECUTE FUNCTION slowly()`);
};

/**
 * From here on the write that puts a job on its step stays inside its transaction until `go`. `reached` returns once it is there, so a
 * test acts on that state and not after a time, which a slow machine overruns.
 */
const heldWrite = async (h: RunHarness): Promise<{ reached(): Promise<void>; go(): Promise<void> }> => {
  await h.versions().query(`CREATE FUNCTION held() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(1); RETURN NEW; END $$`);
  await h.versions().query(`CREATE TRIGGER held AFTER UPDATE ON "workflow_steps" FOR EACH ROW WHEN (OLD."dispatchId" IS NULL AND NEW."dispatchId" IS NOT NULL) EXECUTE FUNCTION held()`);
  const keeper = h.versions().manager.connection.createQueryRunner();
  await keeper.query("SELECT pg_advisory_lock(1)");
  const waiter = `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 1 AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
  let gone: Promise<void> | null = null;
  const go = (): Promise<void> =>
    (gone ??= (async () => {
      clearTimeout(lastResort);
      await keeper.query("SELECT pg_advisory_unlock(1)");
      await keeper.release();
    })());
  // ⚠ NOT WHAT A PASSING TEST WAITS FOR. What writes to this step meanwhile waits for the held write, and `go` for it: after this
  // long the write goes through, so that the assertion says what went wrong and not only that the test ran out of time.
  const lastResort = setTimeout(() => void go(), 20_000);
  return {
    reached: async () => {
      for (let tries = 0; tries < 5_000; tries++) {
        if ((await h.versions().query(waiter)).length > 0) return;
        await Bun.sleep(2);
      }
      throw new Error("No job was written onto its step");
    },
    go,
  };
};

describe.each([...DEFAULTS])("two connections at once, with %s as the server's default", (level) => {
  const at = (): void => { isolation = level; };

  it.each([
    ["a detached command", suite(), says(3)],
    ["an agent.run", claude(), printed(3)],
  ])("[TC-PDAUTO-587] one end of %s that both hear is written, counted and audited once, and its place goes back once", async (_name, node, stdout) => {
    at();
    for (const given of [false, true]) {
      const h = await made();
      const { runId } = await h.start(engineFlow([node], [["start", "work"]]));
      await h.hear();
      const id = await jobOf(h, runId, "work");
      if (given) {
        // Its stop could not be confirmed and its step is over: the place is all that still waits for the end.
        h.host.ability = "away";
        await h.engine.cancel(await h.run(runId), by);
        await h.drain();
        h.host.comeBack();
      }
      const [state] = ending(h, { [id]: stdout });
      await slowly(h);
      await Promise.all([h.engine.agentRuns.take(HOST, state!), h.engine.agentRuns.take(HOST, state!)]);
      await h.hear();
      expect(endings(h), String(given)).toHaveLength(1);
      expect((await h.steps(runId)).get("work"), String(given)).toMatchObject({ status: given ? "cancelled" : "succeeded", output: { exitCode: 0, costUsd: 3 } });
      expect(await h.versions().manager.getRepository(WorkflowCostMark).find()).toMatchObject([{ totalCostUsd: 3 }]);
      expect(await h.engine["deps"].slots.ofKind("job")).toHaveLength(0);
    }
  });

  // ⚠ BOTH KINDS: a job's end is written inside the transaction that gives its place back, an ordinary command's answer in one of its own.
  it.each([
    ["detached commands", suite, async (h: RunHarness, commandId: string, stdout: string) => h.engine.agentRuns.take(HOST, ending(h, { [commandId]: stdout })[0]!)],
    ["ordinary commands", quick, async (h: RunHarness, commandId: string, stdout: string) => h.engine.takeExecResult(HOST, { commandId, exitCode: 0, stdout, stderr: "", truncated: false, timedOut: false, code: null, message: "" })],
  ])("[TC-PDAUTO-587] two %s that report one conversation add together what it cost", async (_name, node, ends) => {
    at();
    const h = await made();
    const { runId } = await h.start(engineFlow([node("first"), node("left"), node("right")], [["start", "first"], ["first", "left"], ["first", "right"]]));
    await h.hear();
    await ends(h, await jobOf(h, runId, "first"), says(1));
    await h.hear();
    const [left, right] = [await jobOf(h, runId, "left"), await jobOf(h, runId, "right")];
    await slowly(h);
    await Promise.all([ends(h, left, says(3)), ends(h, right, says(5))]);
    await h.hear();
    const steps = await h.steps(runId);
    const cost = ["first", "left", "right"].map((id) => Number(steps.get(id)?.output?.costUsd));
    expect(cost[1]! + cost[2]!, String(cost)).toBe(4);
    expect(await h.service.getRun(ORG, runId)).toMatchObject({ status: "succeeded", commandCostUsd: 5 });
    expect(await h.versions().manager.getRepository(WorkflowCostMark).find()).toMatchObject([{ totalCostUsd: 5 }]);
  });

  it("[TC-PDAUTO-588] of two steps that go on in one conversation exactly one starts", async () => {
    at();
    const h = await made();
    // With a retry: the one that is refused asks again later, and does not end the run the other works in.
    const retry = { retry: { attempts: 3, delayMs: 5_000 } };
    const { runId } = await h.start(engineFlow([claude("plan"), claude("left", { resume: "plan" }, retry), claude("right", { resume: "plan" }, retry)], [["start", "plan"], ["plan", "left"], ["plan", "right"]]));
    await h.hear();
    const [state] = ending(h, { [await jobOf(h, runId, "plan")]: printed(1) });
    await h.engine.agentRuns.take(HOST, state!);
    // Both have their place on the host before either writes its job down.
    const { slots } = h.engine["deps"];
    const claim = slots.claimOne.bind(slots);
    const both = Promise.withResolvers<void>();
    let here = 0;
    slots.claimOne = async (...asked) => {
      const place = await claim(...asked);
      if (++here === 2) both.resolve();
      await Promise.race([both.promise, Bun.sleep(5_000)]);
      return place;
    };
    await slowly(h);
    await h.rush();
    expect(here).toBe(2);
    expect(h.host.starts).toHaveLength(2);
    const steps = await h.steps(runId);
    expect([steps.get("left"), steps.get("right")].filter((step) => step?.code === "AGENT_RUN_CONVERSATION_BUSY")).toHaveLength(1);
  });

  it.each([
    ["an agent.run", claude(), "AGENT_RUN_HOST_REMOVED"],
    ["a detached command", suite(), "EXEC_NOT_SENT"],
  ])("[TC-PDAUTO-619] %s whose host another server removes as its job is written down ends at once, and says why", async (_name, node, code) => {
    at();
    const h = await made();
    const hosts = h.versions().manager.getRepository(Host);
    await hosts.insert({ id: HOST, organizationId: ORG, label: "build-1" });
    const { deps } = h.engine as unknown as { deps: { hosts: object; slots: { claimOne(...asked: unknown[]): Promise<string | null> } } };
    Object.assign(deps.hosts, { getById: (id: string) => hosts.findOne({ where: { id } }) });
    const claim = deps.slots.claimOne.bind(deps.slots);
    let removed: Promise<void> | null = null;
    deps.slots.claimOne = async (...asked) => {
      const place = await claim(...asked);
      const write = await heldWrite(h);
      removed = (async () => {
        try {
          // The job is being written down, and nobody else sees that yet.
          await write.reached();
          await hosts.delete({ id: HOST });
          h.host.ability = "away";
          await h.engine.noteHostEvent({ type: "host.removed", hostId: HOST });
          expect(await h.engine["deps"].slots.ofKind("job"), "its place is the step's to give back").toHaveLength(1);
        } finally {
          await write.go();
        }
      })();
      return place;
    };
    const { runId } = await h.start(engineFlow([node], [["start", "work"]]));
    await removed;
    await h.hear();
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "failed", code, message: expect.stringContaining("The host was removed before") });
    expect(h.host.starts).toHaveLength(0);
    expect(await h.engine["deps"].slots.ofKind("job")).toHaveLength(0);
  });

  it("[TC-PDAUTO-619] a removal that two servers hear of at once ends the step of a job there once, and is refused to neither", async () => {
    at();
    const h = await made();
    const { runId } = await h.start(engineFlow([claude()], [["start", "work"]]));
    await h.hear();
    h.host.ability = "away";
    // The step is woken afterwards: a wake is the engine's write, not the removal's.
    const { deps } = h.engine.agentRuns as unknown as { deps: { wake(stepId: string): Promise<void> } };
    const { wake } = deps;
    const woken: string[] = [];
    deps.wake = async (stepId) => void woken.push(stepId);
    await slowly(h);
    await Promise.all([h.engine.agentRuns.removed(HOST), h.engine.agentRuns.removed(HOST)]);
    await wake(woken[0]!);
    await h.hear();
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "needs-attention", code: "JOB_STOP_UNCONFIRMED", message: expect.stringContaining("the host was removed") });
    expect(await h.engine["deps"].slots.ofKind("job")).toHaveLength(0);
  });
});

describe.each([...DEFAULTS])("an answer that another server writes as its step is given up, with %s as the server's default", (level) => {
  const issue = { number: 5, title: "Issue 5", body: "", html_url: "https://github.com/acme/app/issues/5", state: "open", user: { login: "octo" }, labels: [], assignees: [], created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" };
  const tracker = {
    connections: { resolve: async () => ({ id: randomUUID(), name: "tracker", kind: "github", methods: ["GET"], headers: {}, internal: false, deployment: null, target: { origin: "https://api.github.com", basePath: "" } }) },
    http: async () => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(issue)), truncated: false, address: "203.0.113.1" }),
  };
  type Write = (where: Json, patch: Json) => Promise<unknown>;

  it.each([
    ["a tracker", { id: "work", type: "issue.get", config: { connection: "tracker", issue: "acme/app#5", comments: 0 }, timeoutMs: 5_000 }, { key: "acme/app#5" }],
    ["a person", { id: "work", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] }, timeoutMs: 60_000 }, { decision: "go" }],
  ])("[TC-PDAUTO-620] of %s is what the step ends with, and not that its time was over", async (_name, node, output) => {
    isolation = level;
    const h = await made();
    Object.assign(h.engine["deps"], tracker);
    const steps = h.engine["deps"].repos.steps as unknown as { update: Write };
    const update = steps.update.bind(steps);
    // The answer is kept back until the step is given up.
    let answer: (() => Promise<unknown>) | null = null;
    steps.update = async (where, patch) => {
      const said = patch.output as Json | undefined;
      if (said?.request === undefined || said.result === undefined || answer) return update(where, patch);
      return new Promise((resolve) => { answer = async () => resolve(await update(where, { ...patch, updatedAt: new Date(h.clock.now += 1) })); });
    };
    const { runId } = await h.start(engineFlow([node], [["start", "work"]]));
    const waits = (await h.steps(runId)).get("work")!;
    expect(waits.status).toBe("waiting");
    if (node.type === "approval") answer = () => h.engine.decide(waits, "go", by);
    for (let tries = 0; tries < 500 && !answer; tries++) await Bun.sleep(2);
    let came: Promise<unknown> | null = null;
    const kept = steps.update;
    steps.update = async (where, patch) => {
      if (patch.status === "failed" && !came) {
        came = answer!();
        // It is being written, and nobody else sees that yet.
        await Bun.sleep(40);
      }
      return kept(where, patch);
    };
    await slowly(h);
    h.clock.now = waits.deadlineAt!.getTime() + 60_000;
    await h.engine.sweep();
    await h.drain();
    expect(came).not.toBeNull();
    await came;
    await h.later(6 * 60_000);
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "succeeded", code: null, output });
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});
