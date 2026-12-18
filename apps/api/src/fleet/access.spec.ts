import { describe, expect, it, mock } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import type { ShareLevel } from "@pdmux/protocol/shares";
import { APP_FLAG_DEFAULTS } from "../settings/app-flags";
import { APP_FLAGS, FLAG_DEFAULTS } from "../settings/flag-defaults";
import { AccessService, type AccessDependencies, type ShareTarget } from "./access";
import { resolveScopeId, type ScopedSession } from "./session-scope";
import { resetTeamSharingEnabledCache, teamSharingEnabled } from "./team-sharing-enabled";

export const IDS = {
  own: "00000000-0000-4000-8000-000000000001",
  shared: "00000000-0000-4000-8000-000000000002",
  unshared: "00000000-0000-4000-8000-000000000003",
  org: "00000000-0000-4000-8000-000000000004",
  moved: "00000000-0000-4000-8000-000000000005",
  movedToPerson: "00000000-0000-4000-8000-000000000006",
  missing: "00000000-0000-4000-8000-0000000000ff",
  workflow: "00000000-0000-4000-8000-000000000010",
} as const;

/** `ownerTeamMemberId` defaults to the owner's current membership of the team (`tm-<owner>-<team>`). */
export interface ShareRow { target: ShareTarget; homeScope: string; teamId: string; level: ShareLevel; ownerTeamMemberId?: string | null }

/** Hosts and workflows by scope, the shares, who is in which team, and the switch. Every read is counted. */
export function world(options: { enabled?: boolean; shares?: ShareRow[]; teams?: Record<string, string[]>; teamsFail?: boolean; enabledFails?: boolean } = {}) {
  const hostScopes: Record<string, string> = {
    [IDS.own]: "personal:viewer", [IDS.shared]: "personal:owner", [IDS.unshared]: "personal:owner", [IDS.org]: "org-1", [IDS.moved]: "org-1",
    [IDS.movedToPerson]: "personal:third",
  };
  const shares: ShareRow[] = options.shares ?? [
    { target: { resourceType: "host", hostId: IDS.shared }, homeScope: "personal:owner", teamId: "t1", level: "view" },
    // Shared while the host was personal; the host has moved to an organization since.
    { target: { resourceType: "host", hostId: IDS.moved }, homeScope: "personal:owner", teamId: "t1", level: "operate" },
    // Shared by its owner, then moved to another person of the same team.
    { target: { resourceType: "host", hostId: IDS.movedToPerson }, homeScope: "personal:owner", teamId: "t1", level: "operate" },
    { target: { resourceType: "workflow", workflowId: IDS.workflow }, homeScope: "personal:owner", teamId: "t1", level: "run" },
  ];
  const teams = options.teams ?? { viewer: ["t1"], owner: ["t1", "t2"], stranger: ["t2"], third: ["t1"] };
  const reads = { teams: 0, shares: 0 };
  const deps: AccessDependencies = {
    hostScope: async (id) => hostScopes[id] ?? null,
    workflowScope: async (id) => (id === IDS.workflow ? "personal:owner" : null),
    // The host reports every session these tests share.
    reportsSession: async () => true,
    sharesOf: async (target) => {
      reads.shares++;
      return shares.filter((row) => JSON.stringify(row.target) === JSON.stringify(target))
        .map((row) => ({ ...row, ownerTeamMemberId: row.ownerTeamMemberId === undefined ? `tm-${row.homeScope.slice("personal:".length)}-${row.teamId}` : row.ownerTeamMemberId }));
    },
    // PodoKit's `teamMember.id` of each membership; leaving and joining again would give a new one.
    teamMemberIds: async (userId) => {
      reads.teams++;
      if (options.teamsFail) throw new Error("connection refused");
      return new Map((teams[userId] ?? []).map((teamId) => [teamId, `tm-${userId}-${teamId}`]));
    },
    memberships: () => ({
      teams: mock(async (userId: string) => {
        reads.teams++;
        if (options.teamsFail) throw new Error("connection refused");
        return (teams[userId] ?? []).map((teamId) => ({ teamId, name: teamId, organizationId: "org-1", manager: false }));
      }),
    }),
    enabled: async () => {
      if (options.enabledFails) throw new Error("settings unreadable");
      return options.enabled ?? true;
    },
  };
  return { access: new AccessService(deps), shares, teams, reads };
}

export const person = (id: string, activeOrganizationId?: string): ScopedSession => ({
  user: { id, name: id, email: `${id}@example.com`, role: "user" },
  session: activeOrganizationId ? { activeOrganizationId } : {},
});

async function refusal(promise: Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return { status: error.statusCode, code: error.code, message: error.message };
    throw error;
  }
  throw new Error("expected a refusal");
}

const NOT_FOUND = { status: 404, code: "HOST_NOT_FOUND", message: "Host not found" };
const SESSION = "00000000-0000-4000-8000-00000000a001";

describe("the team sharing switch", () => {
  it("[TC-PDTEAM-001] ships off, is an app flag the capabilities list, and reads as off when the settings cannot be read", async () => {
    expect(APP_FLAG_DEFAULTS.teamSharing).toBe(false);
    expect(FLAG_DEFAULTS.teamSharing).toBe(false);
    expect(APP_FLAGS).toContain("teamSharing");
    resetTeamSharingEnabledCache();
    // No database in a unit run: the read fails, and the switch fails closed.
    expect(await teamSharingEnabled()).toBe(false);
  });

  it("[TC-PDTEAM-002] with the switch off a view share opens nothing: the same 404 as a host that does not exist", async () => {
    const { access, reads } = world({ enabled: false });
    expect(await refusal(access.host(person("viewer"), IDS.shared, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(access.host(person("viewer"), IDS.missing, "view"))).toEqual(NOT_FOUND);
    expect(reads.teams).toBe(0);
  });

  it("[TC-PDTEAM-008] the same share opens the host at view once the switch is on", async () => {
    const { access } = world({ enabled: true });
    expect(await access.host(person("viewer"), IDS.shared, "view")).toEqual({ homeScope: "personal:owner", level: "view", via: "team", teamId: "t1" });
  });
});

describe("AccessService", () => {
  it("[TC-PDTEAM-014] the caller's own scope is today's rule: home level, the scope resolveScopeId gives, and no share is read", async () => {
    const { access, reads } = world();
    for (const [session, hostId] of [[person("viewer"), IDS.own], [person("viewer", "org-1"), IDS.org], [person("owner"), IDS.shared]] as const) {
      expect(await access.host(session, hostId, "home")).toEqual({ homeScope: resolveScopeId(session), level: "home", via: "own" });
    }
    expect(await access.workflow(person("owner"), IDS.workflow, "home")).toEqual({ homeScope: "personal:owner", level: "home", via: "own" });
    expect(reads).toEqual({ teams: 0, shares: 0 });
    // In an organization the person's own personal host stays theirs while team sharing is on; with it off it is out of scope, as before.
    expect(await access.host(person("owner", "org-1"), IDS.shared, "view")).toEqual({ homeScope: "personal:owner", level: "home", via: "own" });
    expect(await refusal(world({ enabled: false }).access.host(person("owner", "org-1"), IDS.shared, "view"))).toEqual(NOT_FOUND);
  });

  it("[TC-PDTEAM-015] a shared host is decided in the owner's personal scope, at the share's level, through the team", async () => {
    const { access } = world();
    const decision = await access.host(person("viewer"), IDS.shared, "view");
    expect(decision).toEqual({ homeScope: "personal:owner", level: "view", via: "team", teamId: "t1" });
    expect(decision.homeScope).not.toBe(resolveScopeId(person("viewer")));
    expect(await access.workflow(person("viewer"), IDS.workflow, "run")).toEqual({ homeScope: "personal:owner", level: "run", via: "team", teamId: "t1" });
  });

  it("[TC-PDTEAM-016] unshared, shared with another team, a team the viewer or the owner left, a moved host, no such id: one 404", async () => {
    expect(await refusal(world().access.host(person("viewer"), IDS.unshared, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world().access.host(person("stranger"), IDS.shared, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world({ teams: { viewer: [], owner: ["t1"] } }).access.host(person("viewer"), IDS.shared, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world({ teams: { viewer: ["t1"], owner: [] } }).access.host(person("viewer"), IDS.shared, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world().access.host(person("viewer"), IDS.moved, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world().access.host(person("viewer"), IDS.movedToPerson, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world().access.host(person("viewer"), IDS.missing, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world().access.host(person("viewer"), "not-a-uuid", "view"))).toEqual(NOT_FOUND);
    // A key never reaches a share, whatever its tier.
    const keyed: ScopedSession = { ...person("viewer"), apiKey: { keyId: "k1", tier: "admin" } };
    expect(await refusal(world().access.host(keyed, IDS.shared, "view"))).toEqual(NOT_FOUND);
  });

  it("[TC-PDTEAM-017] workflows answer the same way: one 404 for unshared, another team's and missing", async () => {
    const workflowNotFound = { status: 404, code: "WORKFLOW_NOT_FOUND", message: "Workflow not found" };
    expect(await refusal(world().access.workflow(person("stranger"), IDS.workflow, "view"))).toEqual(workflowNotFound);
    expect(await refusal(world({ enabled: false }).access.workflow(person("viewer"), IDS.workflow, "view"))).toEqual(workflowNotFound);
    expect(await refusal(world().access.workflow(person("viewer"), IDS.missing, "view"))).toEqual(workflowNotFound);
  });

  it("[TC-PDTEAM-018] a share never opens a home route, and a view share does not reach operate", async () => {
    const operate = world({ shares: [{ target: { resourceType: "host", hostId: IDS.shared }, homeScope: "personal:owner", teamId: "t1", level: "operate" }] });
    const tooLow = { status: 403, code: "SHARE_LEVEL_TOO_LOW", message: "Your team's share does not allow this" };
    expect(await refusal(operate.access.host(person("viewer"), IDS.shared, "home"))).toEqual(tooLow);
    expect(await refusal(world().access.host(person("viewer"), IDS.shared, "operate"))).toEqual(tooLow);
    expect(await refusal(world().access.workflow(person("viewer"), IDS.workflow, "home"))).toEqual(tooLow);
  });

  it("[TC-PDTEAM-020] when memberships or the switch cannot be read a share opens nothing, and the caller's own host still opens", async () => {
    for (const broken of [world({ teamsFail: true }), world({ enabledFails: true })]) {
      expect(await refusal(broken.access.host(person("viewer"), IDS.shared, "view"))).toEqual(NOT_FOUND);
      expect(await broken.access.host(person("viewer"), IDS.own, "home")).toMatchObject({ via: "own" });
    }
  });

  it("[TC-PDTEAM-021] two teams give the higher level, and taking one share away leaves the other team's", async () => {
    const both = world({
      shares: [
        { target: { resourceType: "host", hostId: IDS.shared }, homeScope: "personal:owner", teamId: "t1", level: "view" },
        { target: { resourceType: "host", hostId: IDS.shared }, homeScope: "personal:owner", teamId: "t2", level: "operate" },
      ],
      teams: { viewer: ["t1", "t2"], owner: ["t1", "t2"] },
    });
    expect(await both.access.host(person("viewer"), IDS.shared, "operate")).toEqual({ homeScope: "personal:owner", level: "operate", via: "team", teamId: "t2" });
    both.shares.splice(1, 1);
    expect(await both.access.host(person("viewer"), IDS.shared, "view")).toMatchObject({ level: "view", teamId: "t1" });
  });

  it("[TC-PDTEAM-033] a share from a membership the owner has left since opens nothing, though the owner is in the team again", async () => {
    // The owner left t1 and joined again: PodoKit made a new teamMember row, so the share's id is the old one.
    const rejoined = world({ shares: [
      { target: { resourceType: "host", hostId: IDS.shared }, homeScope: "personal:owner", teamId: "t1", level: "operate", ownerTeamMemberId: "tm-owner-t1-before" },
      { target: { resourceType: "session", hostId: IDS.shared, sessionKey: SESSION }, homeScope: "personal:owner", teamId: "t1", level: "operate", ownerTeamMemberId: "tm-owner-t1-before" },
      { target: { resourceType: "workflow", workflowId: IDS.workflow }, homeScope: "personal:owner", teamId: "t1", level: "run", ownerTeamMemberId: null },
    ] });
    expect(await refusal(rejoined.access.host(person("viewer"), IDS.shared, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(rejoined.access.session(person("viewer"), IDS.shared, SESSION, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(rejoined.access.workflow(person("viewer"), IDS.workflow, "view"))).toMatchObject({ status: 404, code: "WORKFLOW_NOT_FOUND" });
    // The same rows bound to the owner's current membership open.
    rejoined.shares[0]!.ownerTeamMemberId = "tm-owner-t1";
    expect(await rejoined.access.host(person("viewer"), IDS.shared, "view")).toMatchObject({ level: "operate", teamId: "t1" });
  });

  it("[TC-PDTEAM-021] a session takes the higher of its host's share and its own, and its own share opens nothing else on the host", async () => {
    const sessionOnly = world({ shares: [{ target: { resourceType: "session", hostId: IDS.shared, sessionKey: SESSION }, homeScope: "personal:owner", teamId: "t1", level: "operate" }] });
    expect(await sessionOnly.access.session(person("viewer"), IDS.shared, SESSION, "operate")).toMatchObject({ level: "operate", homeScope: "personal:owner" });
    expect(await refusal(sessionOnly.access.session(person("viewer"), IDS.shared, "00000000-0000-4000-8000-00000000a002", "view"))).toEqual(NOT_FOUND);
    expect(await refusal(sessionOnly.access.host(person("viewer"), IDS.shared, "view"))).toEqual(NOT_FOUND);
    expect(await world().access.session(person("viewer"), IDS.shared, SESSION, "view")).toMatchObject({ level: "view" });
  });
});
