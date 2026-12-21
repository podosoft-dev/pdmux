import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { JobQueue } from "@podosoft/podokit-runtime";
import type { QueryRunner } from "typeorm";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { NotifyTelegramButtons1792300000000 } from "../migrations/1792300000000-NotifyTelegramButtons";
import { NotifyActionLocales1792400000000 } from "../migrations/1792400000000-NotifyActionLocales";
import { waitingSqlite } from "../database/sqlite-wait";
import { NotifyChannelError } from "./notifier";
import type { Outgoing, TargetChannel, TargetSettings } from "./notify-channels";
import {
  DELIVERY_ATTEMPTS,
  DELIVER_JOB,
  NotifyService,
  STALE_DELIVERY_MS,
  eventMatches,
  refuseAction,
  type AuditNote,
  type NotifyActionHandler,
} from "./notify-service";

type Sent = { outgoing: Outgoing; settings: TargetSettings };

function recordingChannel(sent: Sent[], fail?: () => Error | undefined): TargetChannel {
  return {
    fields: [
      { key: "room", kind: "text", required: true, maxLength: 64 },
      { key: "token", kind: "secret", required: true, maxLength: 64 },
    ],
    send: async (outgoing, settings) => {
      const error = fail?.();
      if (error) throw error;
      sent.push({ outgoing, settings });
    },
  };
}

async function migrate(sql: SQL): Promise<void> {
  const runner = {
    connection: { options: { type: "better-sqlite3" } },
    query: (text: string) => sql.unsafe(text),
  } as unknown as QueryRunner;
  await new InitNotifyTargets1792200000000().up(runner);
  await new NotifyTelegramButtons1792300000000().up(runner);
  await new NotifyActionLocales1792400000000().up(runner);
}

type Enqueued = { name: string; payload: unknown; options: unknown };

function fakeJobs(enqueued: Enqueued[]): JobQueue {
  return {
    enqueue: async (name: string, payload: unknown, options: unknown) => {
      enqueued.push({ name, payload, options });
      return { id: `${name}:${enqueued.length}`, name };
    },
  } as unknown as JobQueue;
}

let sql: SQL;
let now: number;
let sent: Sent[];
let failure: (() => Error | undefined) | undefined;
let audits: AuditNote[];
let handlers: Map<string, NotifyActionHandler>;

function service(options: { jobs?: JobQueue; sql?: SQL } = {}): NotifyService {
  // Webhook and telegram are real channels; tests use "webhook" as the type a
  // target is stored with and swap its implementation for a recording one.
  return new NotifyService({
    sql: options.sql ?? sql,
    provider: "sqlite",
    jobs: () => options.jobs ?? null,
    env: { NOTIFY_LINK_ORIGIN: "https://app.example.com" },
    logger: { warn: () => {} },
    audit: (note) => audits.push(note),
    now: () => now,
    channels: { webhook: recordingChannel(sent, () => failure?.()) },
    actionHandlers: handlers,
    timeoutMs: 200,
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeEach(async () => {
  sql = new SQL(":memory:", { adapter: "sqlite" });
  await migrate(sql);
  now = Date.parse("2026-12-09T00:00:00.000Z");
  sent = [];
  failure = undefined;
  audits = [];
  handlers = new Map();
});

afterEach(async () => {
  await sql.close();
});

describe("event patterns", () => {
  test("match whole names, with * spanning any run of characters", () => {
    expect(eventMatches("*", "order.failed")).toBe(true);
    expect(eventMatches("order.*", "order.failed")).toBe(true);
    expect(eventMatches("order.*", "orders.failed")).toBe(false);
    expect(eventMatches("*.failed", "job.export.failed")).toBe(true);
    expect(eventMatches("order.failed", "order.failed.twice")).toBe(false);
    // The dot is literal, not "any character".
    expect(eventMatches("order.failed", "orderxfailed")).toBe(false);
  });
});

describe("targets", () => {
  test("store secrets encrypted and report only that they are set", async () => {
    const notifier = service();
    const target = await notifier.createTarget(
      { name: "Ops", channel: "webhook", settings: { url: "https://203.0.113.10/hook", signingSecret: "s3cret" } },
      "admin-1",
    );
    expect(target.secrets).toEqual({ url: true, signingSecret: true });
    expect(JSON.stringify(target)).not.toContain("s3cret");
    const [row] = await sql<{ secrets: string }[]>`SELECT "secrets" FROM "notify_targets"`;
    expect(row?.secrets).not.toContain("s3cret");
    expect(row?.secrets).not.toContain("203.0.113.10");
    expect(audits.map((note) => note.action)).toEqual(["notifier.target.create"]);
    expect(JSON.stringify(audits)).not.toContain("s3cret");
  });

  test("keep a secret that an update leaves out and refuse removing a required one", async () => {
    const notifier = service();
    const target = await notifier.createTarget(
      { name: "Ops", channel: "webhook", settings: { url: "https://203.0.113.10/hook", signingSecret: "one" } },
      null,
    );
    const renamed = await notifier.updateTarget(target.id, { name: "Operators", settings: { signingSecret: null } }, null);
    expect(renamed.name).toBe("Operators");
    expect(renamed.secrets).toEqual({ url: true, signingSecret: false });
    await expect(notifier.updateTarget(target.id, { settings: { url: null } }, null)).rejects.toThrow("url is required");
    await expect(notifier.updateTarget(target.id, { channel: "slack" }, null)).rejects.toThrow("cannot change");
  });

  test("refuse unknown channels, unknown settings and duplicate names", async () => {
    const notifier = service();
    await expect(notifier.createTarget({ name: "x", channel: "fax" }, null)).rejects.toThrow("unknown channel");
    await expect(notifier.createTarget({ name: "x", channel: "webhook", settings: { url: "https://203.0.113.10", extra: "1" } }, null))
      .rejects.toThrow("unknown setting extra");
    await notifier.createTarget({ name: "x", channel: "webhook", settings: { url: "https://203.0.113.10" } }, null);
    await expect(notifier.createTarget({ name: "x", channel: "webhook", settings: { url: "https://203.0.113.11" } }, null))
      .rejects.toMatchObject({ code: "TARGET_NAME_TAKEN" });
  });

  test("removing a target removes its rules", async () => {
    const notifier = service();
    const target = await notifier.createTarget({ name: "x", channel: "webhook", settings: { url: "https://203.0.113.10" } }, null);
    await notifier.createRule({ event: "*", targetId: target.id }, null);
    await notifier.deleteTarget(target.id, null);
    expect(await notifier.listRules()).toEqual([]);
  });
});

async function targetWithRule(notifier: NotifyService, name: string, rule: Parameters<NotifyService["createRule"]>[0]): Promise<string> {
  const target = await notifier.createTarget(
    { name, channel: "webhook", settings: { url: "https://203.0.113.10/hook" } },
    null,
  );
  await notifier.createRule({ ...rule, targetId: target.id }, null);
  return target.id;
}

describe("sending", () => {
  test("routes by event pattern and minimum severity, and delivers at once without a queue", async () => {
    const notifier = service();
    await targetWithRule(notifier, "orders", { event: "order.*" });
    await targetWithRule(notifier, "pager", { event: "*", minSeverity: "critical" });

    const info = await notifier.notify({ event: "order.failed", title: "Order failed", message: "Order 42 failed" });
    await settle();
    expect(info.deliveryIds).toHaveLength(1);
    expect(sent.map((entry) => entry.outgoing.title)).toEqual(["Order failed"]);

    now += 1_000;
    const critical = await notifier.notify({ event: "disk.full", severity: "critical", title: "Disk full", message: "95%" });
    await settle();
    expect(critical.deliveryIds).toHaveLength(1);
    expect(sent).toHaveLength(2);

    const deliveries = await notifier.listDeliveries();
    expect(deliveries.map((entry) => [entry.targetName, entry.status, entry.attempts])).toEqual([
      ["pager", "sent", 1],
      ["orders", "sent", 1],
    ]);
    // The message is not kept once delivered.
    const rows = await sql<{ payload: string | null }[]>`SELECT "payload" FROM "notify_deliveries"`;
    expect(rows.every((row) => row.payload === null)).toBe(true);
  });

  test("sends only to named targets when targets are given", async () => {
    const notifier = service();
    await targetWithRule(notifier, "orders", { event: "*" });
    await targetWithRule(notifier, "other", { event: "*" });
    const outcome = await notifier.notify({ event: "x", title: "t", message: "m", targets: ["other"] });
    await settle();
    expect(outcome.deliveryIds).toHaveLength(1);
    expect((await notifier.listDeliveries())[0]?.targetName).toBe("other");
  });

  test("throttles a repeated dedupe key per target within the rule's window", async () => {
    const notifier = service();
    await targetWithRule(notifier, "orders", { event: "*", throttleSeconds: 60 });
    expect((await notifier.notify({ event: "x", title: "t", message: "m", dedupeKey: "k" })).deliveryIds).toHaveLength(1);
    expect(await notifier.notify({ event: "x", title: "t", message: "m", dedupeKey: "k" })).toEqual({ deliveryIds: [], throttled: 1 });
    now += 61_000;
    expect((await notifier.notify({ event: "x", title: "t", message: "m", dedupeKey: "k" })).deliveryIds).toHaveLength(1);
  });

  test("refuses invalid requests", async () => {
    const notifier = service();
    await expect(notifier.notify({ event: "Bad Event", title: "t", message: "m" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(notifier.notify({ event: "x", title: "t", message: "m", url: "javascript:alert(1)" }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(notifier.notify({ event: "x", title: "t", message: "m", actions: [{ handler: "missing", label: "Go" }] }))
      .rejects.toThrow("no notification action handler named missing");
  });
});

describe("delivery through the queue", () => {
  test("queues with backoff and keeps retrying only retryable failures", async () => {
    const enqueued: Enqueued[] = [];
    const notifier = service({ jobs: fakeJobs(enqueued) });
    await targetWithRule(notifier, "orders", { event: "*" });
    const { deliveryIds: [id] } = await notifier.notify({ event: "x", title: "t", message: "m" });
    expect(enqueued).toEqual([{
      name: DELIVER_JOB,
      payload: { id },
      options: {
        attempts: DELIVERY_ATTEMPTS,
        backoff: { type: "exponential", delayMs: 5_000 },
        keepCompleted: 0,
        keepFailed: 0,
        deduplicationKey: `${DELIVER_JOB}:${id}`,
      },
    }]);

    failure = () => new NotifyChannelError("HTTP 503", { retryable: true });
    await expect(notifier.deliver(id as string)).rejects.toThrow("HTTP 503");
    let [delivery] = await notifier.listDeliveries();
    expect([delivery?.status, delivery?.attempts, delivery?.lastError]).toEqual(["queued", 1, "HTTP 503"]);

    failure = undefined;
    await notifier.deliver(id as string);
    [delivery] = await notifier.listDeliveries();
    expect([delivery?.status, delivery?.attempts, delivery?.lastError]).toEqual(["sent", 2, null]);
    // A duplicate job for a finished delivery does nothing.
    await notifier.deliver(id as string);
    expect(sent).toHaveLength(1);
  });

  test("is part of the SQLite transaction that awaits it", async () => {
    // As `Database` opens it.
    const database = waitingSqlite(sql);
    const enqueued: Enqueued[] = [];
    const notifier = service({ jobs: fakeJobs(enqueued), sql: database });
    await targetWithRule(notifier, "orders", { event: "*" });
    const send = (title: string, fails: boolean): Promise<string | undefined> => database.begin(async () => {
      const { deliveryIds: [id] } = await notifier.notify({ event: "x", title, message: "m" });
      if (fails) throw new Error("rolled back");
      return id;
    });
    const started = performance.now();
    await expect(send("gone", true)).rejects.toThrow("rolled back");
    const id = await send("stored", false);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect((await notifier.listDeliveries()).map((delivery) => [delivery.id, delivery.title])).toEqual([[id as string, "stored"]]);
    expect(enqueued).toHaveLength(2);
  });

  test("fails at once on a refused request and after the last attempt", async () => {
    const notifier = service({ jobs: fakeJobs([]) });
    await targetWithRule(notifier, "orders", { event: "*" });
    const { deliveryIds: [refused] } = await notifier.notify({ event: "x", title: "t", message: "m" });
    failure = () => new NotifyChannelError("HTTP 400: chat not found");
    await notifier.deliver(refused as string);
    expect((await notifier.listDeliveries())[0]).toMatchObject({ status: "failed", attempts: 1, lastError: "HTTP 400: chat not found" });

    const { deliveryIds: [retried] } = await notifier.notify({ event: "y", title: "t", message: "m" });
    failure = () => new NotifyChannelError("HTTP 502", { retryable: true });
    for (let attempt = 1; attempt < DELIVERY_ATTEMPTS; attempt += 1) {
      await expect(notifier.deliver(retried as string)).rejects.toThrow();
    }
    await notifier.deliver(retried as string);
    const last = (await notifier.listDeliveries()).find((entry) => entry.id === retried);
    expect(last).toMatchObject({ status: "failed", attempts: DELIVERY_ATTEMPTS, lastError: "HTTP 502" });
  });

  test("a network error is reported by its code, never its message", async () => {
    const notifier = service({ jobs: fakeJobs([]) });
    await targetWithRule(notifier, "orders", { event: "*" });
    const { deliveryIds: [id] } = await notifier.notify({ event: "x", title: "t", message: "m" });
    failure = () => Object.assign(new Error("connect ECONNREFUSED https://hooks.example/secret-token"), { code: "ECONNREFUSED" });
    await expect(notifier.deliver(id as string)).rejects.toThrow("ECONNREFUSED");
    const [delivery] = await notifier.listDeliveries();
    expect(delivery?.lastError).toBe("ECONNREFUSED");
  });

  describe("when the database refuses to store that a notification was sent", () => {
    /** The test database, which refuses that statement for as long as `refuses` says so. */
    function refusing(refuses: () => boolean): SQL {
      return new Proxy(sql, {
        apply: (target, thisArg, args: unknown[]) =>
          Array.isArray(args[0]) && args[0].join("?").includes('"sentAt" = ?') && refuses()
            ? Promise.reject(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }))
            : Reflect.apply(target, thisArg, args),
      });
    }

    test("stores it again and does not send twice", async () => {
      let refusals = 1;
      const notifier = service({ jobs: fakeJobs([]), sql: refusing(() => refusals-- > 0) });
      await targetWithRule(notifier, "orders", { event: "*" });
      const { deliveryIds: [id] } = await notifier.notify({ event: "x", title: "t", message: "m" });
      // The queue makes another attempt when this throws.
      await notifier.deliver(id as string).catch(() => notifier.deliver(id as string));
      for (let waited = 0; (await notifier.listDeliveries())[0]?.status !== "sent" && waited < 1_000; waited += 10) await Bun.sleep(10);
      expect(sent).toHaveLength(1);
      expect((await notifier.listDeliveries())[0]).toMatchObject({ status: "sent", attempts: 1, lastError: null });
    });

    test("ends the job meanwhile, and leaves the delivery alone until it is stored", async () => {
      let refuses = true;
      const notifier = service({ jobs: fakeJobs([]), sql: refusing(() => refuses) });
      await targetWithRule(notifier, "orders", { event: "*" });
      const { deliveryIds: [id] } = await notifier.notify({ event: "x", title: "t", message: "m" });
      const sentAt = new Date(now).toISOString();
      await notifier.deliver(id as string);
      expect((await notifier.listDeliveries())[0]?.status).toBe("queued");
      now += STALE_DELIVERY_MS + 1;
      await notifier.sweep();
      await notifier.deliver(id as string);
      refuses = false;
      for (let waited = 0; (await notifier.listDeliveries())[0]?.status !== "sent" && waited < 2_000; waited += 10) await Bun.sleep(10);
      expect((await notifier.listDeliveries())[0]).toMatchObject({ status: "sent", attempts: 1, sentAt });
      expect(sent).toHaveLength(1);
    });
  });

  test("a disabled or removed target fails the delivery instead of sending", async () => {
    const notifier = service({ jobs: fakeJobs([]) });
    const targetId = await targetWithRule(notifier, "orders", { event: "*" });
    const { deliveryIds: [id] } = await notifier.notify({ event: "x", title: "t", message: "m" });
    await notifier.updateTarget(targetId, { enabled: false }, null);
    await notifier.deliver(id as string);
    expect((await notifier.listDeliveries())[0]).toMatchObject({ status: "failed", lastError: "target disabled" });
    expect(sent).toEqual([]);
  });

  describe("when the database refuses one of several deliveries", () => {
    /** Two targets, and a table that refuses a second delivery until `accept` is called. */
    async function refusingTheSecond(notifier: NotifyService): Promise<() => Promise<unknown>> {
      await targetWithRule(notifier, "first", { event: "*" });
      await targetWithRule(notifier, "second", { event: "*" });
      await sql.unsafe(`
        CREATE TRIGGER "refuse_second" BEFORE INSERT ON "notify_deliveries"
        WHEN (SELECT count(*) FROM "notify_deliveries") = 1 BEGIN SELECT RAISE(ABORT, 'refused'); END
      `);
      return () => sql.unsafe('DROP TRIGGER "refuse_second"');
    }

    test("stores none, so a caller that tries again reaches every target once", async () => {
      const enqueued: Enqueued[] = [];
      const notifier = service({ jobs: fakeJobs(enqueued) });
      handlers.set("approve", { run: () => "ok" });
      const accept = await refusingTheSecond(notifier);
      const request = { event: "x", title: "t", message: "m", actions: [{ label: "Approve", handler: "approve" }] };
      await expect(notifier.notify(request)).rejects.toThrow("refused");
      expect(await notifier.listDeliveries()).toEqual([]);
      expect(await sql`SELECT "id" FROM "notify_actions"`).toHaveLength(0);
      expect(enqueued).toEqual([]);

      await accept();
      const { deliveryIds } = await notifier.notify(request);
      now += STALE_DELIVERY_MS + 1;
      await notifier.sweep();
      // The queue may run a delivery's job more than once; it is sent once.
      for (const { payload } of enqueued) await notifier.deliver((payload as { id: string }).id);
      expect(deliveryIds).toHaveLength(2);
      expect(sent.map(({ outgoing }) => outgoing.deliveryId).sort()).toEqual([...deliveryIds].sort());
    });
  });

  test("the sweep sends what a process that stopped after storing had not queued", async () => {
    const stops = { enqueue: () => new Promise(() => {}) } as unknown as JobQueue;
    const before = service({ jobs: stops });
    await targetWithRule(before, "first", { event: "*" });
    await targetWithRule(before, "second", { event: "*" });
    void before.notify({ event: "x", title: "t", message: "m" });
    await settle();
    const enqueued: Enqueued[] = [];
    const next = service({ jobs: fakeJobs(enqueued) });
    expect((await next.listDeliveries()).map(({ status }) => status)).toEqual(["queued", "queued"]);
    await next.sweep();
    expect(enqueued).toEqual([]);
    now += STALE_DELIVERY_MS + 1;
    await next.sweep();
    for (const { payload } of enqueued) await next.deliver((payload as { id: string }).id);
    expect(sent).toHaveLength(2);
    expect((await next.listDeliveries()).map(({ status }) => status)).toEqual(["sent", "sent"]);
  });

  test("the sweep queues a delivery again whose job failed for good", async () => {
    // As the local queue: no second job while one with the same key is kept, and a
    // job that failed for the last time is kept unless its limit is 0.
    const kept = new Map<string, { payload: { id: string }; keepFailed?: number }>();
    const jobs = {
      enqueue: async (name: string, payload: { id: string }, options: { deduplicationKey: string; keepFailed?: number }) => {
        if (!kept.has(options.deduplicationKey)) kept.set(options.deduplicationKey, { payload, keepFailed: options.keepFailed });
        return { id: options.deduplicationKey, name };
      },
    } as unknown as JobQueue;
    const notifier = service({ jobs });
    await targetWithRule(notifier, "orders", { event: "*" });
    const { deliveryIds: [id] } = await notifier.notify({ event: "x", title: "t", message: "m" });
    const [[key, job] = []] = kept;
    if (job?.keepFailed === 0) kept.delete(key as string);
    now += STALE_DELIVERY_MS + 1;
    let added = 0;
    const set = kept.set.bind(kept);
    kept.set = (...entry) => { added += 1; return set(...entry); };
    await notifier.sweep();
    expect([added, [...kept.values()].map(({ payload }) => payload.id)]).toEqual([1, [id as string]]);
  });

  test("the sweep queues stalled deliveries again and removes old rows", async () => {
    const enqueued: Enqueued[] = [];
    const notifier = service({ jobs: fakeJobs(enqueued) });
    await targetWithRule(notifier, "orders", { event: "*" });
    const { deliveryIds: [stalled] } = await notifier.notify({ event: "x", title: "t", message: "m" });
    now += STALE_DELIVERY_MS + 1;
    await notifier.sweep();
    expect(enqueued.map((entry) => entry.payload)).toEqual([{ id: stalled }, { id: stalled }]);
    now += 31 * 86_400_000;
    await notifier.sweep();
    expect(await notifier.listDeliveries()).toEqual([]);
  });
});

describe("actions", () => {
  async function actionLinks(notifier: NotifyService): Promise<string[]> {
    await targetWithRule(notifier, "orders", { event: "*" });
    await notifier.notify({
      event: "order.review",
      title: "Refund order 42?",
      message: "The customer asked for a refund.",
      actions: [
        { handler: "refund", label: "Approve", payload: { order: 42, approve: true }, style: "primary" },
        { handler: "refund", label: "Reject", payload: { order: 42, approve: false }, style: "danger" },
      ],
    });
    await settle();
    return (sent[0]?.outgoing.links ?? []).map((link) => link.url);
  }

  test("links open a confirmation page, and the first choice answers the notification", async () => {
    const ran: unknown[] = [];
    const vias: string[] = [];
    handlers.set("refund", { run: ({ payload, via }) => {
      ran.push(payload);
      vias.push(via);
      return "Refunded";
    } });
    const notifier = service();
    const [approve, reject] = await actionLinks(notifier);
    expect(approve).toStartWith("https://app.example.com/notify/a/");
    const approveToken = approve?.split("/").pop() as string;
    const rejectToken = reject?.split("/").pop() as string;
    // Only a hash of the token is stored.
    const stored = await sql<{ tokenHash: string }[]>`SELECT "tokenHash" FROM "notify_actions"`;
    expect(stored.map((row) => row.tokenHash)).not.toContain(approveToken);

    expect(await notifier.describeAction(approveToken)).toMatchObject({ title: "Refund order 42?", label: "Approve", state: "ready" });
    expect(await notifier.performAction(approveToken, "user-1")).toMatchObject({ state: "used", chosen: "Approve", result: "Refunded" });
    expect(ran).toEqual([{ order: 42, approve: true }]);
    expect(vias).toEqual(["link"]);
    await expect(notifier.performAction(rejectToken, "user-2")).rejects.toMatchObject({ code: "ACTION_USED" });
    expect(await notifier.describeAction(rejectToken)).toMatchObject({ state: "used", chosen: "Approve", result: "Refunded" });
    expect(audits.at(-1)).toMatchObject({ action: "notifier.action", actorId: "user-1", targetLabel: "Approve" });
  });

  test("two choices made at the same moment run only one handler", async () => {
    const ran: string[] = [];
    handlers.set("refund", { run: async ({ label }) => {
      ran.push(label);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return label;
    } });
    const notifier = service();
    const tokens = (await actionLinks(notifier)).map((url) => url.split("/").pop() as string);
    const outcomes = await Promise.allSettled(tokens.map((token, index) => notifier.performAction(token, `user-${index}`)));
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({ reason: { code: "ACTION_USED" } });
    expect(ran).toHaveLength(1);
  });

  test("a failing handler releases the claim, and a refusal or expiry runs nothing", async () => {
    let fail = true;
    handlers.set("refund", {
      authorize: ({ userId }) => userId !== "intruder",
      run: () => {
        if (fail) throw new Error("payment provider down");
        return "Refunded";
      },
    });
    const notifier = service();
    const [approve] = await actionLinks(notifier);
    const token = approve?.split("/").pop() as string;
    await expect(notifier.performAction(token, "intruder")).rejects.toMatchObject({ code: "ACTION_FORBIDDEN" });
    await expect(notifier.performAction(token, "user-1")).rejects.toMatchObject({ code: "ACTION_FAILED" });
    fail = false;
    expect(await notifier.performAction(token, "user-1")).toMatchObject({ result: "Refunded" });
  });

  test("a handler refuses in its own words, and the claim is released", async () => {
    let settled = true;
    handlers.set("refund", {
      run: () => {
        if (settled) throw refuseAction("Already refunded by Bob");
        return "Refunded";
      },
    });
    const notifier = service();
    const [approve] = await actionLinks(notifier);
    const token = approve?.split("/").pop() as string;
    await expect(notifier.performAction(token, "user-1")).rejects.toMatchObject({
      code: "ACTION_REFUSED",
      statusCode: 409,
      details: { reply: "Already refunded by Bob" },
    });
    expect((await notifier.describeAction(token)).state).toBe("ready");
    settled = false;
    expect(await notifier.performAction(token, "user-1")).toMatchObject({ result: "Refunded" });
    expect(refuseAction("x".repeat(300), "ORDER_CLOSED").details).toEqual({ reply: `${"x".repeat(199)}…` });
  });

  test("an expired link cannot be used", async () => {
    handlers.set("refund", { run: () => "Refunded" });
    const notifier = service();
    const [approve] = await actionLinks(notifier);
    now += 24 * 60 * 60 * 1000 + 1;
    const token = approve?.split("/").pop() as string;
    expect((await notifier.describeAction(token)).state).toBe("expired");
    await expect(notifier.performAction(token, "user-1")).rejects.toMatchObject({ code: "ACTION_EXPIRED" });
    await expect(notifier.describeAction("x".repeat(32))).rejects.toMatchObject({ code: "ACTION_NOT_FOUND" });
  });
});

describe("languages", () => {
  async function siteLocale(value: string): Promise<void> {
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS "app_setting" ("key" text PRIMARY KEY, "value" text)`);
    await sql`INSERT INTO "app_setting" ("key", "value") VALUES (${"site.locale"}, ${value})`;
  }

  async function target(notifier: NotifyService, name: string, locale?: string): Promise<void> {
    const created = await notifier.createTarget(
      { name, channel: "webhook", settings: { url: "https://203.0.113.10/hook", ...(locale === undefined ? {} : { locale }) } },
      null,
    );
    await notifier.createRule({ event: "*", targetId: created.id }, null);
  }

  const request = {
    event: "order.review",
    title: "Refund order 42?",
    message: "The customer asked for a refund.",
    url: "https://app.example.com/orders/42",
    urlTitle: "Open order",
    localized: { ko: { title: "주문 42 환불?", message: "고객이 환불을 요청했습니다.", urlTitle: "주문 열기" } },
    actions: [{ handler: "refund", label: "Approve", labels: { ko: "승인" } }],
  };

  test("each target gets the text, links and fixed strings of its language", async () => {
    handlers.set("refund", { run: () => "Refunded" });
    await siteLocale("ko");
    const notifier = service();
    await target(notifier, "site");
    await target(notifier, "english", "en");
    await notifier.notify(request);
    await settle();

    const byLocale = Object.fromEntries(sent.map((entry) => [entry.outgoing.locale ?? "none", entry.outgoing]));
    expect(byLocale.ko).toMatchObject({ title: "주문 42 환불?", message: "고객이 환불을 요청했습니다." });
    expect(byLocale.ko?.links.map((link) => link.label)).toEqual(["주문 열기", "승인"]);
    expect(byLocale.en).toMatchObject({ title: "Refund order 42?", message: "The customer asked for a refund." });
    expect(byLocale.en?.links.map((link) => link.label)).toEqual(["Open order", "Approve"]);
    const titles = await sql<{ title: string }[]>`SELECT "title" FROM "notify_deliveries" ORDER BY "title"`;
    expect(titles.map((row) => row.title).sort()).toEqual(["Refund order 42?", "주문 42 환불?"].sort());

    // The action's page and its answer use the reader's language.
    const token = byLocale.ko?.links[1]?.url.split("/").pop() as string;
    expect(await notifier.describeAction(token, "ko")).toMatchObject({ title: "주문 42 환불?", label: "승인" });
    expect(await notifier.describeAction(token, "en")).toMatchObject({ title: "Refund order 42?", label: "Approve" });
    expect(await notifier.performAction(token, "user-1", "ko")).toMatchObject({ chosen: "승인" });
    expect(await notifier.describeAction(token)).toMatchObject({ chosen: "Approve" });
  });

  test("a request without localized text is sent as it is, with the fixed strings of the language", async () => {
    await siteLocale("ko");
    const notifier = service();
    await target(notifier, "site");
    await notifier.notify({ event: "order.failed", title: "Order failed", message: "Order 42 failed", url: "https://app.example.com/o/42" });
    await settle();
    expect(sent[0]?.outgoing).toMatchObject({ title: "Order failed", message: "Order 42 failed", locale: "ko" });
    expect(sent[0]?.outgoing.links).toEqual([{ label: "열기", url: "https://app.example.com/o/42" }]);
  });

  test("without a site language nothing changes", async () => {
    const notifier = service();
    await target(notifier, "plain");
    await notifier.notify({ ...request, actions: undefined });
    await settle();
    expect(sent[0]?.outgoing).toMatchObject({ title: "Refund order 42?", locale: null });
    expect(sent[0]?.outgoing.links).toEqual([{ label: "Open order", url: "https://app.example.com/orders/42" }]);
  });

  test("the test message is in the target's language", async () => {
    const notifier = service();
    const created = await notifier.createTarget({ name: "ops", channel: "webhook", settings: { url: "https://203.0.113.10", locale: "ko" } }, null);
    expect(created.settings.locale).toBe("ko");
    expect(await notifier.testTarget(created.id)).toEqual({ ok: true });
    expect(sent[0]?.outgoing).toMatchObject({ title: "테스트 알림", locale: "ko" });
    expect(sent[0]?.outgoing.links).toEqual([{ label: "설정 열기", url: "https://app.example.com/admin/settings" }]);
  });

  test("refuses a target locale or localized keys that are not language tags", async () => {
    const notifier = service();
    await expect(notifier.createTarget({ name: "x", channel: "webhook", settings: { url: "https://203.0.113.10", locale: "korean!" } }, null))
      .rejects.toThrow("locale must be a language tag");
    const cleared = await notifier.createTarget({ name: "y", channel: "webhook", settings: { url: "https://203.0.113.10", locale: "ko" } }, null);
    expect((await notifier.updateTarget(cleared.id, { settings: { locale: "" } }, null)).settings.locale).toBeUndefined();
    await expect(notifier.notify({ event: "e", title: "t", message: "m", localized: { "not a tag": { title: "t", message: "m" } } }))
      .rejects.toThrow("localized keys must be language tags");
    await expect(notifier.notify({ event: "e", title: "t", message: "m", localized: { ko: { title: "t" } as never } }))
      .rejects.toThrow("localized.ko needs a title and a message");
  });
});

describe("eventMatches", () => {
  /** What the function was before: each `*` became `.*` in a regular expression. */
  const before = (pattern: string, event: string): boolean => {
    if (pattern === "*") return true;
    const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\:-]/g, "\\$&")).join(".*");
    return new RegExp(`^${source}$`).test(event);
  };

  test("answers as the regular-expression version did on ordinary rules and names", () => {
    const rules = ["*", "workflow.run.failed", "workflow.*", "*.failed", "*run*", "a*b*c", "*a*", "**", "a**b", "workflow.*.failed", "x*", "*x", "agent.task.*.done", "a.b:c-d_e", "*.*.*", ""];
    const events = ["workflow.run.failed", "workflow.run.succeeded", "workflow.failed", "a", "ab", "abc", "axbyc", "acb", "x", "xx", "agent.task.x.done", "agent.task.done", "a.b:c-d_e", "a.b.c", "", "ba", "aXb\nc", "a\nb", "workflow.\nrun.failed", "run"];
    let pairs = 0;
    for (const rule of rules) for (const event of events) {
      pairs++;
      expect(eventMatches(rule, event), `${JSON.stringify(rule)} on ${JSON.stringify(event)}`).toBe(before(rule, event));
    }
    expect(pairs).toBeGreaterThan(200);
  });

  test("a rule with many stars on a long name answers in milliseconds", () => {
    const event = `${"a-".repeat(63)}a`;
    expect(event.length).toBe(127);
    for (const rule of ["a*-*-*-*-*-*x", "*a*a*a*a*a*a*a*a*b", "a*-*-*-*-*-*-*-*-*-*-*-*-*-*z"]) {
      const began = performance.now();
      expect(eventMatches(rule, event)).toBe(false);
      expect(performance.now() - began, rule).toBeLessThan(5);
    }
    expect(eventMatches("a*-*-*-*-*-*a", event)).toBe(true);
  });
});
