import { afterAll, afterEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";

import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { DrainSwitch } from "./drain-switch";
import { closeEngines, dropSchema, ORG, refusalOf } from "./run-places.fixture";
import { drainFixture, type DrainFixture } from "./workflow-drain.fixture";
import { workflowRoutes } from "./workflow-http.fixture";

setDefaultTimeout(20_000);
afterEach(closeEngines);
afterAll(dropSchema);

/** Somebody signed in, or with a key of theirs of that tier. */
const person = (role: string, tier?: string): Record<string, unknown> => ({
  user: { id: "owner", name: "Dana", role }, session: { activeOrganizationId: ORG },
  ...(tier ? { apiKey: { keyId: "key-1", name: "upgrade script", userId: "owner", tier, scopes: [], organizationId: ORG } } : {}),
});
const NOTHING = { running: 0, cleanups: 0, waitingForPerson: 0, queued: 0 };

function rest(h: DrainFixture) {
  const state = { enabled: true, session: person("admin"), admins: new Set<string>() };
  const audited: Array<{ action: string; target: unknown }> = [];
  const send = workflowRoutes({ service: h.service, drain: h.serverDrain, engine: h.engine, state, audited, auditedBy: [] });
  const read = (): Promise<Response> => send(new Request("http://localhost/workflows/drain"));
  const put = (body: unknown): Promise<Response> => send(new Request("http://localhost/workflows/drain", { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
  return { state, audited, read, put };
}

function mcp(h: DrainFixture, options: { tier?: "operate" | "admin"; serverAdmin?: boolean } = {}) {
  const tier = options.tier ?? "admin";
  const audited: unknown[] = [];
  const gateway = new ApiFleetGateway(
    { userId: "owner", organizationId: ORG, tier, effectiveTier: tier, credential: "api-key", keyId: "tok-1", keyName: "laptop", canApprove: false },
    { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet",
      audit: (entry: unknown) => { audited.push(entry); }, admin: { isServerAdmin: async () => options.serverAdmin ?? true } as never,
      workflows: { service: h.service, drain: h.serverDrain, enabled: async () => true, programs: {} as never, connections: {} as never, nameOf: async () => "Kim" } },
  );
  return { gateway, audited };
}

describe("[TC-PDAUTO-527] who may turn the drain, and what is kept of it", () => {
  it("[TC-PDAUTO-527] over REST only a server administrator reads or turns it, a key of theirs only at the admin tier, and each real change is audited once", async () => {
    const h = await drainFixture();
    const { state, audited, read, put } = rest(h);
    for (const [session, code] of [[person("user"), "ADMIN_REQUIRED"], [person("admin", "write"), "API_KEY_FORBIDDEN"]] as const) {
      state.session = session;
      for (const refused of [await read(), await put({ draining: true }), await put({})]) expect([refused.status, await refused.json()]).toEqual([403, { error: { code } }]);
    }
    expect((await h.turn.read()).on).toBe(false);

    state.session = person("admin");
    expect((await put({ draining: "yes" })).status).toBe(400);
    const on = await put({ draining: true });
    const since = new Date(h.clock.now).toISOString();
    expect([on.status, await on.json()]).toEqual([200, { drain: { state: "ready", since, by: "Dana", ...NOTHING, standing: 0, workflowsOff: false } }]);
    expect((await put({ draining: true })).status).toBe(200);
    // Also while workflows are switched off: that is when somebody looks why nothing ends.
    h.server.workflows = false;
    expect(await (await read()).json()).toMatchObject({ drain: { state: "ready", by: "Dana", workflowsOff: true } });
    state.session = person("admin", "admin");
    expect((await put({ draining: false })).status).toBe(200);
    const target = { type: "app-settings", id: "workflow-drain", metadata: NOTHING };
    expect(audited).toEqual([{ action: "workflow.drain.start", target }, { action: "workflow.drain.end", target }]);
  });

  it("[TC-PDAUTO-527] over MCP it needs the admin tier of a server administrator, for the read too, and each real change is audited once", async () => {
    const h = await drainFixture();
    for (const [who, code] of [[{ tier: "operate" }, "MCP_TIER_INSUFFICIENT"], [{ serverAdmin: false }, "ADMIN_REQUIRED"]] as const) {
      const { gateway } = mcp(h, who);
      for (const call of [() => gateway.workflowDrain(), () => gateway.workflowDrainSet(true)]) expect(await call().then(() => "allowed", (error: { code?: string }) => error.code)).toBe(code);
    }
    expect((await h.turn.read()).on).toBe(false);
    const { gateway, audited } = mcp(h);
    expect(await gateway.workflowDrainSet(true)).toMatchObject({ changed: true, state: "ready", by: "Kim" });
    expect(await gateway.workflowDrainSet(true)).toMatchObject({ changed: false, state: "ready" });
    expect(await gateway.workflowDrain()).toMatchObject({ state: "ready", by: "Kim" });
    expect(audited).toEqual([{ tool: "workflow_drain_set", target: { type: "app-settings", id: "workflow-drain" }, metadata: { draining: true, ...NOTHING } }]);
    expect(await new DrainSwitch(h.db.manager).read()).toMatchObject({ on: true, by: "Kim" });
    expect(await refusalOf(gateway.workflowDrain())).toMatchObject({ code: "none" });
  });
});

describe("[TC-PDAUTO-578] a turn of the drain is audited once, whatever fails after it", () => {
  const target = { type: "app-settings", id: "workflow-drain" };
  /** What goes wrong once the switch is turned, and what the entry can still say. */
  const failures: [string, (h: DrainFixture) => { mockRestore(): void }, object][] = [
    ["the queue", (h) => spyOn(h.engine, "drainTurned").mockRejectedValue(new Error("the queue is gone")), NOTHING],
    ["the count", (h) => spyOn(h.serverDrain, "view").mockRejectedValue(new Error("the database is gone")), {}],
  ];

  it.each(failures)("[TC-PDAUTO-578] over REST, when %s fails", async (_what, breaks, counts) => {
    const h = await drainFixture();
    const { audited, put } = rest(h);
    const expected: unknown[] = [];
    for (const draining of [true, false]) {
      const broken = breaks(h);
      expect((await put({ draining })).status).toBe(500);
      broken.mockRestore();
      expect((await h.turn.read()).on).toBe(draining);
      // The next try finds it made and adds no entry.
      expect((await put({ draining })).status).toBe(200);
      expected.push({ action: `workflow.drain.${draining ? "start" : "end"}`, target: { ...target, ...(counts === NOTHING ? { metadata: NOTHING } : {}) } });
      expect(audited).toEqual(expected as never);
    }
  });

  it.each(failures)("[TC-PDAUTO-578] over MCP, when %s fails", async (_what, breaks, counts) => {
    const h = await drainFixture();
    const { gateway, audited } = mcp(h);
    const broken = breaks(h);
    await expect(gateway.workflowDrainSet(true)).rejects.toThrow("is gone");
    broken.mockRestore();
    expect(await gateway.workflowDrainSet(true)).toMatchObject({ changed: false, state: "ready" });
    expect(audited).toEqual([{ tool: "workflow_drain_set", target, metadata: { draining: true, ...counts } }]);
  });
});
