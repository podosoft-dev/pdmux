import { afterEach, describe, expect, it } from "bun:test";
import { MemoryCacheStore } from "@podosoft/podokit-runtime";

import { RESOLVED_SESSIONS, ResolvedSessions, ServiceRegistry } from "../core/services";
import { RateLimitIdentity, SessionUsers } from "../rate-limit/rate-limit.identity";
import { CacheRateLimitStorage, RateLimiter } from "../rate-limit/rate-limit.module";
import { engineFlow, HOST } from "./engine.fixture";
import { TRACE_BODY_MAX } from "./trace-input";
import { cleanFixtures, fixture, ORG, withKey, type Fixture } from "./workflow-http.fixture";
import { WORKFLOW_NODE_RUN_BUDGET } from "./workflow.contract";

/** `POST /workflows/:workflowId/node-runs`: one judge node run by itself, by a person signed in. */

afterEach(cleanFixtures);

const OWNER = { id: "owner", name: "Owner", canManage: true };
const flow = (prompt = "Is {{ nodes.read.output.stdout }} ready?"): Record<string, unknown> => engineFlow([
  { id: "read", type: "host.exec", config: { hostId: HOST, command: "git", args: [] } },
  { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt, choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } },
], [["start", "read"], ["read", "judge"]]);
const saved = async (f: Fixture): Promise<string> => (await f.service.create(ORG, OWNER, flow())).id;
const ask = (f: Fixture, id: string, body: unknown): Promise<Response> => f.handle(`/workflows/${id}/node-runs`, JSON.stringify(body));
const codeOf = async (response: Response): Promise<[number, string | undefined]> => [response.status, ((await response.json()) as { error?: { code?: string } }).error?.code];
const body = { nodeId: "judge", outputs: [{ nodeId: "read", output: { stdout: "a secret plan" } }] };

describe("[TC-PDFLOW-853] the route that runs one node", () => {
  it("[TC-PDFLOW-853] answers the run it recorded, and its audit names the node and no value", async () => {
    const f = await fixture();
    const id = await saved(f);
    const response = await ask(f, id, { ...body, definition: flow("DRAFTED {{ nodes.read.output.stdout }}"), subject: "acme/app#7", subjectUrl: "https://example.test/7" });
    expect(response.status).toBe(202);
    const { run } = (await response.json()) as { run: { id: string; onlyNodeId: string; dryRun: boolean } };
    expect(run).toMatchObject({ onlyNodeId: "judge", dryRun: true });
    expect(f.queued).toEqual([run.id]);
    const entry = f.audited.find((each) => each.action === "workflow.node-run");
    expect(entry?.target).toEqual({ type: "workflow", id, metadata: { runId: run.id, nodeId: "judge", draft: true } });
    expect(JSON.stringify(entry)).not.toContain("secret");
  });

  it("[TC-PDFLOW-856] refuses a body it does not know, an output with a branch and one past the size a trace takes", async () => {
    const f = await fixture();
    const id = await saved(f);
    expect(await codeOf(await ask(f, id, { ...body, prompt: "x" }))).toEqual([400, "VALIDATION_ERROR"]);
    expect(await codeOf(await ask(f, id, { nodeId: "judge", outputs: [{ nodeId: "read", branch: "success" }] }))).toEqual([400, "VALIDATION_ERROR"]);
    expect(await codeOf(await ask(f, id, { ...body, outputs: [{ nodeId: "read", output: { stdout: "x".repeat(TRACE_BODY_MAX) } }] }))).toEqual([413, "PAYLOAD_TOO_LARGE"]);
    expect(f.queued).toEqual([]);
  });

  it("[TC-PDFLOW-867] refuses a second while one is open", async () => {
    const f = await fixture();
    const id = await saved(f);
    expect((await ask(f, id, body)).status).toBe(202);
    expect(await codeOf(await ask(f, id, body))).toEqual([409, "NODE_RUN_BUSY"]);
    expect(f.queued).toHaveLength(1);
  });
});

describe("[TC-PDFLOW-864] a personal API key may not run a node", () => {
  it("[TC-PDFLOW-864] refuses a key of every tier and right, and lets its person through", async () => {
    const f = await fixture();
    const id = await saved(f);
    const person = f.state.session;
    for (const [scopes, tier] of [[[], "write"], [["workflow:approve"], "write"], [["admin"], "write"], [[], "read"]] as Array<[string[], "read" | "write"]>) {
      withKey(f, "key-w", "deploy script", scopes, tier);
      expect((await codeOf(await ask(f, id, body)))[0], `${tier} ${scopes.join()}`).toBe(403);
    }
    withKey(f, "key-w", "deploy script");
    expect(await codeOf(await ask(f, id, body))).toEqual([403, "NODE_RUN_NEEDS_PERSON"]);
    expect(f.queued).toEqual([]);
    f.state.session = person;
    expect((await ask(f, id, body)).status).toBe(202);
  });
});

describe("[TC-PDFLOW-870] how often", () => {
  it("[TC-PDFLOW-870] the eleventh of a minute is refused, and starting the workflow has its own count", async () => {
    const services = new ServiceRegistry();
    services.register(RESOLVED_SESSIONS, new ResolvedSessions());
    const limiter = new RateLimiter(
      { keyPrefix: "pdmux:test:node-run", ttlSeconds: 60, limit: 1000, authTtlSeconds: 60, authLimit: 1000, runtimeLimit: 1000, storageTimeoutMs: 1000, unavailableRetryAfterSeconds: 1 },
      new RateLimitIdentity({ isValid: () => false } as never, services, "node-run-budget-test-secret-32-characters-long", new SessionUsers()),
      new CacheRateLimitStorage(new MemoryCacheStore()),
    );
    limiter.routes.register(WORKFLOW_NODE_RUN_BUDGET);
    const post = (path: string): Promise<unknown> => limiter.enforce({ request: new Request(`http://localhost/workflows/${crypto.randomUUID()}/${path}`, { method: "POST" }), clientAddress: "203.0.113.9", setHeader: () => undefined } as never);
    for (let index = 0; index < 10; index += 1) await post("node-runs");
    expect(await post("node-runs").then(() => null, (error: unknown) => error)).toMatchObject({ code: "RATE_LIMIT_EXCEEDED", statusCode: 429 });
    await post("runs");
  });
});
