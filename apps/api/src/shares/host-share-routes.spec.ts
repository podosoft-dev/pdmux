import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import type { AuthSession } from "../auth/auth.service";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { DESKTOP } from "../desktop/desktop.module";
import { ROUTE_LEVELS } from "../fleet/access-levels";
import { Host } from "../hosts/host.entity";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { VM } from "../vm/vm.module-key";
import { vmHttpPlugin } from "../vm/vm.http";
import { actor, shareWorld, who } from "./share-world";
import { SHARES } from "./shares.http";

/**
 * The host routes behind the real access decision and the real share rows (SQLite), with the services
 * past the decision faked: each records the scope it was asked in, which is what the decision chose.
 */

let world: Awaited<ReturnType<typeof shareWorld>>;
let shared = "";
let ownBox = "";
const reached: { what: string; scope: unknown; args: unknown[] }[] = [];
const audited: { action: string; target: Record<string, unknown> }[] = [];
let moveFails = false;
/** Whether host views carry a session with an AI CLI's transcript path and the agent's own file, as a live host's do. */
let withPaths = false;
const TRANSCRIPT = "/home/owner/.claude/projects/work/c1.jsonl";
const AGENT_FILE = "/home/owner/.local/bin/pdmux-agent";
const GIT_ERROR = "fatal: detected dubious ownership in repository at '/srv/owner-checkout'";
const REPO = { id: "00000000-0000-4000-8000-000000000009", hostId: "", path: "/home/owner/src/app", name: "app", branch: "main", error: GIT_ERROR };
const PLAN = "/home/owner/.claude/plans/ship-it.md";

const SESSIONS: Record<string, AuthSession> = {
  owner: who("owner") as unknown as AuthSession,
  member: who("member") as unknown as AuthSession,
  stranger: who("stranger") as unknown as AuthSession,
  "member-key": who("member", { apiKey: true }) as unknown as AuthSession,
  "member-org-key": who("member", { apiKey: true, activeOrganizationId: "org-1" }) as unknown as AuthSession,
};

function recorder(what: string, answer: (scope: unknown, ...rest: unknown[]) => unknown = () => ({ id: shared, label: "x", name: "x", provider: { name: "p" } })) {
  return mock(async (scope: unknown, ...rest: unknown[]) => {
    reached.push({ what, scope, args: rest });
    return answer(scope, ...rest);
  });
}

async function hostIn(scope: unknown, id: unknown): Promise<{ id: string; label: string; sortOrder: number; services: unknown[] }> {
  const row = await world.db.getRepository(Host).findOne({ where: { id: String(id), organizationId: String(scope) } });
  if (!row) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
  return {
    id: row.id, label: row.label, sortOrder: row.sortOrder, services: [],
    ...(withPaths ? {
      hookState: { bin: AGENT_FILE, installed: true },
      sessions: [{ name: "main", backend: "native", sessionId: "00000000-0000-4000-8000-00000000a001", attached: 0, windows: 1,
        activity: { state: "waiting", source: "hook", program: "claude", conversation: { id: "c1", transcript: TRANSCRIPT }, ask: { kind: "plan", text: "Ship it?", path: PLAN } } }],
    } : {}),
  };
}

function application(desktop = false): Elysia {
  const services = new ServiceRegistry();
  const pdmux = {
    dataSource: world.db,
    database: { assertReady: (): void => undefined },
    auth: { requireSession: async (request: Request) => SESSIONS[request.headers.get("x-who") ?? ""] ?? SESSIONS.owner },
    audit: { recordRequest: mock(async (action: string, _request: Request, _session: AuthSession, target: Record<string, unknown>) => { audited.push({ action, target }); }), record: mock(async () => undefined) },
    access: world.access,
    hosts: {
      list: async (scope: string) => Promise.all((await world.db.getRepository(Host).find({ where: { organizationId: scope } })).map((row) => hostIn(scope, row.id))),
      getView: hostIn,
      get: hostIn,
      update: recorder("hosts.update"),
      remove: recorder("hosts.remove"),
      setEnabled: recorder("hosts.setEnabled"),
      move: mock(async (scope: string, id: string) => {
        reached.push({ what: "hosts.move", scope, args: [id] });
        if (moveFails) throw new AppException("HOST_ALREADY_IN_SCOPE", "This host is already in that account", 409);
        await world.db.getRepository(Host).update({ id }, { organizationId: "personal:stranger" });
        return { id, label: "moved" };
      }),
    },
    hostServices: { list: recorder("hostServices.list", () => []), create: recorder("hostServices.create") },
    cloudflare: { listForHost: recorder("cloudflare.listForHost", () => []) },
    git: { listRepos: recorder("git.listRepos", () => (withPaths ? [REPO] : [])), graph: recorder("git.graph", () => ({ repo: REPO, refs: [], commits: [] })), workingDiff: recorder("git.workingDiff") },
    fleetSettings: { resolve: async () => ({ metricStepSec: 60 }) },
    metrics: { series: async () => ({}), latest: async () => null },
    agentFiles: { list: recorder("agentFiles.list"), remove: recorder("agentFiles.remove", () => ({ error: null })), put: recorder("agentFiles.put", () => ({ error: null })) },
    fileTransfers: { list: mock(async (owner: Record<string, unknown>) => { reached.push({ what: "fileTransfers.list", scope: owner.organizationId, args: [owner] }); return []; }) },
    agentRegistry: { isConnected: () => true, sendToHost: (hostId: string) => reached.push({ what: "agent.collect", scope: null, args: [hostId] }) },
    agentAck: { ackAllRepos: async () => 0 },
    agentTokens: { list: recorder("agentTokens.list", () => []) },
    agentUpdates: { updateHost: recorder("agentUpdates.updateHost") },
    hostMcpKeys: { list: recorder("hostMcpKeys.list", () => []) },
  } as unknown as PdmuxServices;
  services.register(PDMUX, pdmux);
  services.register(SHARES, world.shares);
  services.register(VM, { operations: { power: recorder("vm.power") }, machines: { link: recorder("vm.link") } } as never);
  if (desktop) services.register(DESKTOP, { views: (_session: unknown, hosts: unknown[]) => hosts, shownFrom: async () => null, forward: () => undefined, release: () => undefined } as never);
  const context = { services } as AppContext;
  return new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { success: false, error: { code: error.code, message: error.message, statusCode: error.statusCode } };
      }
      return undefined;
    })
    .use(pdmuxHttpPlugin(context))
    .use(vmHttpPlugin(context)) as unknown as Elysia;
}

async function ask(as: string, method: string, path: string, body?: unknown, desktop = false): Promise<{ status: number; code?: string; json: unknown }> {
  const response = await application(desktop).handle(new Request(`http://localhost${path}`, {
    method, headers: { "x-who": as, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const text = await response.text();
  const json = text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) as unknown : text;
  return { status: response.status, code: (json as { error?: { code?: string } }).error?.code, json };
}

const scopesOf = (what: string): unknown[] => reached.filter((entry) => entry.what === what).map((entry) => entry.scope);

beforeEach(async () => {
  world = await shareWorld();
  reached.length = 0;
  audited.length = 0;
  moveFails = false;
  withPaths = false;
  shared = await world.host("personal:owner", "owner-box");
  ownBox = await world.host("personal:member", "my-box");
});
afterEach(async () => world.close());

async function shareAt(level: "view" | "operate"): Promise<string> {
  return (await world.shares.create(SESSIONS.owner, actor("owner"), { resourceType: "host", hostId: shared, teamId: "t1", level, confirmOperate: true })).id;
}

describe("what a host view shows through a share", () => {
  const sessionOf = (view: unknown): Record<string, unknown> => ((view as { sessions: { activity: { conversation: Record<string, unknown> } }[] }).sessions[0]?.activity.conversation ?? {});
  const sharedIn = (list: unknown): unknown => (list as { id: string }[]).find((host) => host.id === shared);

  it("[TC-PDTEAM-048] at view the list and the host have no transcript path and no agent file; at operate and to the owner they do", async () => {
    withPaths = true;
    await shareAt("view");
    for (const view of [sharedIn((await ask("member", "GET", "/hosts")).json), (await ask("member", "GET", `/hosts/${shared}`)).json]) {
      expect(sessionOf(view)).toEqual({ id: "c1" });
      expect((view as { hookState: Record<string, unknown> }).hookState).toEqual({ installed: true });
      expect(JSON.stringify(view)).not.toContain("/home/owner");
    }
    await shareAt("operate");
    for (const view of [sharedIn((await ask("member", "GET", "/hosts")).json), (await ask("member", "GET", `/hosts/${shared}`)).json]) {
      expect(sessionOf(view)).toEqual({ id: "c1", transcript: TRANSCRIPT });
      expect((view as { hookState: Record<string, unknown> }).hookState).toEqual({ bin: AGENT_FILE, installed: true });
    }
    for (const view of [sharedIn((await ask("owner", "GET", "/hosts")).json), (await ask("owner", "GET", `/hosts/${shared}`)).json]) {
      expect(sessionOf(view)).toEqual({ id: "c1", transcript: TRANSCRIPT });
    }
  });

  it("[TC-PDTEAM-170] at view the repository list and a repository have no absolute path; at operate and to the owner they do", async () => {
    withPaths = true;
    const answers = async (as: string): Promise<unknown[]> => [
      (await ask(as, "GET", `/hosts/${shared}/repos`)).json,
      (await ask(as, "GET", `/hosts/${shared}/repos/${REPO.id}`)).json,
    ];
    await shareAt("view");
    const atView = await answers("member");
    expect(JSON.stringify(atView)).not.toContain(REPO.path);
    expect(JSON.stringify(atView)).toContain('"name":"app"');
    await shareAt("operate");
    expect(JSON.stringify(await answers("member"))).toContain(REPO.path);
    expect(JSON.stringify(await answers("owner"))).toContain(REPO.path);
  });

  it("[TC-PDTEAM-176] at view no git error and no plan file path; at operate and to the owner they are there", async () => {
    withPaths = true;
    const answers = async (as: string): Promise<string> => JSON.stringify([
      (await ask(as, "GET", `/hosts/${shared}/repos`)).json,
      (await ask(as, "GET", `/hosts/${shared}/repos/${REPO.id}`)).json,
      sharedIn((await ask(as, "GET", "/hosts")).json),
      (await ask(as, "GET", `/hosts/${shared}`)).json,
    ]);
    await shareAt("view");
    const atView = await answers("member");
    expect({ error: atView.includes("dubious ownership"), plan: atView.includes(PLAN), ask: atView.includes('"kind":"plan"') }).toEqual({ error: false, plan: false, ask: true });
    await shareAt("operate");
    for (const as of ["member", "owner"]) {
      const text = await answers(as);
      expect([as, text.includes("dubious ownership"), text.includes(PLAN)]).toEqual([as, true, true]);
    }
  });

  it("[TC-PDTEAM-047] at view the host's reads ask nothing of its tokens, keys or enrolment, and the answers name none", async () => {
    withPaths = true;
    await shareAt("view");
    const answers = [(await ask("member", "GET", "/hosts")).json];
    for (const path of ["", "/services", "/exposures", "/metrics", "/repos"]) answers.push((await ask("member", "GET", `/hosts/${shared}${path}`)).json);
    expect(JSON.stringify(answers)).not.toMatch(/token|secret|enrol|apiKey|mcpKey|password/i);
    expect([...scopesOf("agentTokens.list"), ...scopesOf("hostMcpKeys.list")]).toEqual([]);
  });
});

describe("a host shared at view", () => {
  it("[TC-PDTEAM-038][TC-PDTEAM-051] lists and shows the host as its owner's scope has it, with the team and the level", async () => {
    await shareAt("view");
    const list = await ask("member", "GET", "/hosts");
    expect(list.json).toEqual([
      { id: ownBox, label: "my-box", sortOrder: 0, services: [], sharing: { origin: "personal" } },
      { id: shared, label: "owner-box", sortOrder: 0, services: [], sharing: { origin: "team", share: { teamId: "t1", teamName: "Team t1", level: "view" } } },
    ]);
    for (const path of ["", "/services", "/exposures", "/metrics", "/repos"]) {
      expect((await ask("member", "GET", `/hosts/${shared}${path}`)).status).toBe(200);
    }
    expect([...scopesOf("hostServices.list"), ...scopesOf("cloudflare.listForHost"), ...scopesOf("git.listRepos")]).toEqual(["personal:owner", "personal:owner", "personal:owner"]);
  });

  it("[TC-PDTEAM-039][TC-PDTEAM-040][TC-PDTEAM-042] refuses diffs, files, transfers, collecting and power, and touches nothing", async () => {
    await shareAt("view");
    const refused = [
      ["GET", `/hosts/${shared}/repos/00000000-0000-4000-8000-000000000009/working-diff`],
      ["GET", `/hosts/${shared}/files?path=a`],
      ["POST", `/hosts/${shared}/files/upload?path=a`],
      ["DELETE", `/hosts/${shared}/files?path=a`],
      ["GET", `/hosts/${shared}/file-transfers`],
      ["POST", `/hosts/${shared}/collect`, { what: "heartbeat" }],
      ["POST", `/hosts/${shared}/vm/power`, { action: "start" }],
    ] as const;
    for (const [method, path, body] of refused) {
      expect({ path, ...(await ask("member", method, path, body)) }).toMatchObject({ path, status: 403, code: "SHARE_LEVEL_TOO_LOW" });
    }
    expect(reached).toEqual([]);
  });
});

describe("a host shared at operate", () => {
  it("[TC-PDTEAM-043] reads and removes files, collects and powers on, in the owner's scope", async () => {
    await shareAt("operate");
    for (const [method, path, body] of [
      ["GET", `/hosts/${shared}/files?path=a`],
      ["DELETE", `/hosts/${shared}/files?path=a`],
      ["POST", `/hosts/${shared}/collect`, { what: "heartbeat" }],
      ["POST", `/hosts/${shared}/vm/power`, { action: "start" }],
    ] as const) {
      expect({ path, status: (await ask("member", method, path, body)).status }).toEqual({ path, status: method === "POST" && path.endsWith("power") ? 202 : 200 });
    }
    expect([...scopesOf("agentFiles.list"), ...scopesOf("agentFiles.remove"), ...scopesOf("vm.power")]).toEqual(["personal:owner", "personal:owner", "personal:owner"]);
    expect(scopesOf("agent.collect").length).toBe(1);
  });

  it("[TC-PDTEAM-044] a forced power-off stays with the owner", async () => {
    await shareAt("operate");
    expect(await ask("member", "POST", `/hosts/${shared}/vm/power`, { action: "stop" })).toMatchObject({ status: 403 });
    expect(reached).toEqual([]);
  });

  it("[TC-PDTEAM-045][TC-PDTEAM-046] the host's set-up, its tokens, keys, agent and VM link are refused and nothing changes", async () => {
    await shareAt("operate");
    for (const [method, path, body] of [
      ["PATCH", `/hosts/${shared}`, { label: "mine now" }],
      ["DELETE", `/hosts/${shared}`],
      ["PUT", `/hosts/${shared}/enabled`, { enabled: false }],
      ["POST", `/hosts/${shared}/move`, { targetEmail: "member@example.com" }],
      ["POST", `/hosts/${shared}/services`, { name: "s", port: 80 }],
      ["GET", `/hosts/${shared}/tokens`],
      ["GET", `/hosts/${shared}/mcp-keys`],
      ["POST", `/hosts/${shared}/agent/update`, {}],
      ["PUT", `/hosts/${shared}/vm`, { providerId: "00000000-0000-4000-8000-000000000009", externalId: "1" }],
    ] as const) {
      expect({ path, method, status: (await ask("member", method, path, body)).status }).toEqual({ path, method, status: 403 });
    }
    expect(reached).toEqual([]);
    expect((await world.db.getRepository(Host).findOneByOrFail({ id: shared })).label).toBe("owner-box");
  });

  it("[TC-PDTEAM-045] every host route in these files asks the decision for its own line of the level table", () => {
    const missing: string[] = [];
    for (const file of ["../pdmux/pdmux.http.ts", "../vm/vm.http.ts"]) {
      const source = readFileSync(join(__dirname, file), "utf8");
      const blocks = source.split(/\n\s*\.(?=(?:get|post|put|patch|delete)\(")/);
      for (const block of blocks) {
        const route = /^(get|post|put|patch|delete)\("([^"]*:hostId[^"]*)"/.exec(block);
        if (!route) continue;
        const key = `${route[1]!.toUpperCase()} ${route[2]}`;
        if (!(key in ROUTE_LEVELS) || !block.includes(`"${key}"`)) missing.push(key);
      }
    }
    expect(missing).toEqual([]);
  });

  it("[TC-PDTEAM-049] a transfer is filed under the host's own scope, with the member as the person", async () => {
    await shareAt("operate");
    expect((await ask("member", "GET", `/hosts/${shared}/file-transfers`)).status).toBe(200);
    expect(reached.find((entry) => entry.what === "fileTransfers.list")?.args[0]).toEqual({ userId: "member", organizationId: "personal:owner", hostId: shared });
  });
});

describe("the audit log of what a share let through", () => {
  it("[TC-PDTEAM-059] names the team for a member's action and nothing new for the owner's own", async () => {
    await shareAt("operate");
    await ask("member", "DELETE", `/hosts/${shared}/files?path=a`);
    await ask("member", "POST", `/hosts/${shared}/collect`, { what: "heartbeat" });
    await ask("owner", "POST", `/hosts/${shared}/collect`, { what: "heartbeat" });
    expect(audited.map((row) => [row.action, (row.target.metadata as Record<string, unknown>).via ?? null])).toEqual([
      ["host.files.delete", { teamId: "t1", level: "operate", homeScope: "personal:owner" }],
      ["agent.collect", { teamId: "t1", level: "operate", homeScope: "personal:owner" }],
      ["agent.collect", null],
    ]);
  });

  it("[TC-PDTEAM-060] an upload through a share files the name and the team, never the bytes", async () => {
    await shareAt("operate");
    expect((await ask("member", "POST", `/hosts/${shared}/files/upload?path=a`, "UPLOADED-BYTES-SENTINEL")).status).toBe(200);
    const row = audited.find((entry) => entry.action === "host.files.upload");
    expect(row?.target).toMatchObject({ type: "host", id: shared, metadata: { via: { teamId: "t1", level: "operate" } } });
    expect(JSON.stringify(audited)).not.toContain("UPLOADED-BYTES-SENTINEL");
  });

  it("[TC-PDTEAM-061] a refused use of a share is not logged", async () => {
    await shareAt("view");
    await ask("member", "DELETE", `/hosts/${shared}/files?path=a`);
    await ask("stranger", "DELETE", `/hosts/${shared}/files?path=a`);
    expect(audited).toEqual([]);
  });
});

describe("moving and deleting the host", () => {
  it("[TC-PDTEAM-034][TC-PDTEAM-056] a move ends the host's shares and says why; a refused move keeps them", async () => {
    await shareAt("view");
    moveFails = true;
    expect((await ask("owner", "POST", `/hosts/${shared}/move`, { targetEmail: "stranger@example.com" })).status).toBe(409);
    expect((await world.rows()).length).toBe(1);
    moveFails = false;
    expect((await ask("owner", "POST", `/hosts/${shared}/move`, { targetEmail: "stranger@example.com" })).status).toBe(200);
    expect(await world.rows()).toEqual([]);
    expect(world.audits.filter((row) => row.action === "share.end").map((row) => (row.metadata as Record<string, unknown>).reason)).toEqual(["host-moved"]);
  });
});

describe("keys and the desktop never reach a share", () => {
  it("[TC-PDTEAM-063][TC-PDTEAM-065] a key lists no shared host and its routes are 404; a signed-in session sees it", async () => {
    await shareAt("operate");
    expect(((await ask("member-key", "GET", "/hosts")).json as { id: string }[]).map((host) => host.id)).toEqual([ownBox]);
    for (const path of ["", "/files?path=a"]) {
      expect(await ask("member-key", "GET", `/hosts/${shared}${path}`)).toMatchObject({ status: 404, code: "HOST_NOT_FOUND" });
    }
    expect((await ask("member", "GET", `/hosts/${shared}`)).status).toBe(200);
  });

  it("[TC-PDTEAM-066] a key bound to the organization of the team is 404 as well", async () => {
    await shareAt("operate");
    expect(await ask("member-org-key", "GET", `/hosts/${shared}`)).toMatchObject({ status: 404, code: "HOST_NOT_FOUND" });
  });

  it("[TC-PDTEAM-070] the desktop's host list is its one scope, shares or not", async () => {
    await shareAt("operate");
    // Only the desktop app itself carries this marker; a server with the desktop module registered does not (TC-PDTEAM-133).
    const marker = { PDMUX_DESKTOP_RUNTIME: "1", DATABASE_PROVIDER: "sqlite", HOST: "127.0.0.1" };
    const before = Object.fromEntries(Object.keys(marker).map((key) => [key, process.env[key]]));
    Object.assign(process.env, marker);
    try {
      expect(((await ask("member", "GET", "/hosts", undefined, true)).json as { id: string }[]).map((host) => host.id)).toEqual([ownBox]);
    } finally {
      for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });
});

describe("hosts with the sharing switch off while share rows are stored", () => {
  const SESSION = "00000000-0000-4000-8000-00000000a001";
  /** The host shared at view and one of its sessions at operate, made while the switch was on. */
  async function shareAll(): Promise<void> {
    const was = world.switchState.on;
    world.switchState.on = true;
    await shareAt("view");
    await world.shares.create(SESSIONS.owner, actor("owner"), { resourceType: "session", hostId: shared, sessionKey: SESSION, teamId: "t1", level: "operate", confirmOperate: true });
    world.switchState.on = was;
  }
  const reads = async (as: string, paths: string[]): Promise<unknown[]> => Promise.all(paths.map(async (path) => ask(as, "GET", path)));

  it("[TC-PDTEAM-005] a member's host list and terminal session list are the ones with no share row, with no sharing field", async () => {
    withPaths = true;
    world.switchState.on = false;
    const paths = ["/hosts", "/shares/sessions", `/hosts/${shared}`];
    const without = await reads("member", paths);
    await shareAll();
    const withRows = await reads("member", paths);
    expect(withRows).toEqual(without);
    expect(JSON.stringify(withRows)).not.toMatch(/sharing|"origin"|"share"/);
    expect(JSON.stringify(withRows)).not.toContain(shared);
  });

  it("[TC-PDTEAM-006] the owner's host list and host read the same with share rows as without, with no sharing field", async () => {
    withPaths = true;
    world.switchState.on = false;
    const paths = ["/hosts", `/hosts/${shared}`, `/hosts/${shared}/repos`];
    const without = await reads("owner", paths);
    await shareAll();
    const withRows = await reads("owner", paths);
    expect(withRows).toEqual(without);
    for (const read of withRows) expect((read as { status: number }).status).toBe(200);
    expect(JSON.stringify(withRows)).not.toMatch(/sharing|sharedWith|"origin"/);
  });

  it("[TC-PDTEAM-007] sharing, changing a level and taking a share back are 404 and write nothing", async () => {
    const id = await shareAt("view");
    world.switchState.on = false;
    const rows = await world.rows();
    const audits = world.audits.length;
    const tries = [
      await ask("owner", "POST", "/shares", { resourceType: "host", hostId: shared, teamId: "t2", level: "view" }),
      await ask("owner", "POST", "/shares", { resourceType: "session", hostId: shared, sessionKey: SESSION, teamId: "t1", level: "view" }),
      await ask("owner", "PATCH", `/shares/${id}`, { level: "operate", confirmOperate: true }),
      await ask("owner", "DELETE", `/shares/${id}`),
    ];
    expect(tries.map((one) => one.status)).toEqual([404, 404, 404, 404]);
    expect(await world.rows()).toEqual(rows);
    expect(world.audits.length).toBe(audits);
    expect(audited.filter((entry) => entry.action.startsWith("share."))).toEqual([]);
  });

  it("[TC-PDTEAM-010] off and on again: the rows stay, and the same member sees the host again at the same level", async () => {
    await shareAt("view");
    const seen = async (): Promise<unknown[]> => [
      (await ask("member", "GET", "/hosts")).json,
      (await ask("member", "GET", `/hosts/${shared}`)).status,
      (await ask("member", "GET", `/hosts/${shared}/files?path=/`)).status,
    ];
    const on = await seen();
    const rows = await world.rows();
    world.switchState.on = false;
    expect((await ask("member", "GET", `/hosts/${shared}`)).status).toBe(404);
    expect(await world.rows()).toEqual(rows);
    world.switchState.on = true;
    expect(await seen()).toEqual(on);
    expect(JSON.stringify(on[0])).toContain('"level":"view"');
    expect(on[1]).toBe(200);
    expect(on[2]).not.toBe(200);
  });
});

describe("deleting what a share names, on SQLite (no foreign key)", () => {
  it("[TC-PDTEAM-035] deleting a host removes its host and session shares, and keeps another host's", async () => {
    await shareAt("operate");
    await world.shares.create(SESSIONS.owner, actor("owner"), { resourceType: "session", hostId: shared, sessionKey: "00000000-0000-4000-8000-00000000a001", teamId: "t2", level: "view" });
    const kept = await world.host("personal:owner", "kept-box");
    await world.shares.create(SESSIONS.owner, actor("owner"), { resourceType: "host", hostId: kept, teamId: "t1", level: "view" });
    expect((await ask("owner", "DELETE", `/hosts/${shared}`)).status).toBe(200);
    expect((await world.rows()).map((row) => [row.resourceType, row.hostId])).toEqual([["host", kept]]);
  });

  it("[TC-PDTEAM-036] a deleted team takes all of its shares with it, and leaves another team's", async () => {
    await shareAt("view");
    const workflow = await world.workflow("personal:owner", "wf");
    await world.shares.create(SESSIONS.owner, actor("owner"), { resourceType: "workflow", workflowId: workflow, teamId: "t1", level: "run" });
    await world.shares.create(SESSIONS.owner, actor("owner"), { resourceType: "workflow", workflowId: workflow, teamId: "t2", level: "view" });
    await world.changed({ kind: "team-deleted", organizationId: "org-1", teamId: "t1" } as Parameters<typeof world.changed>[0]);
    expect((await world.rows()).map((row) => row.teamId)).toEqual(["t2"]);
  });
});
