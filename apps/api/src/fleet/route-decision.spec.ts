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
  status: "waiting", startedBy: "owner", ownerId: "owner", name: "x", label: "x", version: 1, currentVersion: 1,
};

/** The member's own scope (`resolveScopeId()`), where nothing of the owner's is: a stand-in asked in it answers 404 as the real services do. */
const MEMBER_SCOPE = "personal:member";

/** A stand-in whose every property is another stand-in, and whose every call answers `RECORD`, except in the member's own scope. */
const touched = { calls: 0 };
function anything(): unknown {
  const target = (): void => undefined;
  return new Proxy(target, {
    get: (_target, key) => (key === "then" ? undefined : anything()),
    apply: (_target, _this, args: unknown[]) => (touched.calls += 1) && args.includes(MEMBER_SCOPE)
      ? Promise.reject(new AppException("NOT_FOUND", "Not found", 404))
      : Promise.resolve(RECORD),
  });
}

/** `extra` over a stand-in: the named properties are these, every other one is a stand-in. */
function standIn<T extends object>(extra: T): T {
  return new Proxy(extra, { get: (target, key) => (key in target ? target[key as keyof T] : anything()) });
}

type Asked = { method: "host" | "session" | "workflow"; id: string };

function application(asked: Asked[]): Elysia {
  const refuse = (method: Asked["method"]) => async (_session: unknown, id: string): Promise<never> => {
    asked.push({ method, id });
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
  services.register(SHARES, anything() as never);
  services.register(VM, anything() as never);
  services.register(WORKFLOWS, { service: anything(), engine: anything(), enabled: async () => true, isServerAdmin: async () => false } as unknown as WorkflowServices);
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

type Answer = { status: number; body: string; asked: Asked[]; touched: number };

async function ask(route: string, resource: (route: string) => string = pathOf): Promise<Answer> {
  const asked: Asked[] = [];
  const app = application(asked);
  const [method] = route.split(" ") as [string];
  const query = `?path=%2F&sessionKey=${SESSION_KEY}&session=${SESSION_KEY}&backend=native`;
  touched.calls = 0;
  const response = await app.handle(new Request(`http://localhost${resource(route)}${query}`, {
    method,
    headers: { "content-type": "application/json", origin: "http://localhost" },
    ...(method === "GET" || method === "DELETE" ? {} : { body: JSON.stringify({ sessionKey: SESSION_KEY, backend: "native", session: "main", inputs: {} }) }),
  }));
  return { status: response.status, body: await response.text(), asked, touched: touched.calls };
}

/** The same route about ids nothing has. */
const missing = (route: string): string => pathOf(route).replaceAll(HOST, OTHER).replaceAll(WORKFLOW, OTHER).replaceAll(RUN, OTHER).replaceAll(STEP, OTHER);

/** Served only with the desktop's services (`DESKTOP`), which these stand-ins leave out; the route is `home`. */
const DESKTOP_ONLY = ["PUT /hosts/:hostId/desktop-link"];

describe("every route a share can open goes through the access decision", () => {
  it("[TC-PDTEAM-019] each asks the decision about its own resource as a shared person, and none opens it any other way", async () => {
    const wrong: string[] = [];
    const checkedFirst: string[] = [];
    for (const route of HTTP_ROUTES.filter((one) => !DESKTOP_ONLY.includes(one))) {
      const answer = await ask(route);
      const decided = answer.asked.some((question) => question.id === resourceOf(route));
      // Nothing past the decision answers: a refusal of the request itself (400, 422) or the decision's 404.
      if (answer.status < 400 || answer.status >= 500) wrong.push(`${route} -> ${answer.status}, asked ${answer.asked.length}`);
      else if (!decided) {
        // A body or query refused before the decision is asked: it must touch no service and answer the same for a resource that does not exist.
        const none = await ask(route, missing);
        if (answer.touched !== 0 || ![400, 422].includes(answer.status) || none.status !== answer.status || none.body !== answer.body) wrong.push(`${route} -> ${answer.status} without the decision`);
        else checkedFirst.push(route);
      }
    }
    expect(wrong).toEqual([]);
    // Most routes reach the decision with this request; the rest refused its body first (listed in the report).
    expect(checkedFirst.length).toBeLessThan(HTTP_ROUTES.length / 4);
    // The terminal socket names its host in a frame, not a path: `team-terminal.spec.ts` drives it through the decision.
    expect(Object.keys(ROUTE_LEVELS).filter((route) => !HTTP_ROUTES.includes(route))).toEqual(["WS /terminal/ws"]);
  });
});
