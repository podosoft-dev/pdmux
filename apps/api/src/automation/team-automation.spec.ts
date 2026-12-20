import { describe, expect, it, mock } from "bun:test";
import type { ShareLevel } from "@pdmux/protocol/shares";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import { apiKeyRefusal, type ApiKeyIdentity } from "../auth/api-key-policy";
import type { AuthSession } from "../auth/auth.service";
import { ServiceRegistry, type AppContext } from "../core/services";
import { AccessService, type ShareTarget } from "../fleet/access";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { automationHttpPlugin } from "./automation.http";
import type { SessionDispatch } from "./session-dispatch.entity";
import type { DispatchTarget } from "./session-dispatch.service";
import type { SwitchCaller } from "./session-switches";

/** The automation routes (`/terminal/:hostId/sessions/*`, dispatches, leases) through team shares, over fake rows. */

const HOST = "00000000-0000-4000-8000-0000000000a1";
const S1 = "00000000-0000-4000-8000-0000000000b1";
const S2 = "00000000-0000-4000-8000-0000000000b2";

interface Share { target: ShareTarget; level: ShareLevel }
interface Lease { organizationId: string; hostId: string; target: DispatchTarget; ownerId: string | null }

const person = (id: string): AuthSession => ({ user: { id, name: id, email: `${id}@example.com`, role: "user" }, session: {} }) as unknown as AuthSession;
const sessionShare = (sessionKey: string, level: ShareLevel): Share => ({ target: { resourceType: "session", hostId: HOST, sessionKey }, level });
const hostShare = (level: ShareLevel): Share => ({ target: { resourceType: "host", hostId: HOST }, level });

function world(shares: Share[]) {
  const state = { shares, teams: { owner: ["t1"], viewer: ["t1"], other: ["t1"], stranger: [] } as Record<string, string[]>, activity: null as Record<string, unknown> | null };
  const access = new AccessService({
    hostScope: async (id) => (id === HOST ? "personal:owner" : null),
    workflowScope: async () => null,
    // The host reports every session these tests share.
    reportsSession: async () => true,
    sharesOf: async (target) => state.shares
      .filter((row) => JSON.stringify(row.target) === JSON.stringify(target))
      .map((row) => ({ ...row, homeScope: "personal:owner", teamId: "t1", ownerTeamMemberId: "tm-owner-t1" })),
    // PodoKit's `teamMember.id` of each membership: a share holds while its owner keeps the one it was made from.
    teamMemberIds: async (userId) => new Map((state.teams[userId] ?? []).map((teamId) => [teamId, `tm-${userId}-${teamId}`])),
    memberships: () => ({ teams: async (userId: string) => (state.teams[userId] ?? []).map((teamId) => ({ teamId, name: teamId, organizationId: "org-1", manager: false })) }),
    enabled: async () => true,
  });
  const rows = new Map<string, SessionDispatch>();
  const leases = new Map<string, Lease>();
  const submitted: string[] = [];
  const switched: string[] = [];
  const changedBy: SwitchCaller[] = [];
  const sessionDispatch = {
    submit: async (input: { organizationId: string; hostId: string; target: DispatchTarget; action: string; caller: { id: string; name: string } }) => {
      submitted.push(input.organizationId);
      const row = {
        id: `00000000-0000-4000-8000-00000000d00${rows.size}`, organizationId: input.organizationId, hostId: input.hostId,
        backend: input.target.backend, sessionKey: input.target.sessionKey, action: input.action, status: "queued", request: {},
        textBytes: 1, leaseId: null, attempts: 0, code: null, message: null, activity: state.activity, lines: null,
        bypassWarningAccepted: false, folderTrustAccepted: false, folderTrustDeclares: null, folderTrustFolder: null, folderTrustWhy: null,
        bypassWarningWouldAccept: false, via: "web", requestedById: input.caller.id, requestedByName: input.caller.name,
        sentAt: null, finishedAt: null, createdAt: new Date(0), updatedAt: new Date(0),
      } as unknown as SessionDispatch;
      rows.set(row.id, row);
      return row;
    },
    waitFor: async (_organizationId: string, id: string) => rows.get(id),
    get: async (organizationId: string, id: string) => {
      const row = rows.get(id);
      if (!row || row.organizationId !== organizationId) throw new AppException("DISPATCH_NOT_FOUND", "Dispatch not found", 404);
      return row;
    },
    find: async (id: string) => rows.get(id) ?? null,
    lease: async (organizationId: string, hostId: string, target: DispatchTarget, caller: { id: string }) => {
      const leaseId = `00000000-0000-4000-8000-00000000e00${leases.size}`;
      leases.set(leaseId, { organizationId, hostId, target, ownerId: caller.id });
      return { leaseId, hostId };
    },
    leaseOf: async (leaseId: string) => leases.get(leaseId) ?? null,
    renewLease: async (organizationId: string, leaseId: string) => {
      const lease = leases.get(leaseId);
      if (!lease || lease.organizationId !== organizationId) throw new AppException("LEASE_NOT_FOUND", "Lease not found or expired", 404);
      return { leaseId, renewedIn: organizationId };
    },
    releaseLease: async (organizationId: string, leaseId: string) => {
      const lease = leases.get(leaseId);
      if (!lease || lease.organizationId !== organizationId) return { released: false };
      leases.delete(leaseId);
      return { released: true };
    },
    setEnabled: async (_organizationId: string, _hostId: string, _target: DispatchTarget, _on: boolean, caller: SwitchCaller) => {
      switched.push("enabled");
      changedBy.push(caller);
      return { enabled: true };
    },
    setWakeOnNotes: async (_organizationId: string, _hostId: string, _target: DispatchTarget, _on: boolean, caller: SwitchCaller) => {
      switched.push("wakeOnNotes");
      changedBy.push(caller);
    },
    switches: async () => ({}),
  };
  let as = person("viewer");
  const pdmux = {
    database: { assertReady: (): void => undefined },
    auth: { requireSession: mock(async () => as), session: mock(async () => as) },
    audit: { recordRequest: mock(async () => undefined) },
    access,
    sessionDispatch,
    aiPrograms: { catalog: async () => [] },
  } as unknown as PdmuxServices;
  const services = new ServiceRegistry();
  services.register(PDMUX, pdmux);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code } };
      }
      return undefined;
    })
    .use(automationHttpPlugin({ services } as AppContext));
  const call = async (who: string, method: string, path: string, body?: Record<string, unknown>, apiKey?: ApiKeyIdentity): Promise<{ status: number; body: Record<string, unknown> }> => {
    as = { ...person(who), ...(apiKey ? { apiKey } : {}) };
    const response = await app.handle(new Request(`http://localhost${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { app, state, call, submitted, switched, changedBy, leases };
}

const native = (sessionId: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({ backend: "native", sessionId, waitMs: 0, ...more });
/** A lease names its session only. */
const leaseOn = (sessionId: string): Record<string, unknown> => ({ backend: "native", sessionId });
const errorCode = (reply: { body: Record<string, unknown> }): unknown => (reply.body.error as { code?: unknown } | undefined)?.code;

describe("the automation routes through a team share", () => {
  it("[TC-PDTEAM-078] one shared session starts no CLI on its host; a whole-host share does, in the owner's scope", async () => {
    const one = world([sessionShare(S1, "operate")]);
    const refused = await one.call("viewer", "POST", `/terminal/${HOST}/sessions/start`, native(S1, { program: "claude" }));
    expect(refused.status).toBe(404);
    expect(errorCode(refused)).toBe("HOST_NOT_FOUND");
    expect(one.submitted).toEqual([]);
    const whole = world([hostShare("operate")]);
    expect((await whole.call("viewer", "POST", `/terminal/${HOST}/sessions/start`, native(S1, { program: "claude" }))).status).toBe(202);
    expect(whole.submitted).toEqual(["personal:owner"]);
  });

  it("[TC-PDTEAM-041] a whole host shared at view reads a session's screen; send, keys, start and lease are refused", async () => {
    const { call, submitted, leases } = world([hostShare("view")]);
    expect((await call("viewer", "POST", `/terminal/${HOST}/sessions/screen`, native(S1))).status).toBe(202);
    for (const [path, body] of [["send", native(S1, { text: "x" })], ["keys", native(S1, { keys: ["enter"] })], ["start", native(S1, { program: "claude" })], ["lease", leaseOn(S1)]] as const) {
      const reply = await call("viewer", "POST", `/terminal/${HOST}/sessions/${path}`, body);
      expect([path, reply.status, errorCode(reply)]).toEqual([path, 403, "SHARE_LEVEL_TOO_LOW"]);
    }
    expect(submitted).toEqual(["personal:owner"]);
    expect(leases.size).toBe(0);
  });

  it("[TC-PDTEAM-170] at view the screen's first answer has no transcript path; at operate it has", async () => {
    const transcript = "/home/owner/.claude/projects/work/c1.jsonl";
    for (const [level, shown] of [["view", false], ["operate", true]] as const) {
      const w = world([hostShare(level)]);
      w.state.activity = { state: "idle", source: "hook", program: "claude", conversation: { id: "c1", transcript } };
      const screen = await w.call("viewer", "POST", `/terminal/${HOST}/sessions/screen`, native(S1));
      expect(screen.status).toBe(202);
      expect([level, JSON.stringify(screen.body).includes(transcript)]).toEqual([level, shown]);
      expect((screen.body.dispatch as { activity: { conversation: { id: string } } }).activity.conversation.id).toBe("c1");
    }
  });

  it("[TC-PDTEAM-075] a view share reads that session's screen and types nothing into it", async () => {
    const { call, submitted } = world([sessionShare(S1, "view")]);
    const screen = await call("viewer", "POST", `/terminal/${HOST}/sessions/screen`, native(S1));
    expect(screen.status).toBe(202);
    // The screen it asked for is read later at the same level.
    expect((await call("viewer", "GET", `/terminal/dispatches/${(screen.body.dispatch as { id: string }).id}`)).status).toBe(200);
    for (const [path, body] of [["send", { text: "x" }], ["keys", { keys: ["enter"] }], ["lease", null]] as const) {
      const reply = await call("viewer", "POST", `/terminal/${HOST}/sessions/${path}`, body ? native(S1, body) : leaseOn(S1));
      expect([path, reply.status, errorCode(reply)]).toEqual([path, 403, "SHARE_LEVEL_TOO_LOW"]);
    }
    expect(submitted).toEqual(["personal:owner"]);
  });

  it("[TC-PDTEAM-076] an operate share sends, answers and leases that session in the owner's scope; automation stays the owner's", async () => {
    const { call, submitted, leases } = world([sessionShare(S1, "operate")]);
    expect((await call("viewer", "POST", `/terminal/${HOST}/sessions/send`, native(S1, { text: "x" }))).status).toBe(202);
    expect((await call("viewer", "POST", `/terminal/${HOST}/sessions/keys`, native(S1, { keys: ["enter"] }))).status).toBe(202);
    expect((await call("viewer", "POST", `/terminal/${HOST}/sessions/lease`, leaseOn(S1))).status).toBe(201);
    expect(submitted).toEqual(["personal:owner", "personal:owner"]);
    expect([...leases.values()].map((lease) => lease.organizationId)).toEqual(["personal:owner"]);
    const automation = await call("viewer", "POST", `/terminal/${HOST}/sessions/automation`, { backend: "native", sessionId: S1, enabled: true });
    expect([automation.status, errorCode(automation)]).toEqual([403, "SHARE_LEVEL_TOO_LOW"]);
  });

  it("[TC-PDTEAM-077] another session of the host is a host that does not exist on every automation route", async () => {
    const { call, submitted } = world([sessionShare(S1, "operate")]);
    for (const [path, body] of [["screen", {}], ["send", { text: "x" }], ["keys", { keys: ["enter"] }], ["lease", null]] as const) {
      const reply = await call("viewer", "POST", `/terminal/${HOST}/sessions/${path}`, body ? native(S2, body) : leaseOn(S2));
      expect([path, reply.status, errorCode(reply)]).toEqual([path, 404, "HOST_NOT_FOUND"]);
    }
    expect(submitted).toEqual([]);
  });
});

/** Automated input is on by default, so what stands between these callers and a session is the access level alone. */
describe("[TC-PDAUTO-483] a session that takes automated input by default is still closed to who may not operate it", () => {
  const changes = [{ enabled: false }, { enabled: true }, { wakeOnNotes: false }, { wakeOnNotes: true }];

  it("[TC-PDAUTO-483] a view share puts nothing in, and neither it nor an operate share changes a switch", async () => {
    const view = world([sessionShare(S1, "view")]);
    for (const [path, body] of [["send", { text: "x" }], ["keys", { keys: ["enter"] }]] as const) {
      const reply = await view.call("viewer", "POST", `/terminal/${HOST}/sessions/${path}`, native(S1, body));
      expect([path, reply.status, errorCode(reply)]).toEqual([path, 403, "SHARE_LEVEL_TOO_LOW"]);
    }
    expect(view.submitted).toEqual([]);
    for (const level of ["view", "operate"] as const) {
      for (const share of [sessionShare(S1, level), hostShare(level)]) {
        const { call, switched } = world([share]);
        for (const change of changes) {
          const reply = await call("viewer", "POST", `/terminal/${HOST}/sessions/automation`, { ...leaseOn(S1), ...change });
          expect([level, change, reply.status, errorCode(reply)]).toEqual([level, change, 403, "SHARE_LEVEL_TOO_LOW"]);
        }
        expect(switched).toEqual([]);
      }
    }
  });

  it("[TC-PDAUTO-483] somebody of no team of the host's finds no session there", async () => {
    const { call, submitted, switched } = world([sessionShare(S1, "operate")]);
    expect((await call("stranger", "POST", `/terminal/${HOST}/sessions/send`, native(S1, { text: "x" }))).status).toBe(404);
    expect((await call("stranger", "POST", `/terminal/${HOST}/sessions/automation`, { ...leaseOn(S1), enabled: false })).status).toBe(404);
    expect([submitted, switched]).toEqual([[], []]);
  });

  it("[TC-PDAUTO-542] each switch is changed by the person signed in, or by the key the request came with and its grade", async () => {
    const { call, changedBy } = world([]);
    const key = (tier: ApiKeyIdentity["tier"]): ApiKeyIdentity => ({ userId: "owner", keyId: "k", tier }) as unknown as ApiKeyIdentity;
    for (const apiKey of [undefined, key("write"), key("admin")]) {
      const reply = await call("owner", "POST", `/terminal/${HOST}/sessions/automation`, { ...leaseOn(S1), enabled: true, wakeOnNotes: true }, apiKey);
      expect(reply.status).toBe(200);
    }
    expect(changedBy.map(({ id, by }) => [id, by])).toEqual(["person", "person", "key", "key", "admin-key", "admin-key"].map((by) => ["owner", by]));
  });

  it("[TC-PDAUTO-483] a read key is refused both by its method, before any route runs", () => {
    const identity = { userId: "owner", keyId: "k", tier: "read" } as unknown as ApiKeyIdentity;
    const { routes } = world([]).app;
    for (const path of ["send", "keys", "start", "automation"]) {
      const methods = routes.filter((route) => route.path === `/terminal/:hostId/sessions/${path}`).map((route) => route.method);
      expect([path, methods]).toEqual([path, ["POST"]]);
      expect([path, apiKeyRefusal(identity, { method: "POST" })]).toEqual([path, "read-only"]);
      expect([path, apiKeyRefusal({ ...identity, tier: "write" }, { method: "POST" })]).toEqual([path, null]);
    }
  });
});

describe("a dispatch or lease taken through a team share", () => {
  it("[TC-PDTEAM-167] the person who sent a 202 dispatch reads it later; nobody else does, and nor do they once the share is gone", async () => {
    const { state, call } = world([sessionShare(S1, "operate")]);
    const sent = await call("viewer", "POST", `/terminal/${HOST}/sessions/send`, native(S1, { text: "x" }));
    expect(sent.status).toBe(202);
    const id = (sent.body.dispatch as { id: string }).id;
    const read = await call("viewer", "GET", `/terminal/dispatches/${id}`);
    expect([read.status, (read.body.dispatch as { id?: string }).id]).toEqual([200, id]);
    // Another member of the same team, with the same share, and somebody outside it.
    for (const who of ["other", "stranger"]) expect([who, (await call(who, "GET", `/terminal/dispatches/${id}`)).status]).toEqual([who, 404]);
    state.shares = [];
    expect((await call("viewer", "GET", `/terminal/dispatches/${id}`)).status).toBe(404);
  });

  it("[TC-PDTEAM-167] the person who took a lease renews and releases it; another member and a stranger do not", async () => {
    const { state, call, leases } = world([sessionShare(S1, "operate")]);
    const taken = await call("viewer", "POST", `/terminal/${HOST}/sessions/lease`, leaseOn(S1));
    const leaseId = taken.body.leaseId as string;
    const renewed = await call("viewer", "POST", `/terminal/leases/${leaseId}/renew`, {});
    expect([renewed.status, renewed.body.renewedIn]).toEqual([200, "personal:owner"]);
    for (const who of ["other", "stranger"]) {
      const renew = await call(who, "POST", `/terminal/leases/${leaseId}/renew`, {});
      expect([who, renew.status, errorCode(renew)]).toEqual([who, 404, "LEASE_NOT_FOUND"]);
      expect((await call(who, "DELETE", `/terminal/leases/${leaseId}`)).body).toEqual({ released: false });
    }
    expect(leases.size).toBe(1);
    state.shares = [sessionShare(S1, "view")];
    expect((await call("viewer", "POST", `/terminal/leases/${leaseId}/renew`, {})).status).toBe(404);
    state.shares = [sessionShare(S1, "operate")];
    expect((await call("viewer", "DELETE", `/terminal/leases/${leaseId}`)).body).toEqual({ released: true });
  });
});
