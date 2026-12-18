import { describe, expect, it } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import { automationHttpPlugin } from "../automation/automation.http";
import type { AuthSession } from "../auth/auth.service";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { who } from "../shares/share-world";
import { SHARES } from "../shares/shares.http";
import { VM } from "../vm/vm.module-key";
import { vmHttpPlugin } from "../vm/vm.http";
import { WORKFLOWS, type WorkflowServices } from "../workflows/workflow.module-key";
import { workflowHttpPlugin } from "../workflows/workflow.http";
import { hostNotFound, workflowNotFound } from "./access";
import { ROUTE_LEVELS } from "./access-levels";

/**
 * Every route a share can open, asked by a person who reaches the resource only through a share: each must
 * ask the access decision about that very resource before anything else answers. The decision here records
 * the question and refuses, so a route that answers anything but that refusal, or never asks, opened the
 * resource some other way (its caller's own scope, `resolveScopeId()`, alone).
 *
 * The services past the decision are stand-ins that answer anything; the decision is the one thing real.
 */
const HOST = "00000000-0000-4000-8000-0000000000a1";
const WORKFLOW = "00000000-0000-4000-8000-0000000000b1";
const RUN = "00000000-0000-4000-8000-0000000000c1";
const STEP = "00000000-0000-4000-8000-0000000000d1";
const SESSION_KEY = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000f1";

/** What every stand-in answers: one record that names the shared host, workflow, run and step. */
const RECORD = {
  id: OTHER, hostId: HOST, workflowId: WORKFLOW, runId: RUN, stepId: STEP, organizationId: "personal:owner", sessionKey: SESSION_KEY,
  status: "waiting", startedBy: "owner", ownerId: "owner", name: "x", label: "x", version: 1, currentVersion: 1, approvers: [],
};

/** The member's own scope (`resolveScopeId()`), where nothing of the owner's is: a stand-in asked in it answers 404 as the real services do. */
const MEMBER_SCOPE = "personal:member";

/**
 * A stand-in whose every property is another stand-in, and whose every call answers `RECORD`, except in the member's own scope.
 * Each call is written down by the name it was called by (`placeOfRun`, `fileTransfers.create`), so a test can say which ran.
 */
type Call = { name: string; own: boolean };
const touched: { calls: Call[] } = { calls: [] };
function anything(name = ""): unknown {
  const target = (): void => undefined;
  return new Proxy(target, {
    get: (_target, key) => (key === "then" ? undefined : anything(name ? `${name}.${String(key)}` : String(key))),
    apply: (_target, _this, args: unknown[]) => touched.calls.push({ name, own: args.includes(MEMBER_SCOPE) }) && args.includes(MEMBER_SCOPE)
      ? Promise.reject(new AppException("NOT_FOUND", "Not found", 404))
      : Promise.resolve(RECORD),
  });
}

/** `extra` over a stand-in: the named properties are these, every other one is a stand-in. */
function standIn<T extends object>(extra: T): T {
  return new Proxy(extra, { get: (target, key) => (key in target ? target[key as keyof T] : anything(String(key))) });
}

type Asked = { method: "host" | "session" | "workflow"; id: string };

function application(asked: Asked[]): Elysia {
  const refuse = (method: Asked["method"]) => async (_session: unknown, id: string): Promise<never> => {
    asked.push({ method, id });
    touched.calls.push({ name: `access.${method}`, own: false });
    throw method === "workflow" ? workflowNotFound() : hostNotFound();
  };
  const access = { host: refuse("host"), session: refuse("session"), workflow: refuse("workflow"), ownScope: async () => false, sharingOn: async () => true };
  const member = who("member") as unknown as AuthSession;
  const services = new ServiceRegistry();
  services.register(PDMUX, standIn({
    access,
    database: { assertReady: (): void => undefined },
    auth: standIn({ requireSession: async () => member, requireAdmin: async () => member, session: async () => member }),
    audit: standIn({ recordRequest: async () => undefined, record: async () => undefined }),
  }) as unknown as PdmuxServices);
  services.register(SHARES, anything("shares") as never);
  services.register(VM, anything("vm") as never);
  services.register(WORKFLOWS, { service: anything("service"), engine: anything("engine"), enabled: async () => true, isServerAdmin: async () => false } as unknown as WorkflowServices);
  const context = { services } as AppContext;
  return new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code } };
      }
      return undefined;
    })
    .use(pdmuxHttpPlugin(context))
    .use(vmHttpPlugin(context))
    .use(workflowHttpPlugin(context))
    .use(automationHttpPlugin(context)) as unknown as Elysia;
}

/** The route's path with its parameters named: the shared host, workflow, run and step, and other ids. */
function pathOf(route: string): string {
  return route.split(" ")[1]!
    .replace(":hostId", HOST).replace(":workflowId", WORKFLOW).replace(":runId", RUN).replace(":stepId", STEP)
    .replace(":version", "1").replace(/:[A-Za-z]+/g, OTHER);
}

/** The resource the decision must be asked about: the host in the path, else the workflow (a run's and a step's included). */
function resourceOf(route: string): string {
  return route.includes(":hostId") ? HOST : WORKFLOW;
}

const HTTP_ROUTES = Object.keys(ROUTE_LEVELS).filter((route) => !route.startsWith("WS "));

type Answer = { status: number; body: string; asked: Asked[]; touched: Call[] };

/** What most routes take: a query naming a folder and a session, and a body the routes that ignore it never read. */
const GENERIC_BODY = { sessionKey: SESSION_KEY, backend: "native", session: "main", inputs: {} };
const NATIVE = { backend: "native", sessionId: SESSION_KEY };

/**
 * A body each route accepts, for the routes whose own check refuses `GENERIC_BODY`: with it the request is one a member
 * could really send, so what answers is the access decision and not the body's check.
 */
const BODIES: Readonly<Record<string, object>> = {
  "POST /hosts/:hostId/file-transfers": { id: OTHER, direction: "upload", basePath: "/", selection: ["notes.txt"] },
  "POST /hosts/:hostId/file-transfers/:id/manifest": { entries: [{ id: OTHER, path: "notes.txt", kind: "file", size: 1, fingerprint: "f", modified: "2026-12-18T00:00:00Z" }] },
  "POST /hosts/:hostId/file-transfers/:id/control": { action: "pause" },
  "POST /hosts/:hostId/file-transfers/:id/entries/:entryId/decision": { action: "skip" },
  "POST /hosts/:hostId/vm/power": { action: "reboot" },
  "POST /terminal/:hostId/sessions/screen": NATIVE,
  "POST /terminal/:hostId/sessions/send": { ...NATIVE, text: "ls" },
  "POST /terminal/:hostId/sessions/keys": { ...NATIVE, keys: ["enter"] },
  "POST /terminal/:hostId/sessions/start": { ...NATIVE, program: "claude" },
  "POST /terminal/:hostId/sessions/lease": NATIVE,
  "POST /terminal/:hostId/sessions/automation": { ...NATIVE, enabled: true },
  "POST /workflows/:workflowId/runs": { inputs: {} },
  "POST /workflows/runs/:runId/cancel": { revision: 0 },
  "POST /workflows/approvals/:stepId": { option: "go" },
  "PUT /workflows/:workflowId": { definition: {} },
  "PATCH /workflows/:workflowId": { enabled: false },
  "POST /workflows/:workflowId/trace": { version: 1 },
  "POST /workflows/:workflowId/node-runs": { nodeId: "ask" },
};

/**
 * The calls that find where a resource lives: a run's and an approval step's workflow, a workflow's scope. They read no
 * content and change nothing. Before the decision they are the only calls a route may make; after it refuses, a route
 * acts only in the caller's own scope (where the stand-ins answer 404, as the real services do for an id they do not have).
 */
const FINDS_THE_RESOURCE: ReadonlySet<string> = new Set(["service.placeOfRun", "service.placeOfStep", "service.placeOfWorkflow"]);

async function ask(route: string, resource: (route: string) => string = pathOf, body: object = BODIES[route] ?? GENERIC_BODY): Promise<Answer> {
  const asked: Asked[] = [];
  const app = application(asked);
  const [method] = route.split(" ") as [string];
  const query = `?path=%2F&sessionKey=${SESSION_KEY}&session=${SESSION_KEY}&backend=native`;
  touched.calls = [];
  const response = await app.handle(new Request(`http://localhost${resource(route)}${query}`, {
    method,
    headers: { "content-type": "application/json", origin: "http://localhost" },
    ...(method === "GET" || method === "DELETE" ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: response.status, body: await response.text(), asked, touched: [...touched.calls] };
}

/** The same route about ids nothing has. */
const missing = (route: string): string => pathOf(route).replaceAll(HOST, OTHER).replaceAll(WORKFLOW, OTHER).replaceAll(RUN, OTHER).replaceAll(STEP, OTHER);

/** Served only with the desktop's services (`DESKTOP`), which these stand-ins leave out; the route is `home`. */
const DESKTOP_ONLY = ["PUT /hosts/:hostId/desktop-link"];

describe("every route a share can open goes through the access decision", () => {
  const routes = HTTP_ROUTES.filter((one) => !DESKTOP_ONLY.includes(one));

  it("[TC-PDTEAM-019] each asks the decision about its own resource as a shared person, and none opens it any other way", async () => {
    const wrong: string[] = [];
    for (const route of routes) {
      const answer = await ask(route);
      const decided = answer.asked.some((question) => question.id === resourceOf(route));
      // The decision refuses, so the route answers its 404; anything else came from past the decision, or from a check before it.
      if (answer.status !== 404 || !decided) wrong.push(`${route} -> ${answer.status}, asked ${JSON.stringify(answer.asked)}`);
    }
    expect(wrong).toEqual([]);
    // Every body in the list is still needed: a route that takes the generic body again needs no line of its own.
    const spare: string[] = [];
    for (const route of Object.keys(BODIES)) if ((await ask(route, pathOf, GENERIC_BODY)).status === 404) spare.push(route);
    expect(spare).toEqual([]);
    // The terminal socket names its host in a frame, not a path: `team-terminal.spec.ts` drives it through the decision.
    expect(Object.keys(ROUTE_LEVELS).filter((route) => !HTTP_ROUTES.includes(route))).toEqual(["WS /terminal/ws"]);
  });

  it("[TC-PDTEAM-186] a person outside the share hears the 404 of an id nothing has, and no service runs before the decision but the one that finds the resource", async () => {
    const wrong: string[] = [];
    for (const route of routes) {
      const shared = await ask(route);
      const none = await ask(route, missing);
      if (shared.status !== none.status || shared.body !== none.body) wrong.push(`${route}: ${shared.status} ${shared.body} vs ${none.status} ${none.body}`);
      const decision = shared.touched.findIndex((call) => call.name.startsWith("access."));
      const before = shared.touched.slice(0, decision).filter((call) => !FINDS_THE_RESOURCE.has(call.name));
      const after = shared.touched.slice(decision + 1).filter((call) => !call.name.startsWith("access.") && !FINDS_THE_RESOURCE.has(call.name) && !call.own);
      if (decision < 0 || before.length > 0) wrong.push(`${route} called ${before.map((call) => call.name).join(", ")} before the decision`);
      if (after.length > 0) wrong.push(`${route} called ${after.map((call) => call.name).join(", ")} outside the caller's own scope after the decision refused`);
    }
    expect(wrong).toEqual([]);
  });
});
