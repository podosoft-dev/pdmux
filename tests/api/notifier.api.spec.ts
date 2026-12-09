import { createHmac } from "node:crypto";
import { expect, test, type APIRequestContext, type PlaywrightWorkerArgs } from "@playwright/test";
import { seededAdmin } from "../helpers/seeded-admin";

// Operator notifications: admin-only settings and the test endpoint. Delivery is
// checked end to end where the local catchers run: the webhook and a Pushover
// stand-in post to the dev sink (SMS_SINK_URL, /hooks/<name>; the API needs
// PUSHOVER_API_URL=<sink>/hooks/pushover), and email lands in Mailpit. Targets
// on the sink need NOTIFY_PRIVATE_HOSTS to name its host, because the sink is
// on a private address.
const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const SINK = process.env.SMS_SINK_URL ?? "http://localhost:8095";
const MAILPIT = process.env.MAILPIT_URL ?? "http://localhost:8025";
const REQUIRE_MAIL = process.env.E2E_REQUIRE_MAIL === "true";
const origin = { origin: base };

type Playwright = PlaywrightWorkerArgs["playwright"];
type ChannelResult = { channel: string; ok: boolean; skipped: boolean; error?: string };
type Hook = { name: string; contentType: string; headers?: Record<string, string>; body: string };
type Envelope = { error?: { code?: string } };
type Target = { id: string; name: string; channel: string; settings: Record<string, string>; secrets: Record<string, boolean> };
type Delivery = { id: string; event: string; targetName: string; status: string; title: string };

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function newContext(playwright: Playwright): Promise<APIRequestContext> {
  return playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
}

async function signInAdmin(ctx: APIRequestContext): Promise<boolean> {
  const admin = await seededAdmin();
  if (!admin) return false;
  return (await ctx.post("/api/auth/sign-in/email", { data: admin })).ok();
}

async function reachable(url: string): Promise<boolean> {
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
}

async function hooksNamed(name: string): Promise<Hook[]> {
  const response = await fetch(`${SINK}/hooks`).catch(() => null);
  if (!response?.ok) return [];
  return ((await response.json()) as Hook[]).filter((hook) => hook.name === name);
}

async function mailTo(address: string, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`).catch(() => null);
    if (response?.ok && ((await response.json()) as { messages_count?: number }).messages_count) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function resetConfig(ctx: APIRequestContext): Promise<void> {
  await ctx.put("/api/admin/notifier/config", {
    data: {
      pushover: { enabled: false, token: null, userKey: null },
      email: { enabled: false, recipients: [] },
      webhook: { enabled: false, url: null },
    },
  });
}

test("notifier settings and test endpoint are administrator-only", async ({ playwright }) => {
  const anonymous = await newContext(playwright);
  try {
    expect((await anonymous.get("/api/admin/notifier/config")).status()).toBe(401);
    expect((await anonymous.post("/api/admin/notifier/test")).status()).toBe(401);
    expect((await anonymous.put("/api/admin/notifier/config", { data: {} })).status()).toBe(401);
    for (const path of ["targets", "rules", "deliveries", "channels"]) {
      expect((await anonymous.get(`/api/admin/notifier/${path}`)).status()).toBe(401);
    }
    const token = "a".repeat(43);
    expect((await anonymous.get(`/api/notify/actions/${token}`)).status()).toBe(401);
    expect((await anonymous.post(`/api/notify/actions/${token}`)).status()).toBe(401);

    const email = `${unique("notifier-user")}@example.com`;
    const signUp = await anonymous.post("/api/auth/sign-up/email", {
      data: { email, password: "Podokit3e-Str0ng!pw", name: "Notifier user" },
    });
    const session = await anonymous.get("/api/auth/get-session");
    const signedIn = signUp.ok() && session.ok() && Boolean(((await session.json()) as { user?: unknown } | null)?.user);
    test.skip(!signedIn, "requires the auth module with open sign-up");
    expect((await anonymous.get("/api/admin/notifier/config")).status()).toBe(403);
    expect((await anonymous.post("/api/admin/notifier/test")).status()).toBe(403);
    for (const path of ["targets", "rules", "deliveries", "channels"]) {
      expect((await anonymous.get(`/api/admin/notifier/${path}`)).status()).toBe(403);
    }
    expect((await anonymous.post("/api/admin/notifier/targets", { data: {} })).status()).not.toBe(201);

    // Any signed-in person may open an action link; an unknown one is not found.
    const unknown = await anonymous.get(`/api/notify/actions/${token}`);
    expect(unknown.status()).toBe(404);
    expect(((await unknown.json()) as Envelope).error?.code).toBe("ACTION_NOT_FOUND");
    expect((await anonymous.post(`/api/notify/actions/${token}`)).status()).toBe(404);
    expect((await anonymous.get("/api/notify/actions/short")).status()).toBe(400);
  } finally {
    await anonymous.dispose();
  }
});

test("saved channels deliver the test notification and secrets stay hidden", { tag: "@exclusive" }, async ({ playwright }) => {
  const admin = await newContext(playwright);
  try {
    test.skip(!(await signInAdmin(admin)), "requires the auth module and the seeded administrator");
    const token = unique("token");
    const userKey = unique("user");
    const hookName = unique("webhook");
    const recipient = `${unique("ops")}@example.com`;
    const webhookUrl = `${SINK}/hooks/${hookName}`;

    const invalid = await admin.put("/api/admin/notifier/config", { data: { webhook: { url: "ftp://example.com/hook" } } });
    expect(invalid.status()).toBe(400);
    expect(((await invalid.json()) as { error?: { code?: string } }).error?.code).toBe("NOTIFIER_CONFIG_INVALID");

    const saved = await admin.put("/api/admin/notifier/config", {
      data: {
        pushover: { enabled: true, token, userKey },
        email: { enabled: true, recipients: [recipient] },
        webhook: { enabled: true, url: webhookUrl },
      },
    });
    expect(saved.ok()).toBeTruthy();
    const view = await (await admin.get("/api/admin/notifier/config")).json() as Record<string, Record<string, unknown>>;
    expect(view.pushover).toEqual({ enabled: true, hasToken: true, hasUserKey: true });
    expect(view.email).toEqual({ enabled: true, recipients: [recipient] });
    expect(view.webhook).toEqual({ enabled: true, hasUrl: true });
    const text = JSON.stringify(view);
    for (const secret of [token, userKey, hookName]) expect(text).not.toContain(secret);

    const response = await admin.post("/api/admin/notifier/test");
    expect(response.ok()).toBeTruthy();
    const result = await response.json() as { ok: boolean; channels: ChannelResult[] };
    const byName = new Map(result.channels.map((channel) => [channel.channel, channel]));
    expect([...byName.keys()]).toEqual(expect.arrayContaining(["pushover", "email", "webhook"]));
    expect(byName.get("email")).toEqual({ channel: "email", ok: true, skipped: false });

    if (await reachable(`${SINK}/readyz`)) {
      expect(byName.get("webhook")).toEqual({ channel: "webhook", ok: true, skipped: false });
      const [hook] = await hooksNamed(hookName);
      expect(hook?.contentType).toContain("application/json");
      expect(JSON.parse(hook?.body ?? "{}")).toEqual({
        title: "Test notification",
        message: expect.stringContaining("Operator notifications are working"),
        url: null,
        priority: 0,
      });

      const pushover = (await hooksNamed("pushover"))
        .map((entry) => new URLSearchParams(entry.body))
        .find((form) => form.get("token") === token);
      if (pushover) {
        expect(byName.get("pushover")?.ok).toBe(true);
        expect(pushover.get("user")).toBe(userKey);
        expect(pushover.get("title")).toBe("Test notification");
        expect(pushover.get("priority")).toBe("0");
      } else {
        // Without PUSHOVER_API_URL the API calls the real service with fake keys.
        expect(byName.get("pushover")?.ok).toBe(false);
        test.info().annotations.push({ type: "skip-part", description: "PUSHOVER_API_URL does not point at the sink" });
      }
    } else {
      test.info().annotations.push({ type: "skip-part", description: `no sink answers at ${SINK}` });
    }

    const delivered = (await reachable(`${MAILPIT}/readyz`)) && (await mailTo(recipient));
    if (REQUIRE_MAIL) expect(delivered, `test email to ${recipient} reaches Mailpit`).toBe(true);
    else if (!delivered) test.info().annotations.push({ type: "skip-part", description: "no Mailpit delivery" });

    await resetConfig(admin);
    const off = await (await admin.post("/api/admin/notifier/test")).json() as { ok: boolean; channels: ChannelResult[] };
    expect(off.ok).toBe(false);
    for (const name of ["pushover", "email", "webhook"]) {
      expect(off.channels.find((channel) => channel.channel === name)?.skipped).toBe(true);
    }
  } finally {
    await resetConfig(admin).catch(() => {});
    await admin.dispose();
  }
});

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return undefined;
}

test("targets and rules route operator alerts, and the log records them", { tag: "@exclusive" }, async ({ playwright }) => {
  const admin = await newContext(playwright);
  let targetId: string | undefined;
  try {
    test.skip(!(await signInAdmin(admin)), "requires the auth module and the seeded administrator");
    test.skip(!(await reachable(`${SINK}/readyz`)), `no sink answers at ${SINK}`);
    await resetConfig(admin);
    const name = unique("ops-hook");
    const signingSecret = unique("signing");
    const url = `${SINK}/hooks/${name}`;

    const channels = await (await admin.get("/api/admin/notifier/channels")).json() as { channels: Array<{ type: string; fields: Array<{ key: string; kind: string }> }> };
    expect(channels.channels.map((channel) => channel.type)).toEqual(
      expect.arrayContaining(["telegram", "slack", "discord", "teams", "ntfy", "webhook", "pushover", "email"]),
    );
    expect(channels.channels.find((channel) => channel.type === "webhook")?.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: "url", kind: "secret" })]),
    );

    const missing = await admin.post("/api/admin/notifier/targets", { data: { name, channel: "webhook", settings: {} } });
    expect(missing.status()).toBe(400);
    const unknownChannel = await admin.post("/api/admin/notifier/targets", { data: { name, channel: "carrier-pigeon", settings: {} } });
    expect(unknownChannel.status()).toBe(400);

    const created = await admin.post("/api/admin/notifier/targets", {
      data: { name, channel: "webhook", enabled: true, settings: { url, signingSecret } },
    });
    expect(created.status()).toBe(201);
    const target = await created.json() as Target;
    targetId = target.id;
    expect(target.secrets).toEqual({ url: true, signingSecret: true });
    const listed = JSON.stringify(await (await admin.get("/api/admin/notifier/targets")).json());
    expect(listed).toContain(name);
    for (const secret of [signingSecret, url]) expect(listed).not.toContain(secret);

    const duplicate = await admin.post("/api/admin/notifier/targets", { data: { name, channel: "webhook", settings: { url } } });
    expect(duplicate.status()).toBe(409);
    expect(((await duplicate.json()) as Envelope).error?.code).toBe("TARGET_NAME_TAKEN");

    const tested = await (await admin.post(`/api/admin/notifier/targets/${target.id}/test`)).json() as { ok: boolean; error?: string };
    test.skip(!tested.ok && /private address/.test(tested.error ?? ""), "the API was started without NOTIFY_PRIVATE_HOSTS naming the sink's host");
    expect(tested).toEqual({ ok: true });
    const [testHook] = await hooksNamed(name);
    const body = JSON.parse(testHook?.body ?? "{}") as { event?: string; title?: string };
    expect(body).toMatchObject({ event: "notifier.test", title: "Test notification" });
    const timestamp = testHook?.headers?.["x-podokit-timestamp"] ?? "";
    const expected = `sha256=${createHmac("sha256", signingSecret).update(`${timestamp}.${testHook?.body ?? ""}`).digest("hex")}`;
    expect(testHook?.headers?.["x-podokit-signature"]).toBe(expected);

    const badRule = await admin.post("/api/admin/notifier/rules", { data: { event: "Not A Pattern", targetId: target.id } });
    expect(badRule.status()).toBe(400);
    const rule = await admin.post("/api/admin/notifier/rules", {
      data: { event: "operators", targetId: target.id, minSeverity: "info", throttleSeconds: 0, enabled: true },
    });
    expect(rule.status()).toBe(201);

    // notifyOperators() also routes as the event "operators", through the queue.
    const result = await (await admin.post("/api/admin/notifier/test")).json() as { channels: ChannelResult[] };
    expect(result.channels.find((channel) => channel.channel === "targets")).toEqual({ channel: "targets", ok: true, skipped: false });
    const sent = await waitFor(async () => {
      const page = await (await admin.get("/api/admin/notifier/deliveries?limit=20")).json() as { deliveries: Delivery[] };
      return page.deliveries.find((delivery) => delivery.targetName === name && delivery.event === "operators" && delivery.status === "sent");
    });
    expect(sent?.title).toBe("Test notification");
    const routed = (await hooksNamed(name)).map((hook) => JSON.parse(hook.body) as { event?: string });
    expect(routed.some((hook) => hook.event === "operators")).toBe(true);
    const failedOnly = await (await admin.get("/api/admin/notifier/deliveries?status=failed&limit=50")).json() as { deliveries: Delivery[] };
    expect(failedOnly.deliveries.every((delivery) => delivery.status === "failed")).toBe(true);

    // A disabled target receives nothing, so the route reports it skipped.
    expect((await admin.patch(`/api/admin/notifier/targets/${target.id}`, { data: { enabled: false } })).ok()).toBeTruthy();
    const off = await (await admin.post("/api/admin/notifier/test")).json() as { channels: ChannelResult[] };
    expect(off.channels.find((channel) => channel.channel === "targets")).toMatchObject({ ok: false, skipped: true });

    // Removing a target removes its rules.
    expect((await admin.delete(`/api/admin/notifier/targets/${target.id}`)).status()).toBe(204);
    targetId = undefined;
    const rules = await (await admin.get("/api/admin/notifier/rules")).json() as { rules: Array<{ targetId: string }> };
    expect(rules.rules.some((entry) => entry.targetId === target.id)).toBe(false);
  } finally {
    if (targetId) await admin.delete(`/api/admin/notifier/targets/${targetId}`).catch(() => {});
    await admin.dispose();
  }
});
