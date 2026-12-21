import { createHmac } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { anonState, userState } from "../helpers/accounts";
import { expect, test } from "../helpers/pdmux-test";
import { startAfterEnabling } from "../helpers/workflows-switch";

/**
 * A workflow's approval reaches a notification target with one-time buttons, and a button
 * decides only for a signed-in person who may decide that run. The target is a signed
 * webhook pointed at the dev sink (SMS_SINK_URL, `/hooks/<name>`), so the request body is
 * exactly what left the server.
 *
 * ⚠ EXCLUSIVE: notification rules and the `workflowsEnabled` flag are server-wide. The
 * test adds its own target and rule, removes them, and puts the flag back.
 */

const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const SINK = process.env.SMS_SINK_URL ?? "http://localhost:8095";
const SECRET = "pdmux-notify-e2e-signing";

type Hook = { name: string; headers: Record<string, string>; body: string };
type Delivered = { event: string; severity: string; title: string; message: string; links: Array<{ label: string; url: string }> };

async function reachable(url: string): Promise<boolean> {
  return (await fetch(url).catch(() => null))?.ok ?? false;
}

async function delivered(name: string): Promise<Array<{ hook: Hook; body: Delivered }>> {
  const response = await fetch(`${SINK}/hooks`).catch(() => null);
  if (!response?.ok) return [];
  return ((await response.json()) as Hook[]).filter((hook) => hook.name === name).map((hook) => ({ hook, body: JSON.parse(hook.body) as Delivered }));
}

async function eventFor(name: string, event: string, runId: string): Promise<{ hook: Hook; body: Delivered }> {
  let found: { hook: Hook; body: Delivered } | undefined;
  await expect.poll(async () => {
    found = (await delivered(name)).find((entry) => entry.body.event === event && entry.body.links.some((link) => link.url.includes(`/workflows/runs/${runId}`)));
    return Boolean(found);
  }, { timeout: 20_000 }).toBe(true);
  return found!;
}

function tokenOf(url: string): string {
  return new URL(url).pathname.split("/").pop() ?? "";
}

async function setFlag(request: APIRequestContext, on: boolean): Promise<void> {
  expect((await request.put("/api/account/settings", { data: { workflowsEnabled: on } })).ok()).toBe(true);
}

test("[TC-PDNOTIFY-006] an approval's notification decides once, and only for its owner or an administrator", { tag: "@exclusive" }, async ({ request, playwright }) => {
  test.skip(!(await reachable(`${SINK}/readyz`)), `no sink answers at ${SINK}`);
  const name = `pdmux-notify-${Date.now()}`;
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  const target = await request.post("/api/admin/notifier/targets", {
    data: { name, channel: "webhook", settings: { url: `${SINK}/hooks/${name}`, signingSecret: SECRET } },
  });
  expect(target.status(), await target.text()).toBe(201);
  const targetId = ((await target.json()) as { id: string }).id;
  const rule = await request.post("/api/admin/notifier/rules", { data: { event: "workflow.*", targetId, minSeverity: "info", throttleSeconds: 0 } });
  expect(rule.status(), await rule.text()).toBe(201);
  // A new request context inherits the worker's signed-in state unless it is given its own.
  const anonymous = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL }, storageState: anonState });
  const stranger = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL }, storageState: userState });
  let workflowId = "";
  try {
    await setFlag(request, true);
    const created = await request.post("/api/workflows", {
      data: {
        definition: {
          schema: "pdmux.workflow/v1",
          name,
          inputs: [],
          nodes: [
            { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
            { id: "ask", type: "approval", config: { title: "Ship the build?", message: "release notes stay on the server", options: [{ id: "ship", label: "Ship it" }, { id: "hold", label: "Hold" }] }, position: { x: 0, y: 110 } },
            { id: "tell", type: "notify", config: { title: "Shipped", message: "The build is out.", level: "warning" }, position: { x: 0, y: 220 } },
          ],
          edges: [
            { id: "e1", from: "start", to: "ask", when: "success" },
            { id: "e2", from: "ask", to: "tell", when: "ship" },
          ],
        },
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    const started = await startAfterEnabling(request, workflowId, { inputs: {} });
    expect(started.status(), await started.text()).toBe(202);
    const runId = ((await started.json()) as { run: { id: string } }).run.id;

    // The approval arrives signed, names the workflow and its options, and keeps the
    // approval's own text on the server.
    const asked = await eventFor(name, "workflow.approval.requested", runId);
    const expected = createHmac("sha256", SECRET).update(`${asked.hook.headers["x-podokit-timestamp"]}.${asked.hook.body}`).digest("hex");
    expect(asked.hook.headers["x-podokit-signature"]).toBe(`sha256=${expected}`);
    expect(asked.body).toMatchObject({ severity: "warning", title: `${name}: Ship the build?` });
    expect(asked.hook.body).not.toContain("release notes stay on the server");
    const buttons = asked.body.links.filter((link) => link.url.includes("/notify/a/"));
    expect(buttons.map((link) => link.label)).toEqual(["Ship it", "Hold"]);
    const ship = tokenOf(buttons[0]!.url);
    const hold = tokenOf(buttons[1]!.url);

    // Opening the link decides nothing; deciding needs a session, and one that may decide.
    expect((await request.get(`/api/notify/actions/${ship}`)).ok()).toBe(true);
    expect((await anonymous.post(`/api/notify/actions/${ship}`)).status()).toBe(401);
    const refused = await stranger.post(`/api/notify/actions/${ship}`);
    expect(refused.status(), await refused.text()).toBe(403);

    const decided = await request.post(`/api/notify/actions/${ship}`);
    expect(decided.status(), await decided.text()).toBe(200);
    expect(((await decided.json()) as { result: string }).result).toBe("Chose Ship it");
    // One answer per notification: the other button is spent too.
    expect((await request.post(`/api/notify/actions/${hold}`)).status()).toBe(409);
    expect((await request.post(`/api/notify/actions/${ship}`)).status()).toBe(409);

    await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 }).toBe("succeeded");
    const decision = await eventFor(name, "workflow.approval.decided", runId);
    expect(decision.body.title).toContain("chose Ship it");
    expect((await eventFor(name, "workflow.notify", runId)).body).toMatchObject({ severity: "warning", title: "Shipped", message: "The build is out." });
    await eventFor(name, "workflow.run.succeeded", runId);
  } finally {
    await setFlag(request, flagWas);
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.delete(`/api/admin/notifier/targets/${targetId}`);
    await anonymous.dispose();
    await stranger.dispose();
  }
});
