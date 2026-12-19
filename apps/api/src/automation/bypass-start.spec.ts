import { describe, expect, it, mock } from "bun:test";
import type { AiProgramSpec } from "@pdmux/core";
import type { ShareLevel } from "@pdmux/protocol/shares";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import { programCatalog } from "../ai-programs/ai-program-profiles";
import type { AuthSession } from "../auth/auth.service";
import { ServiceRegistry, type AppContext } from "../core/services";
import { AccessService, type ShareTarget } from "../fleet/access";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { automationHttpPlugin } from "./automation.http";
import type { SessionDispatch } from "./session-dispatch.entity";

/** `POST /terminal/:hostId/sessions/start` with a CLI that asks nothing: the host's own administrators only, judged where the host lives. */

const MINE = "00000000-0000-4000-8000-0000000000a1";
const ORGS = "00000000-0000-4000-8000-0000000000a2";
const SHARED = "00000000-0000-4000-8000-0000000000a3";
const ONE_SESSION = "00000000-0000-4000-8000-0000000000a4";
const S1 = "00000000-0000-4000-8000-0000000000b1";
const SCOPES: Record<string, string> = { [MINE]: "personal:member", [ORGS]: "org-1", [SHARED]: "personal:owner", [ONE_SESSION]: "personal:owner" };
const SHARES: Array<{ target: ShareTarget; level: ShareLevel }> = [
  { target: { resourceType: "host", hostId: SHARED }, level: "operate" },
  { target: { resourceType: "session", hostId: ONE_SESSION, sessionKey: S1 }, level: "operate" },
];

const login = (options: { org?: boolean; admin?: boolean; key?: boolean } = {}): AuthSession => ({
  user: { id: "member", name: "member", email: "member@example.com", role: options.admin ? "admin" : "user" },
  session: options.org ? { activeOrganizationId: "org-1" } : {},
  ...(options.key ? { apiKey: { keyId: "k", tier: "admin" } } : {}),
}) as unknown as AuthSession;

function world(enabled = true, programs: Record<string, AiProgramSpec[]> = {}) {
  const access = new AccessService({
    hostScope: async (id) => SCOPES[id] ?? null,
    workflowScope: async () => null,
    // The host reports every session these tests share.
    reportsSession: async () => true,
    sharesOf: async (target) => SHARES.filter((row) => JSON.stringify(row.target) === JSON.stringify(target))
      .map((row) => ({ ...row, homeScope: "personal:owner", teamId: "t1", ownerTeamMemberId: "tm-owner-t1" })),
    teamMemberIds: async (userId) => new Map(userId === "owner" || userId === "member" ? [["t1", `tm-${userId}-t1`]] : []),
    memberships: () => ({ teams: async (userId: string) => (userId === "member" ? [{ teamId: "t1", name: "t1", organizationId: "org-1", manager: false }] : []) }),
    enabled: async () => enabled,
  });
  const submitted: string[] = [];
  const rows = new Map<string, SessionDispatch>();
  const sessionDispatch = {
    submit: async (input: { organizationId: string; hostId: string; action: string; caller: { id: string; name: string } }) => {
      submitted.push(`${input.organizationId} ${input.hostId}`);
      const row = {
        id: `00000000-0000-4000-8000-00000000d00${rows.size}`, organizationId: input.organizationId, hostId: input.hostId,
        backend: "native", sessionKey: S1, action: input.action, status: "queued", request: {},
        textBytes: 0, leaseId: null, attempts: 0, code: null, message: null, activity: null, lines: null,
        bypassWarningAccepted: false, folderTrustAccepted: false, folderTrustDeclares: null, folderTrustFolder: null, folderTrustWhy: null,
        bypassWarningWouldAccept: false, via: "web", requestedById: input.caller.id, requestedByName: input.caller.name,
        sentAt: null, finishedAt: null, createdAt: new Date(0), updatedAt: new Date(0),
      } as unknown as SessionDispatch;
      rows.set(row.id, row);
      return row;
    },
    waitFor: async (_scope: string, id: string) => rows.get(id),
  };
  let as = login();
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    database: { assertReady: (): void => undefined },
    auth: { requireSession: mock(async () => as), session: mock(async () => as) },
    audit: { recordRequest: mock(async () => undefined) },
    access,
    sessionDispatch,
    aiPrograms: { catalog: async (scope: string) => programCatalog(programs[scope] ?? []) },
  } as unknown as PdmuxServices);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code } };
      }
      return undefined;
    })
    .use(automationHttpPlugin({ services } as AppContext));
  const start = async (who: AuthSession, hostId: string, permissionMode = "bypass"): Promise<{ status: number; code?: string }> => {
    as = who;
    const response = await app.handle(new Request(`http://localhost/terminal/${hostId}/sessions/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ backend: "native", sessionId: S1, program: "claude", permissionMode }),
    }));
    const body = (await response.json()) as { error?: { code: string } };
    return { status: response.status, ...(body.error ? { code: body.error.code } : {}) };
  };
  return { start, submitted };
}

const adminRequired = { status: 403, code: "FLEET_ADMIN_REQUIRED" };

describe("a start that asks before nothing", () => {
  it("[TC-PDTEAM-134] starts on my own personal host with an organization active, judged by the personal scope's rule", async () => {
    const { start, submitted } = world();
    for (const mode of ["bypass", "planBypass"]) expect((await start(login({ org: true }), MINE, mode)).status).toBe(202);
    expect(submitted).toEqual([`personal:member ${MINE}`, `personal:member ${MINE}`]);
  });

  it("[TC-PDTEAM-134] stays the administrators' on the organization's host, and the switch off answers as before", async () => {
    const on = world();
    expect(await on.start(login({ org: true }), ORGS)).toEqual(adminRequired);
    expect((await on.start(login({ org: true, admin: true }), ORGS)).status).toBe(202);
    const off = world(false);
    expect(await off.start(login({ org: true }), MINE)).toEqual(adminRequired);
    expect(await off.start(login({ org: true }), ORGS)).toEqual(adminRequired);
    expect(await off.start(login({ org: true }), "00000000-0000-4000-8000-0000000000ff")).toEqual(adminRequired);
    expect(on.submitted).toEqual([`org-1 ${ORGS}`]);
    expect(off.submitted).toEqual([]);
  });

  it("[TC-PDTEAM-044] never goes through a share: an operate share of the whole host is too low, one session's is the host's 404", async () => {
    const { start, submitted } = world();
    for (const who of [login(), login({ org: true }), login({ org: true, admin: true })]) {
      for (const mode of ["bypass", "planBypass"]) {
        expect(await start(who, SHARED, mode)).toEqual({ status: 403, code: "SHARE_LEVEL_TOO_LOW" });
      }
    }
    // One shared session never reaches a new CLI on its host; a caller the guard refuses hears the guard, as for any host.
    expect(await start(login(), ONE_SESSION)).toEqual({ status: 404, code: "HOST_NOT_FOUND" });
    expect(await start(login({ org: true }), ONE_SESSION)).toEqual(adminRequired);
    expect(submitted).toEqual([]);
    // The same share starts a CLI that asks first, in the owner's scope.
    expect((await start(login({ org: true }), SHARED, "default")).status).toBe(202);
    expect(submitted).toEqual([`personal:owner ${SHARED}`]);
  });

  it("[TC-PDTEAM-044] a key keeps the one scope it acts in: not my personal host while an organization is active, and no share", async () => {
    const { start, submitted } = world();
    expect(await start(login({ org: true, key: true }), MINE)).toEqual(adminRequired);
    expect(await start(login({ org: true, key: true }), SHARED)).toEqual(adminRequired);
    expect(await start(login({ key: true }), SHARED)).toEqual({ status: 404, code: "HOST_NOT_FOUND" });
    expect(submitted).toEqual([]);
    expect((await start(login({ key: true }), MINE)).status).toBe(202);
  });

  it("[TC-PDAUTO-443] a stored definition that skips approvals in a milder mode is such a start, judged by the programs of the host's own scope", async () => {
    const spec: AiProgramSpec = { id: "claude", label: "Claude", command: "claude", modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: ["--permission-mode", "bypassPermissions"], planArgs: ["--permission-mode", "plan"], bypassArgs: [], processNames: [], listModels: [], paste: true };
    const { start, submitted } = world(true, { "org-1": [spec], "personal:owner": [spec] });
    expect(await start(login({ org: true }), ORGS, "acceptEdits")).toEqual(adminRequired);
    expect(await start(login({ org: true }), SHARED, "acceptEdits")).toEqual({ status: 403, code: "SHARE_LEVEL_TOO_LOW" });
    expect(submitted).toEqual([]);
    expect((await start(login({ org: true }), ORGS, "plan")).status).toBe(202);
    expect((await start(login({ org: true, admin: true }), ORGS, "acceptEdits")).status).toBe(202);
    // My own host's programs are another scope's, and say nothing of the kind.
    expect((await start(login({ org: true }), MINE, "acceptEdits")).status).toBe(202);
  });
});
