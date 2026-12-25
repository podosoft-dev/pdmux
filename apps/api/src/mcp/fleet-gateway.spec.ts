import { describe, expect, it, mock } from "bun:test";
import "reflect-metadata";

import type { ProgramCaps } from "@pdmux/core";
import { interventionMessage } from "../automation/intervention";
import { AppException } from "../common/app-exception";
import { buildSeries } from "../metrics/metric-series";
import { ApiFleetGateway } from "./fleet-gateway";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * Where the scope guarantee lives now.
 *
 * ⚠ THIS FILE IS THE OTHER HALF OF A DELETED ASSERTION. `packages/mcp` used to
 * assert that no tool's schema mentioned `hostId` — with no such parameter, a caller
 * simply could not name another machine, and the guarantee was structural. Fleet
 * mode takes a host id, so the guarantee became a runtime one:
 * `HostsService.get(scope, id)` refuses an id outside the token's scope.
 *
 * That check cannot be tested in `packages/mcp` — it has no database and no services
 * — so it is tested here, beside the call. The contract test says as much in its own
 * comment, and the two must be read together.
 *
 * ⚠ AND THE REFUSAL IS 404, NOT 403. 403 confirms the id exists, which is a fact the
 * caller was not entitled to. `HostsService.get` already answers that way; these
 * tests exist so nobody "improves" it into a more informative error.
 */

const SCOPE = "org-a";
const MINE = "11111111-1111-4111-8111-111111111111";
const THEIRS = "22222222-2222-4222-8222-222222222222";

const IDENTITY: McpUserIdentity = {
  keyId: "tok-1",
  userId: "user-1",
  organizationId: SCOPE,
  tier: "admin",
  effectiveTier: "admin",
  keyName: "laptop",
  canApprove: false,
  credential: "mcp-token",
};

/**
 * A hosts service that answers only for one scope, exactly as the real one does:
 * a host in another scope is not "forbidden", it is not found.
 */
function fakeHosts() {
  const noCredentials = async (): Promise<void> => undefined;
  const notFound = () => new AppException("HOST_NOT_FOUND", "Host not found", 404);
  const row = (id: string) => ({
    id,
    label: "build-01",
    address: null,
    agentAddress: null,
    description: null,
    tags: [],
    enabled: true,
    agentVersion: "0.1.7",
    os: "linux",
    arch: "amd64",
    capabilities: ["exec"],
    lastSeenAt: null,
    lastUpdate: null,
  });
  return {
    assertMayHandOut: mock(noCredentials),
    judgeWrite: mock(noCredentials),
    get: mock(async (scope: string, id: string) => {
      if (scope !== SCOPE || id !== MINE) throw notFound();
      return row(id);
    }),
    list: mock(async (scope: string) => (scope === SCOPE ? [{ ...row(MINE), online: true, agentVersionState: "current", sessions: [], usage: [] }] : [])),
    createWithEnrollment: mock(async () => ({
      ...row(MINE),
      enrollment: { id: "e1", code: "pdmxe_AAAAA-BBBBB-CCCCC-DDDDD", expiresAt: new Date().toISOString(), expiresInSec: 900 },
    })),
    update: mock(async (scope: string, id: string) => {
      if (scope !== SCOPE || id !== MINE) throw notFound();
      return row(id);
    }),
    remove: mock(async (scope: string, id: string) => {
      if (scope !== SCOPE || id !== MINE) throw notFound();
      return { id, label: "build-01" };
    }),
  };
}

function context(identity: McpUserIdentity = IDENTITY) {
  const hosts = fakeHosts();
  const scoped = <T>(name: string, value: T) =>
    mock(async (scope: string, id: string) => {
      // Every sibling service takes the scope too; refusing here is what proves the
      // gateway passed it rather than reaching past it.
      if (scope !== SCOPE || id !== MINE) throw new AppException("HOST_NOT_FOUND", `${name} not found`, 404);
      return value;
    });
  const audit = mock();
  const gateway = new ApiFleetGateway(identity, {
    hosts: hosts as never,
    hostServices: { list: scoped("services", []) } as never,
    // The real series shape: an empty hour on the 30 s grid, as `MetricsService.series` builds it.
    metrics: { series: mock(async () => buildSeries([], { now: new Date(), windowSec: 3_600, stepSec: 30 })) } as never,
    git: { listRepos: scoped("repos", []) } as never,
    // ⚠ THE FAKES REFUSE A FOREIGN SCOPE TOO, because the real services do. A fake
    // that answered for any scope would let the gateway reach past `hosts.get` and
    // the test would still pass — which is the exact bug these tests exist to catch.
    enrollments: {
      create: scoped("enrollment", { id: "e1", code: "pdmxe_AAAAA-BBBBB-CCCCC-DDDDD", expiresAt: new Date().toISOString(), expiresInSec: 900 }),
      current: scoped("enrollment", null),
      latest: scoped("enrollment", null),
    } as never,
    exec: { run: scoped("exec", { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" }) } as never,
    updates: {
      updateHost: scoped("update", { commandId: "c1" }),
      updateFleet: mock(async (scope: string) => {
        if (scope !== SCOPE) throw new AppException("HOST_NOT_FOUND", "not found", 404);
        return { started: 1 };
      }),
    } as never,
    origin: "https://pdmux.example.test",
    scopeLabel: "my fleet",
    audit,
  });
  return { gateway, hosts, audit };
}

/** Every method that names a machine, and what it is called with. */
const NAMED: [string, (g: ApiFleetGateway, hostId: string) => Promise<unknown>][] = [
  ["detail", (g, h) => g.detail(h)],
  ["metrics", (g, h) => g.metrics(h, 3600, false)],
  ["sessions", (g, h) => g.sessions(h)],
  ["services", (g, h) => g.services(h)],
  ["usage", (g, h) => g.usage(h)],
  ["repos", (g, h) => g.repos(h)],
  ["updateHost", (g, h) => g.updateHost(h, { label: "renamed" })],
  ["enrollment", (g, h) => g.enrollment(h)],
  ["enrollmentPlan", (g, h) => g.enrollmentPlan(h)],
  ["enrollmentStatus", (g, h) => g.enrollmentStatus(h)],
  ["updateAgent", (g, h) => g.updateAgent(h, { force: false })],
  ["updateAgentPlan", (g, h) => g.updateAgentPlan(h, {})],
  ["agentUpdateStatus", (g, h) => g.agentUpdateStatus(h)],
  ["updateFleetPlan", (g, h) => g.updateFleetPlan([h], "0.1.8")],
  ["deleteHostPlan", (g, h) => g.deleteHostPlan(h)],
  ["deleteHost", (g, h) => g.deleteHost(h)],
  ["run", (g, h) => g.run(h, { command: "id", args: [] })],
];

describe("[TC-PDMCP-055] a fleet token reaches only its own scope", () => {
  it.each(NAMED)("%s refuses a host in another scope", async (_name, call) => {
    const { gateway } = context();
    await expect(call(gateway, THEIRS)).rejects.toBeInstanceOf(AppException);
  });

  it.each(NAMED)("%s answers for a host in its own scope", async (_name, call) => {
    const { gateway } = context();
    await call(gateway, MINE);
  });

  /**
   * ⚠ 404, NOT 403 — and the distinction is the whole reason to assert on the code
   * rather than merely on "it threw". A 403 tells the caller the id is real.
   */
  it("says not-found rather than forbidden", async () => {
    const { gateway } = context();
    await expect(gateway.detail(THEIRS)).rejects.toMatchObject({ code: "HOST_NOT_FOUND" });
  });
});

describe("[TC-PDMCP-055] a dry run cannot change anything", () => {
  it("plans a deletion without calling remove", async () => {
    const { gateway, hosts } = context();

    const plan = await gateway.deleteHostPlan(MINE);

    expect(plan.reversible).toBe(false);
    expect(plan.willDestroy.length).toBeGreaterThan(1);
    // The mutator is a different method, which is what makes this assertable at all.
    expect(hosts.remove).not.toHaveBeenCalled();
  });

  it("names the live connection only when there is one", async () => {
    const { gateway } = context();
    const plan = await gateway.deleteHostPlan(MINE);
    // The fake reports the host online, so the operator is told the machine is
    // reporting right now — the fact most likely to change their mind.
    expect(JSON.stringify(plan.willDestroy)).toMatch(/connected RIGHT NOW/i);
  });

  it("refuses to plan a fleet update that reaches outside the scope", async () => {
    const { gateway } = context();
    // A count that included hosts the caller cannot see would be a lie in the very
    // list the person is being asked to approve.
    await expect(gateway.updateFleetPlan([MINE, THEIRS], "0.1.8")).rejects.toBeInstanceOf(AppException);
  });
});

describe("[TC-PDMCP-055] what the audit trail records", () => {
  it("records a mutation with the token and tier, and no arguments from the command line", async () => {
    const { gateway, audit } = context();

    await gateway.run(MINE, { command: "psql", args: ["--password=hunter2"] });

    expect(audit).toHaveBeenCalledTimes(1);
    const entry = JSON.stringify((audit.mock.calls[0] as unknown[])[0]);
    expect(entry).toContain("run_command");
    expect(entry).toContain(MINE);
    // ⚠ THE ARGUMENTS ARE NOT IN IT. A command line is the likeliest place on this
    // surface for a secret, and an audit table that records secrets is a second
    // place they leak from. The command NAME is kept, because "which tool ran" is
    // the point of the entry.
    expect(entry).toContain("psql");
    expect(entry).not.toContain("hunter2");
    // Who did it is added by `recordToolAudit` in the controller, which is the layer
    // that holds the identity — this one only says what happened to what.
  });

  /**
   * ⚠ THE ATTEMPT IS THE ENTRY WORTH HAVING. Local verification found this missing:
   * the plan left no trace, so an abandoned deletion was indistinguishable from one
   * that never happened. `confirmed` is what separates "a person agreed" from "a
   * token did it".
   */
  it("records the dry run as well as the deletion, and tells them apart", async () => {
    const { gateway, audit } = context();

    await gateway.deleteHostPlan(MINE);
    await gateway.deleteHost(MINE);

    const entries = audit.mock.calls.map((call) => (call as unknown[])[0] as { metadata?: Record<string, unknown> });
    expect(entries).toHaveLength(2);
    expect(entries[0]?.metadata).toMatchObject({ dryRun: true, confirmed: false });
    expect(entries[1]?.metadata).toMatchObject({ dryRun: false, confirmed: true });
  });

  /**
   * ⚠ A REFUSED ATTEMPT MUST NOT WRITE A FOREIGN HOST ID INTO THIS CALLER'S TRAIL.
   * The plan used to audit what was ASKED FOR, before the scope check — so naming a
   * machine in somebody else's fleet put its id in a record this person can read,
   * which is the fact they were just refused.
   */
  it("does not record a fleet plan that named a host outside the scope", async () => {
    const { gateway, audit } = context();

    await expect(gateway.updateFleetPlan([MINE, THEIRS], "0.1.8")).rejects.toBeInstanceOf(AppException);

    expect(audit).not.toHaveBeenCalled();
  });

  it("counts only the hosts it could actually reach", async () => {
    const { gateway, audit } = context();

    await gateway.updateFleetPlan([MINE], "0.1.8");

    expect((audit.mock.calls[0] as unknown[])[0]).toMatchObject({
      metadata: { dryRun: true, confirmed: false, hosts: 1 },
    });
  });

  it("does not record a read", async () => {
    const { gateway, audit } = context();
    await gateway.detail(MINE);
    await gateway.listHosts({});
    // Reads outnumber mutations by orders of magnitude while an install finishes;
    // logging them buries what the table exists for.
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("[TC-PDMCP-055] the effective tier is what gates, not the granted one", () => {
  it("refuses run_command for a token whose owner has been demoted to read", async () => {
    const { gateway } = context({ ...IDENTITY, tier: "admin", effectiveTier: "read" });

    // The row still says admin. Current authority says read, and that is what counts.
    await expect(gateway.run(MINE, { command: "id", args: [] })).rejects.toMatchObject({
      code: "MCP_TIER_INSUFFICIENT",
    });
  });

});

/**
 * The reads answer with what is true now (`host-reports.ts`). These go through the
 * gateway so the wiring is covered too: a host that went offline still has its last
 * heartbeat in the row, and that row is what used to come back.
 */
describe("[TC-PDMCP-073] the reads say whether they are current", () => {
  const offlineRow = {
    id: MINE,
    label: "build-01",
    online: false,
    lastSeenAt: "2026-11-30T06:00:00.000Z",
    sessions: [{ name: "w1", backend: "native", attached: 1, windows: 1 }],
    usage: [{ provider: "claude", processes: 1, ts: 1_764_482_400, windows: [{ key: "weekly", usedPct: 5, remainingPct: 95, resetsAt: null }] }],
  };

  it("reports no sessions or budgets for a host that is offline", async () => {
    const { gateway, hosts } = context();
    hosts.list.mockImplementation(async () => [offlineRow] as never);

    const sessions = await gateway.sessions(MINE);
    const usage = await gateway.usage(MINE);

    expect(sessions).toMatchObject({ online: false, lastSeenAt: offlineRow.lastSeenAt, sessions: [] });
    expect(usage).toMatchObject({ online: false, agents: [] });
    expect(sessions.note).toContain("not online");
  });

  it("answers a host with no enrollment code with none, not done", async () => {
    const { gateway } = context();
    expect(await gateway.enrollmentStatus(MINE)).toMatchObject({ status: "none" });
  });

  it("summarises metrics instead of returning the chart's arrays", async () => {
    const { gateway } = context();
    const report = await gateway.metrics(MINE, 3_600, false);
    expect(report).toMatchObject({ unit: "percent", samples: 0, latestAt: null });
    expect(report).not.toHaveProperty("t");
    expect(report.series).toBeUndefined();
  });
});

describe("[TC-PDAUTO-024] the session tools", () => {
  const ref = { hostId: MINE, backend: "native" as const, sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };

  function withSessions(tier: McpUserIdentity["effectiveTier"], sessions: Record<string, unknown>[] = [], programs: ProgramCaps[] | null = [], reportedAt: number | null = null, host: Record<string, unknown> = {}) {
    const hosts = fakeHosts();
    hosts.list.mockImplementation(async (scope: string) => (scope === SCOPE
      ? [{ id: MINE, label: "build-01", online: true, enabled: true, agentVersionState: "current", reportedAt, sessions, usage: [], ...host }]
      : []) as never);
    const audit = mock();
    const switches = { enabled: true, enabledFrom: "organization" as "organization" | "session", wakeOnNotes: true, wakeOnNotesFrom: "organization" as "organization" | "session" };
    const dispatcher = {
      submit: mock(async (input: { organizationId: string; hostId: string; request: { text?: string } }) => {
        if (input.organizationId !== SCOPE || input.hostId !== MINE) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return { id: "d1", textBytes: Buffer.byteLength(input.request.text ?? "") };
      }),
      waitFor: mock(async () => ({ id: "d1", action: "send", status: "done", code: "ok", message: null, activity: { state: "busy", source: "screen", profile: "claude", since: 1 }, lines: null })),
      get: mock(async () => ({ id: "d1", action: "screen", status: "done", code: "ok", message: null, activity: null, lines: ["prompt"] })),
      lease: mock(async () => ({ leaseId: "l1", expiresAt: "2026-12-09T01:00:00.000Z", intervenedAt: null })),
      releaseLease: mock(async () => ({ released: true })),
      setEnabled: mock(async (scope: string, hostId: string, _target: unknown, enabled: boolean, _caller: unknown) => {
        if (scope !== SCOPE || hostId !== MINE) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        Object.assign(switches, { enabled, enabledFrom: "session" });
        return { enabled };
      }),
      setWakeOnNotes: mock(async (scope: string, hostId: string, _target: unknown, wakeOnNotes: boolean, _caller: unknown) => {
        if (scope !== SCOPE || hostId !== MINE) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        if (wakeOnNotes && !switches.enabled) throw new AppException("SESSION_AUTOMATION_OFF", "Automated input is off for this session", 409);
        Object.assign(switches, { wakeOnNotes, wakeOnNotesFrom: "session" });
      }),
      switches: mock(async () => ({ ...switches, wakeOnNotes: switches.enabled && switches.wakeOnNotes })),
      assertTypable: mock(async (scope: string, hostId: string, target: { backend: string; sessionKey: string }) => {
        if (scope !== SCOPE || hostId !== MINE) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        if (target.sessionKey !== ref.sessionId) throw new AppException("SESSION_AUTOMATION_OFF", "Automated input is not allowed in this session", 409);
      }),
    };
    const terminal = {
      client: {
        createSession: mock(async (_caller: unknown, _hostId: string, name: string) => ({ sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name })),
        pressKeys: mock(async (_caller: unknown, _hostId: string, _sessionId: string, inputs: readonly string[]) => ({ cols: 132, rows: 40, sent: inputs.length })),
      },
      nameOf: async (userId: string) => (userId === IDENTITY.userId ? "Dana" : null),
    };
    const gateway = new ApiFleetGateway({ ...IDENTITY, effectiveTier: tier }, {
      hosts: hosts as never,
      hostServices: {} as never,
      metrics: {} as never,
      git: {} as never,
      enrollments: {} as never,
      exec: {} as never,
      updates: {} as never,
      origin: "https://pdmux.example.test",
      scopeLabel: "my fleet",
      audit,
      sessions: dispatcher as never,
      terminal: terminal as never,
      programs: programs && { catalog: async (scope: string) => (scope === SCOPE ? programs : []) },
    });
    return { gateway, audit, dispatcher, terminal };
  }

  it("refuses a host outside the scope as not found", async () => {
    const { gateway } = withSessions("operate");
    await expect(gateway.sessionSend({ ...ref, hostId: THEIRS }, { text: "hi", submit: true })).rejects.toMatchObject({ code: "HOST_NOT_FOUND" });
  });

  it("types nothing for a read token, and starts a CLI that asks nothing only for an admin one", async () => {
    const read = withSessions("read");
    await expect(read.gateway.sessionSend(ref, { text: "hi", submit: true })).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    const operate = withSessions("operate");
    await expect(operate.gateway.sessionStart(ref, { program: "claude", permissionMode: "bypass" })).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    // [TC-PDFLOW-071] One answer to the plan question gets planBypass there too.
    await expect(operate.gateway.sessionStart(ref, { program: "claude", permissionMode: "planBypass" })).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    expect(operate.dispatcher.submit).not.toHaveBeenCalled();
    await operate.gateway.sessionStart(ref, { program: "claude", permissionMode: "acceptEdits" });
    const admin = withSessions("admin");
    await admin.gateway.sessionStart(ref, { program: "claude", permissionMode: "bypass" });
    expect(admin.dispatcher.submit).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDAUTO-443] starts a program whose stored definition skips approvals in a milder mode only for an admin key", async () => {
    const claude: ProgramCaps = { id: "claude", label: "Claude", source: "override", startable: true, detects: true, model: true, effort: false, efforts: [], permissions: ["acceptEdits", "plan"], models: [], skips: ["acceptEdits"] };
    const operate = withSessions("operate", [], [claude]);
    await expect(operate.gateway.sessionStart(ref, { program: "claude", permissionMode: "acceptEdits" })).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    expect(operate.dispatcher.submit).not.toHaveBeenCalled();
    await operate.gateway.sessionStart(ref, { program: "claude", permissionMode: "plan" });
    const admin = withSessions("admin", [], [claude]);
    await admin.gateway.sessionStart(ref, { program: "claude", permissionMode: "acceptEdits" });
    expect(admin.dispatcher.submit).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDAUTO-464] asks for an admin key where the definitions cannot be read, and reads them without the workflow module", async () => {
    // `withSessions` gives the gateway no workflow tools, as on a server that runs without them.
    const unknown = withSessions("operate", [], null);
    await expect(unknown.gateway.sessionStart(ref, { program: "claude", permissionMode: "plan" })).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    expect(unknown.dispatcher.submit).not.toHaveBeenCalled();
    const admin = withSessions("admin", [], null);
    await admin.gateway.sessionStart(ref, { program: "claude", permissionMode: "plan" });
    expect(admin.dispatcher.submit).toHaveBeenCalledTimes(1);
  });

  it("records the length of a prompt and never the prompt", async () => {
    const { gateway, audit } = withSessions("operate");
    const outcome = await gateway.sessionSend(ref, { text: "the secret plan", submit: true });
    expect(outcome).toMatchObject({ dispatchId: "d1", status: "done", activity: { state: "busy", profile: "claude" } });
    expect(JSON.stringify(audit.mock.calls)).not.toContain("secret plan");
    expect(audit.mock.calls[0]?.[0]).toMatchObject({ tool: "session_send", metadata: { textBytes: 15 } });
  });

  it("finds only sessions that take automated input, nobody holds, nothing waits for, in the state asked", async () => {
    const open = { enabled: true, enabledFrom: "session", lease: null, pending: null };
    const session = (name: string, tmuxId: string, state: string | null, automation: Record<string, unknown> | undefined) => ({
      name, backend: "tmux", tmuxId, attached: 0, windows: 1,
      ...(state ? { activity: { state, source: "screen", profile: "claude" } } : {}),
      ...(automation ? { automation } : {}),
    });
    const { gateway } = withSessions("read", [
      session("free", "$1", "idle", open),
      session("notallowed", "$2", "idle", undefined),
      session("leased", "$3", "idle", { ...open, lease: { leaseId: "l", expiresAt: "", intervenedAt: null } }),
      session("waiting", "$4", "idle", { ...open, pending: { id: "p", action: "send", status: "queued" } }),
      session("unjudged", "$5", null, open),
      session("empty", "$6", "shell", open),
    ]);
    expect((await gateway.findFreeSessions({ want: "idle" })).map((row) => row.name)).toEqual(["free"]);
    expect((await gateway.findFreeSessions({ want: "shell" })).map((row) => [row.name, row.tmuxId])).toEqual([["empty", "$6"]]);
    expect(await gateway.findFreeSessions({ want: "idle", profile: "codex" })).toEqual([]);
    await expect(gateway.findFreeSessions({ want: "idle", hostId: THEIRS })).rejects.toMatchObject({ code: "HOST_NOT_FOUND" });
  });

  it("[TC-PDAUTO-024] lists nothing on a host that is switched off or offline, as a workflow's pick takes nothing there", async () => {
    const session = { name: "free", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { state: "idle", source: "hook", profile: "claude" }, automation: { enabled: true, enabledFrom: "session", lease: null, pending: null } };
    for (const [host, found] of [[{}, 1], [{ enabled: false }, 0], [{ online: false }, 0]] as const) {
      const { gateway } = withSessions("read", [session], [], null, host);
      expect(await gateway.findFreeSessions({ want: "idle" }), JSON.stringify(host)).toHaveLength(found);
      expect(await gateway.findFreeSessions({ want: "idle", hostId: MINE }), JSON.stringify(host)).toHaveLength(found);
    }
  });

  it("[TC-PDAUTO-196] an idle CLI whose subagents still work is not free; a command it left running does not matter", async () => {
    const session = (name: string, tmuxId: string, background?: { agents: number; others: number }) => ({
      name, backend: "tmux", tmuxId, attached: 0, windows: 1, automation: { enabled: true, enabledFrom: "session", lease: null, pending: null },
      activity: { state: "idle", source: "hook", profile: "claude", ...(background ? { background } : {}) },
    });
    const { gateway } = withSessions("read", [
      session("reviewing", "$1", { agents: 2, others: 0 }),
      session("serving", "$2", { agents: 0, others: 1 }),
      session("done", "$3", { agents: 0, others: 0 }),
      session("unsaid", "$4"),
    ]);
    const free = await gateway.findFreeSessions({ want: "idle" });
    expect(free.map((row) => [row.name, row.activity.background])).toEqual([["serving", { agents: 0, others: 1 }], ["done", { agents: 0, others: 0 }], ["unsaid", undefined]]);
  });

  it("[TC-PDMCP-145] says what a person's input was on a stopped lease and on the dispatch it refused", async () => {
    const { gateway, dispatcher } = withSessions("operate");
    dispatcher.lease.mockImplementation(async () => ({ leaseId: "l1", expiresAt: "2026-12-09T01:00:00.000Z", intervenedAt: "2026-12-09T00:30:00.000Z", intervenedBy: { source: "prompt", tag: "relay-next" } }) as never);
    expect(await gateway.sessionLease(ref, 600)).toEqual({ leaseId: "l1", expiresAt: "2026-12-09T01:00:00.000Z", intervenedAt: "2026-12-09T00:30:00.000Z", intervenedBy: { source: "prompt", tag: "relay-next" } });
    const sentence = interventionMessage({ source: "keys" });
    dispatcher.get.mockImplementation(async () => ({ id: "d2", action: "send", status: "refused", code: "LEASE_INTERVENED", message: sentence, activity: null, lines: null }) as never);
    expect(await gateway.dispatchStatus("d2")).toMatchObject({ status: "refused", code: "LEASE_INTERVENED", message: "A person typed into this session through a pdmux terminal; release the lease to continue" });
  });

  it("[TC-PDFLOW-594] gives a read-tier credential a dispatch's state, code and times, never the screen's rows or the host's sentence", async () => {
    for (const tier of ["read", "operate"] as const) {
      const { gateway, dispatcher } = withSessions(tier);
      dispatcher.get.mockImplementation(async () => ({ id: "d9", action: "screen", status: "done", code: "ok", message: "HOST-SENTENCE", activity: { state: "busy" }, lines: ["SCREEN-LINE-CANARY"] }) as never);
      const text = JSON.stringify(await gateway.dispatchStatus("d9"));
      if (tier === "read") {
        expect(text).not.toContain("SCREEN-LINE-CANARY");
        expect(text).not.toContain("HOST-SENTENCE");
        expect(text).toContain('"status":"done"');
        expect(text).toContain('"code":"ok"');
      } else {
        expect(text).toContain("SCREEN-LINE-CANARY");
      }
    }
  });

  it("returns a screen's rows", async () => {
    const { gateway } = withSessions("operate");
    expect((await gateway.dispatchStatus("d1")).lines).toEqual(["prompt"]);
  });

  it("[TC-PDMCP-181] changes each switch apart, leaves the other, and answers both with where they come from", async () => {
    const { gateway, dispatcher, audit } = withSessions("operate");
    expect(await gateway.sessionAutomationSet(ref, { wakeOnNotes: false })).toEqual({ enabled: true, enabledFrom: "organization", wakeOnNotes: false, wakeOnNotesFrom: "session" });
    expect(dispatcher.setEnabled).not.toHaveBeenCalled();
    expect(dispatcher.setWakeOnNotes.mock.calls[0]?.slice(0, 4)).toEqual([SCOPE, MINE, { backend: "native", sessionKey: ref.sessionId }, false]);
    expect(dispatcher.setWakeOnNotes.mock.calls[0]?.[4]).toEqual({ id: IDENTITY.userId, name: "MCP", by: "key" });
    expect(await gateway.sessionAutomationSet(ref, { enabled: false })).toMatchObject({ enabled: false, enabledFrom: "session", wakeOnNotes: false });
    expect(dispatcher.setWakeOnNotes).toHaveBeenCalledTimes(1);
    expect(await gateway.sessionAutomationSet(ref, { enabled: true, wakeOnNotes: true })).toEqual({ enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "session" });
    // One record for each change, as the pane menu's route leaves them.
    expect(audit.mock.calls.map(([entry]) => [entry.tool, entry.metadata.enabled, entry.metadata.wakeOnNotes])).toEqual([
      ["session_automation_set", undefined, false], ["session_automation_set", false, undefined], ["session_automation_set", true, undefined], ["session_automation_set", undefined, true],
    ]);
  });

  it("[TC-PDAUTO-542] a change over MCP is a key's, and only one of the admin tier is said to be that", async () => {
    for (const [tier, by] of [["operate", "key"], ["admin", "admin-key"]] as const) {
      const { gateway, dispatcher } = withSessions(tier);
      await gateway.sessionAutomationSet(ref, { enabled: true, wakeOnNotes: true });
      expect([tier, dispatcher.setEnabled.mock.calls[0]?.[4], dispatcher.setWakeOnNotes.mock.calls[0]?.[4]]).toMatchObject([tier, { by }, { by }]);
    }
  });

  it("[TC-PDMCP-181] refuses a change that asks for nothing, one that contradicts itself, and a read key", async () => {
    const { gateway, dispatcher } = withSessions("operate");
    for (const change of [{}, { enabled: false, wakeOnNotes: true }]) await expect(gateway.sessionAutomationSet(ref, change)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(withSessions("read").gateway.sessionAutomationSet(ref, { wakeOnNotes: false })).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    expect([dispatcher.setEnabled.mock.calls, dispatcher.setWakeOnNotes.mock.calls]).toEqual([[], []]);
  });

  it("[TC-PDMCP-182] a free session says how both switches stand and where each comes from", async () => {
    const automation = { enabled: true, enabledFrom: "session", wakeOnNotes: false, wakeOnNotesFrom: "organization", lease: null, pending: null };
    const { gateway } = withSessions("read", [{ name: "w3", backend: "tmux", tmuxId: "$3", attached: 0, windows: 1, activity: { state: "idle", source: "hook", profile: "claude" }, automation }]);
    const said = { enabled: true, enabledFrom: "session", wakeOnNotes: false, wakeOnNotesFrom: "organization" } as const;
    expect((await gateway.findFreeSessions({ want: "idle" })).map((row) => row.automation)).toEqual([said]);
    expect((await gateway.sessions(MINE)).sessions.map((row) => row.automation)).toEqual([{ ...said, leased: false }]);
  });

  it("[TC-PDAUTO-484] [TC-PDAUTO-485] lists a session only where somebody switched it on, a conversation and a shell alike", async () => {
    const at = 1_797_600_000;
    const session = (name: string, tmuxId: string, state: string, from: "session" | "organization", more: { attached?: number; since?: number } = {}) => ({
      name, backend: "tmux", tmuxId, attached: more.attached ?? 0, windows: 1, automation: { enabled: true, enabledFrom: from, lease: null, pending: null },
      activity: { state, source: "process", since: more.since ?? at - 3_600, ...(state === "idle" ? { profile: "claude" } : {}) },
    });
    const { gateway, dispatcher } = withSessions("operate", [
      session("somebodys", "$1", "idle", "organization"),
      session("offered", "$2", "idle", "session", { attached: 1 }),
      session("left", "$3", "shell", "organization"),
      session("offered-shell", "$6", "shell", "session", { attached: 1, since: at }),
    ], undefined, at);
    expect((await gateway.findFreeSessions({ want: "idle" })).map((row) => row.name)).toEqual(["offered"]);
    // The other one was left alone for an hour, and half a command may stand at its prompt.
    expect((await gateway.findFreeSessions({ want: "shell" })).map((row) => row.name)).toEqual(["offered-shell"]);
    // [TC-PDAUTO-486] Named, the conversation that is not listed takes a text all the same.
    await gateway.sessionSend({ hostId: MINE, backend: "tmux", tmuxId: "$1" }, { text: "go on", submit: true });
    expect(dispatcher.submit).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-078] throws the pane menu's switch through the same service, in scope, for operate and up", async () => {
    await expect(withSessions("read").gateway.sessionAutomationSet(ref, { enabled: true })).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    const { gateway, dispatcher, audit } = withSessions("operate");
    expect(await gateway.sessionAutomationSet(ref, { enabled: true })).toMatchObject({ enabled: true, enabledFrom: "session" });
    expect(dispatcher.setEnabled.mock.calls[0]?.slice(0, 4)).toEqual([SCOPE, MINE, { backend: "native", sessionKey: ref.sessionId }, true]);
    expect(dispatcher.setEnabled.mock.calls[0]?.[4]).toEqual({ id: IDENTITY.userId, name: "MCP", by: "key" });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "session_automation_set", metadata: expect.objectContaining({ enabled: true, choice: true }) }));
    await expect(gateway.sessionAutomationSet({ ...ref, hostId: THEIRS }, { enabled: false })).rejects.toMatchObject({ code: "HOST_NOT_FOUND" });
  });

  it("[TC-PDMCP-078] creates a session as the token's person, in the token's scope", async () => {
    await expect(withSessions("read").gateway.sessionCreate(MINE, "build")).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    const { gateway, terminal, audit } = withSessions("operate");
    expect(await gateway.sessionCreate(MINE, "build")).toEqual({ hostId: MINE, backend: "native", sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "build" });
    expect(terminal.client.createSession.mock.calls[0]).toEqual([{ userId: IDENTITY.userId, userName: "Dana", scopeId: SCOPE }, MINE, "build"]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "session_create", metadata: expect.objectContaining({ name: "build" }) }));
  });

  it("[TC-PDMCP-079] presses only listed keys, only where automated input is on, and audits how many, not which", async () => {
    const watching = { name: "main", backend: "native", sessionId: ref.sessionId, attached: 1, windows: 1 };
    const { gateway, dispatcher, terminal, audit } = withSessions("operate", [watching]);
    const sent = await gateway.sessionSendKeys(MINE, ref.sessionId, ["1", "enter", "down", "escape"]);
    expect(sent).toEqual({ hostId: MINE, sessionId: ref.sessionId, sent: 4, cols: 132, rows: 40 });
    expect(dispatcher.assertTypable.mock.calls[0]).toEqual([SCOPE, MINE, { backend: "native", sessionKey: ref.sessionId }]);
    // The bytes a terminal sends for each key, in order, and whether somebody is watching.
    expect(terminal.client.pressKeys.mock.calls[0]?.slice(1)).toEqual([MINE, ref.sessionId, ["1", "\r", "\x1b[B", "\x1b"], true]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "session_send_keys", metadata: expect.objectContaining({ keyCount: 4 }) }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain('"1"');

    // A session it is off for is refused before a terminal opens.
    await expect(gateway.sessionSendKeys(MINE, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", ["y"])).rejects.toMatchObject({ code: "SESSION_AUTOMATION_OFF" });
    // A key that is not on the list, or one too many, never reaches the session.
    await expect(gateway.sessionSendKeys(MINE, ref.sessionId, ["ctrl-c" as never])).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(gateway.sessionSendKeys(MINE, ref.sessionId, Array.from({ length: 17 }, () => "y" as const))).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(withSessions("read").gateway.sessionSendKeys(MINE, ref.sessionId, ["y"])).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    expect(terminal.client.pressKeys).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-078] answers TERMINAL_UNAVAILABLE where no terminal was given", async () => {
    const { gateway } = context();
    await expect(gateway.sessionCreate(MINE, "build")).rejects.toMatchObject({ code: "TERMINAL_UNAVAILABLE" });
  });
});

/**
 * The workflow tools reach the same service the routes call. What these pin down is what
 * the gateway adds on top: the token's scope and actor, the approval guards, a schedule
 * given as a shape, and a connection read without its headers.
 */
describe("[TC-PDMCP-104] the workflow tools", () => {
  const WORKFLOW = "w-1";
  type Doc = { nodes: { id: string; type: string; config: Record<string, unknown>; position: { x: number; y: number } }[]; edges: { id: string; from: string; to: string; when: string }[] } & Record<string, unknown>;
  const definition = (extra: Record<string, unknown> = {}): Doc => ({
    schema: "pdmux.workflow/v1",
    name: "Ship",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "gate", type: "approval", config: { title: "Ship it?", options: [{ id: "ship", label: "Ship" }] }, position: { x: 0, y: 100 } },
      { id: "deploy", type: "notify", config: { title: "deploying" }, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "e1", from: "start", to: "gate", when: "success" },
      { id: "e2", from: "gate", to: "deploy", when: "ship" },
    ],
    ...extra,
  });
  const run = (patch: Record<string, unknown> = {}) => ({
    id: "run-1",
    workflowId: WORKFLOW,
    version: 3,
    revision: 4,
    status: "needs-attention",
    definition: null,
    steps: [
      { id: "s-gate", nodeId: "gate", nodeType: "approval", status: "needs-attention", started: true },
      { id: "s-deploy", nodeId: "deploy", nodeType: "notify", status: "queued", started: false },
    ],
    ...patch,
  });

  function withWorkflows(tier: McpUserIdentity["effectiveTier"] = "operate", options: { enabled?: boolean; run?: Record<string, unknown>; canApprove?: boolean } = {}) {
    const notFound = () => new AppException("WORKFLOW_NOT_FOUND", "Workflow not found", 404);
    const inScope = (scope: string) => {
      if (scope !== SCOPE) throw notFound();
    };
    const service = {
      list: mock(async (scope: string) => (inScope(scope), [])),
      get: mock(async (scope: string, id: string) => (inScope(scope), { id, name: "Ship" })),
      versions: mock(async (scope: string) => (inScope(scope), [{ version: 3 }])),
      definition: mock(async (scope: string, _id: string, _version?: number) => (inScope(scope), definition())),
      create: mock(async (scope: string, _actor: unknown, raw: Record<string, unknown>, _options?: { enabled?: boolean }) => (inScope(scope), { id: WORKFLOW, name: "Ship", currentVersion: 1, definition: raw })),
      update: mock(async (scope: string, id: string, _actor: unknown, raw: Record<string, unknown>) => {
        inScope(scope);
        // As the real one refuses a document: with its issues.
        if (!Array.isArray(raw.nodes)) throw new AppException("WORKFLOW_INVALID", "The workflow is not valid", 400, { issues: [{ path: "nodes", code: "FIELD_REQUIRED" }] });
        return { id, name: "Ship", currentVersion: 4, definition: raw };
      }),
      setEnabled: mock(async (scope: string, id: string) => (inScope(scope), { id, name: "Ship", enabled: false })),
      remove: mock(async (scope: string, id: string) => (inScope(scope), { id, name: "Ship" })),
      runManual: mock(async (scope: string, id: string, _actor?: unknown, _inputs?: unknown, _options?: unknown) => (inScope(scope), { id: "run-1", workflowId: id, status: "pending", revision: 0 })),
      continuePreview: mock(async (scope: string, _runId: string, _actor: unknown, nodeId: string, _options?: unknown) => (inScope(scope), {
        nodeId, nodeType: nodeId === "ask" ? "agent.prompt" : "host.exec", carried: ["pick", "build"], runs: [nodeId], confirm: nodeId === "ask", session: { hostLabel: "build-1", sessionName: "w1" },
      })),
      continueRun: mock(async (scope: string, _runId: string, _actor?: unknown, _input?: unknown, _options?: unknown) => (inScope(scope), { id: "run-2", workflowId: WORKFLOW, status: "queued", revision: 0 })),
      listRuns: mock(async (scope: string, _filter?: unknown) => (inScope(scope), [{ id: "run-1", status: "succeeded" }])),
      listRunsPage: mock(async (scope: string, _filter?: unknown) => (inScope(scope), { runs: [{ id: "run-1", status: "succeeded" }], quietHidden: 3 })),
      getRun: mock(async (scope: string) => (inScope(scope), run(options.run))),
      editRun: mock(async (scope: string) => (inScope(scope), { run: run({ revision: 5 }), nodeId: "deploy", fields: ["config.title"] })),
      skipStep: mock(async (scope: string) => (inScope(scope), { run: run({ revision: 5 }), nodeId: "deploy" })),
      retryStep: mock(async (scope: string) => (inScope(scope), { run: run({ revision: 5 }), nodeId: "gate", outcome: "retried" })),
      cancelRun: mock(async () => run()),
      pauseRun: mock(async () => run()),
      resumeRun: mock(async () => run()),
      pendingApprovals: mock(async () => []),
      decide: mock(async (scope: string, stepId: string, actor: { viaKey?: { id: string } }, option: string) => {
        inScope(scope);
        // As the service refuses it: the run was started through this same key.
        if (stepId === "s-own" && actor.viaKey?.id === IDENTITY.keyId) throw new AppException("APPROVAL_STARTED_BY_THIS_KEY", "This key started the run", 403);
        return { stepId, option, runId: "run-1" };
      }),
    };
    const connections = {
      list: mock(async (scope: string) => (inScope(scope), [
        { id: "c1", name: "ci", baseUrl: "https://ci.example.test/api", origin: "https://ci.example.test", methods: ["POST"], headerNames: ["Authorization"], internal: false, kind: "http", deployment: null, siteUrl: null },
      ])),
    };
    const audit = mock();
    const gateway = new ApiFleetGateway({ ...IDENTITY, effectiveTier: tier, canApprove: options.canApprove ?? false }, {
      hosts: fakeHosts() as never,
      hostServices: {} as never,
      metrics: {} as never,
      git: {} as never,
      enrollments: {} as never,
      exec: {} as never,
      updates: {} as never,
      origin: "https://pdmux.example.test",
      scopeLabel: "my fleet",
      audit,
      workflows: {
        service: service as never,
        enabled: async () => options.enabled ?? true,
        programs: { catalog: mock(async () => []) } as never,
        connections: connections as never,
        nameOf: async (userId: string) => (userId === IDENTITY.userId ? "Dana" : null),
      },
    });
    return { gateway, service, audit };
  }

  it("[TC-PDMCP-104] acts in the token's scope, as its person, with admin authority only at the effective admin tier", async () => {
    const operate = withWorkflows("operate");
    await operate.gateway.workflowCreate({ definition: definition() });
    expect(operate.service.create.mock.calls[0]?.[0]).toBe(SCOPE);
    // The person's name, as the page stores it: a constant would name nobody on the workflow for good.
    // The key rides along so a run it starts remembers it (TC-PDMCP-077).
    expect(operate.service.create.mock.calls[0]?.[1]).toEqual({ id: IDENTITY.userId, name: "Dana", canManage: false, viaKey: { id: "tok-1", name: "laptop" } });

    const admin = withWorkflows("admin");
    await admin.gateway.workflowCreate({ definition: definition() });
    expect(admin.service.create.mock.calls[0]?.[1]).toMatchObject({ canManage: true });

    // ⚠ The granted tier says admin; the person was demoted. The service is asked with what is true now.
    const { service, gateway } = withWorkflows("operate");
    await gateway.workflowCreate({ definition: definition({ allowBypass: true }) });
    expect(service.create.mock.calls[0]?.[1]).toMatchObject({ canManage: false });
  });

  it("[TC-PDMCP-104] stores a schedule given as a shape and a zone the way the editor does, and refuses an unknown zone", async () => {
    const { gateway, service } = withWorkflows();
    const scheduled = definition();
    scheduled.nodes[0] = { id: "start", type: "trigger.schedule", config: { cron: "" }, position: { x: 0, y: 0 } };
    const answer = (await gateway.workflowCreate({ definition: scheduled, schedule: { shape: { kind: "daily", hour: 9, minute: 30 }, timeZone: "Asia/Seoul" } })) as { schedule: unknown };
    const saved = service.create.mock.calls[0]?.[2] as { nodes: { config: Record<string, unknown> }[] };
    // 09:30 in Seoul is 00:30 UTC, and Seoul has no daylight saving: exact.
    expect(saved.nodes[0]?.config).toEqual({ cron: "30 0 * * *", timezone: "UTC" });
    expect(answer.schedule).toEqual({ cron: "30 0 * * *", timezone: "UTC", exact: true });

    await expect(gateway.workflowCreate({ definition: scheduled, schedule: { shape: { kind: "daily", hour: 9, minute: 30 }, timeZone: "Mars/Olympus" } })).rejects.toMatchObject({
      code: "WORKFLOW_INVALID",
      details: { issues: [expect.objectContaining({ code: "TIMEZONE_INVALID" })] },
    });
    expect(service.create).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-129] refuses a new workflow whose approval grants a permission, before the service saves anything", async () => {
    const { gateway, service, audit } = withWorkflows("admin", { canApprove: true });
    const granting = definition();
    granting.nodes.splice(1, 0, { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 50 } });
    granting.edges = [
      { id: "e0", from: "start", to: "pick", when: "success" },
      { id: "e1", from: "pick", to: "gate", when: "success" },
      { id: "e2", from: "gate", to: "deploy", when: "ship" },
    ];
    (granting.nodes[2] as { config: Record<string, unknown> }).config = { title: "Ship it?", options: [{ id: "ship", label: "Ship", grants: ["push-main"] }] };
    await expect(gateway.workflowCreate({ definition: granting })).rejects.toMatchObject({ code: "APPROVAL_NEEDS_PERSON", details: { approval: "gate" } });
    expect(service.create).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "workflow_create", metadata: { refused: "APPROVAL_NEEDS_PERSON" } }));
    // Without the grant the same workflow is saved.
    await gateway.workflowCreate({ definition: definition() });
    expect(service.create).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-106] refuses a new version that routes around an approval, before the service saves anything", async () => {
    const { gateway, service, audit } = withWorkflows();
    const around = definition();
    around.edges.push({ id: "e3", from: "start", to: "deploy", when: "success" });
    await expect(gateway.workflowUpdate(WORKFLOW, { definition: around })).rejects.toMatchObject({ code: "APPROVAL_NEEDS_PERSON" });
    expect(service.update).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "workflow_update", metadata: { refused: "APPROVAL_NEEDS_PERSON" } }));

    // An ordinary change still saves; a document the parser refuses goes on for the service's issues.
    const renamed = definition();
    renamed.nodes[2] = { id: "deploy", type: "notify", config: { title: "deploying v2" }, position: { x: 0, y: 200 } };
    await gateway.workflowUpdate(WORKFLOW, { definition: renamed });
    await expect(gateway.workflowUpdate(WORKFLOW, { definition: { name: "broken" } })).rejects.toMatchObject({ code: "WORKFLOW_INVALID", details: { issues: [expect.objectContaining({ path: "nodes" })] } });
    expect(service.update).toHaveBeenCalledTimes(2);
  });

  it("[TC-PDMCP-110] a key that may not approve saves a workflow turned off and cannot turn one on", async () => {
    // ⚠ Without this, a copy of a gated workflow minus its gate, with the original turned off,
    // runs exactly what the gate stood in front of (workflowUpdate refuses only the edit in place).
    const plain = withWorkflows("operate");
    const saved = (await plain.gateway.workflowCreate({ definition: definition() })) as { note?: string };
    expect(plain.service.create.mock.calls[0]?.[3]).toEqual({ enabled: false });
    expect(saved.note).toContain("workflows page");
    expect(plain.audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "workflow_create", metadata: expect.objectContaining({ enabled: false }) }));
    await expect(plain.gateway.workflowSetEnabled(WORKFLOW, true)).rejects.toMatchObject({ code: "APPROVAL_KEY_NOT_ALLOWED" });
    expect(plain.service.setEnabled).not.toHaveBeenCalled();
    expect(plain.audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "workflow_set_enabled", metadata: { enabled: true, refused: "APPROVAL_KEY_NOT_ALLOWED" } }));
    // Off is always safe: it stops runs from starting.
    await plain.gateway.workflowSetEnabled(WORKFLOW, false);
    expect(plain.service.setEnabled).toHaveBeenCalledTimes(1);

    // The admin tier is not the approve scope: an admin key without it is held the same way.
    const admin = withWorkflows("admin");
    await admin.gateway.workflowCreate({ definition: definition() });
    expect(admin.service.create.mock.calls[0]?.[3]).toEqual({ enabled: false });

    // A key an administrator allowed to approve may already decide this workflow's gates, so it turns one on.
    const approver = withWorkflows("operate", { canApprove: true });
    const on = (await approver.gateway.workflowCreate({ definition: definition() })) as { note?: string };
    expect(approver.service.create.mock.calls[0]?.[3]).toEqual({ enabled: true });
    expect(on.note).toBeUndefined();
    await approver.gateway.workflowSetEnabled(WORKFLOW, true);
    expect(approver.service.setEnabled).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-106] never skips an approval step, and still retries one (that asks the person again)", async () => {
    const { gateway, service } = withWorkflows();
    await expect(gateway.workflowStepSkip("run-1", "s-gate", 4)).rejects.toMatchObject({ code: "APPROVAL_NEEDS_PERSON", details: { approval: "gate" } });
    expect(service.skipStep).not.toHaveBeenCalled();
    await gateway.workflowStepRetry("run-1", "s-gate", 4);
    expect(service.retryStep).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-106] checks a run edit against the run's version when the run has no copy of its own", async () => {
    const { gateway, service } = withWorkflows("operate", { run: { status: "running", steps: [{ id: "s-gate", nodeId: "gate", nodeType: "approval", status: "waiting", started: true }] } });
    // Inserting before what the approval guards rewires its way out.
    await expect(gateway.workflowRunEdit("run-1", { revision: 4, action: "insert", nodeId: "deploy", position: "before", node: { type: "notify", config: { title: "x" } } })).rejects.toMatchObject({ code: "APPROVAL_NEEDS_PERSON" });
    expect(service.definition.mock.calls[0]).toEqual([SCOPE, WORKFLOW, 3]);
    // An edit to a step past the approval that keeps it in place goes through.
    await gateway.workflowRunEdit("run-1", { revision: 4, action: "update", nodeId: "deploy", node: { config: { title: "deploying v2" } } });
    expect(service.editRun).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-105] answers a stale revision with the revision now, before previewing anything", async () => {
    const { gateway, service } = withWorkflows();
    await expect(gateway.workflowRunEdit("run-1", { revision: 3, action: "delete", nodeId: "gate" })).rejects.toMatchObject({ code: "RUN_REVISION_CHANGED", details: { revision: 4 } });
    expect(service.definition).not.toHaveBeenCalled();
    expect(service.editRun).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-105] starts only while workflows are on, and records input keys, never values", async () => {
    const off = withWorkflows("operate", { enabled: false });
    await expect(off.gateway.workflowRunStart(WORKFLOW, {})).rejects.toMatchObject({ code: "WORKFLOWS_DISABLED" });
    expect(off.service.runManual).not.toHaveBeenCalled();

    const { gateway, audit } = withWorkflows();
    const started = await gateway.workflowRunStart(WORKFLOW, { prompt: "a secret plan" });
    expect(started.run.status).toBe("pending");
    expect(JSON.stringify(audit.mock.calls)).not.toContain("a secret plan");
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "workflow_run_start", metadata: expect.objectContaining({ inputKeys: ["prompt"] }) }));
  });

  it("[TC-PDMCP-113] continues a run as the token's person, plans only a step that types into a session, and audits no inputs", async () => {
    const off = withWorkflows("operate", { enabled: false });
    await expect(off.gateway.workflowRunContinue("run-1", "tests", false)).rejects.toMatchObject({ code: "WORKFLOWS_DISABLED" });
    expect(off.service.continueRun).not.toHaveBeenCalled();

    const { gateway, service, audit } = withWorkflows();
    expect(await gateway.workflowRunContinuePlan("run-1", "tests")).toBeNull();
    const plan = await gateway.workflowRunContinuePlan("run-1", "ask");
    expect(plan).toMatchObject({
      willDestroy: [{ type: "session-input", label: "build-1 / w1" }, { type: "carried-step", count: 2 }, { type: "step-run-again", count: 1 }],
      retryWith: { runId: "run-1", nodeId: "ask", confirm: true },
    });
    expect(service.continueRun, "a plan made a run").not.toHaveBeenCalled();

    expect(await gateway.workflowRunContinue("run-1", "ask", true)).toEqual({ run: { id: "run-2", workflowId: WORKFLOW, status: "queued", revision: 0 } });
    // The page's call, in this token's scope, as its person, naming the key; a key that may not approve cannot run what is turned off.
    expect(service.continueRun.mock.calls[0]?.slice(0, 2)).toEqual([SCOPE, "run-1"]);
    expect(service.continueRun.mock.calls[0]?.[2]).toMatchObject({ id: IDENTITY.userId, viaKey: { id: IDENTITY.keyId } });
    expect(service.continueRun.mock.calls[0]?.slice(3)).toEqual([{ nodeId: "ask", confirm: true }, { allowDisabled: false }]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "workflow_run_continue",
      target: { type: "workflow-run", id: "run-2" },
      metadata: { workflowId: WORKFLOW, fromRunId: "run-1", nodeId: "ask", status: "queued", confirmed: true },
    }));
  });

  it("[TC-PDMCP-104] plans a delete without deleting", async () => {
    const { gateway, service } = withWorkflows();
    const plan = await gateway.workflowDeletePlan(WORKFLOW);
    expect(plan.retryWith).toEqual({ workflowId: WORKFLOW, confirm: true });
    expect(service.remove).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-107] gives a connection's name and origin and nothing else", async () => {
    const { gateway } = withWorkflows("read");
    expect(await gateway.httpConnections()).toEqual([{ name: "ci", origin: "https://ci.example.test", kind: "http" }]);
  });

  it("[TC-PDMCP-077] decides only with a key allowed to approve, as the key, and never on a run the key started", async () => {
    // Not allowed: refused before the service is asked, and the attempt is on the trail.
    const plain = withWorkflows("admin");
    await expect(plain.gateway.workflowApprovalDecide("s-gate", "ship")).rejects.toMatchObject({ code: "APPROVAL_KEY_NOT_ALLOWED", statusCode: 403 });
    expect(plain.service.decide).not.toHaveBeenCalled();
    expect(plain.audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "workflow_approval_decide", metadata: expect.objectContaining({ refused: "APPROVAL_KEY_NOT_ALLOWED" }) }));

    // A read token has no business deciding, allowed or not.
    await expect(withWorkflows("read", { canApprove: true }).gateway.workflowApprovalDecide("s-gate", "ship")).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });

    const { gateway, service, audit } = withWorkflows("operate", { canApprove: true });
    expect(await gateway.workflowApprovalDecide("s-gate", "ship")).toEqual({ stepId: "s-gate", option: "ship", runId: "run-1" });
    // The page's call, in this token's scope, as its person, naming the key it came through.
    expect(service.decide.mock.calls[0]?.slice(0, 2)).toEqual([SCOPE, "s-gate"]);
    expect(service.decide.mock.calls[0]?.[2]).toMatchObject({ id: IDENTITY.userId, name: "Dana", canManage: false, viaKey: { id: "tok-1", name: "laptop" } });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "workflow_approval_decide", target: { type: "workflow-run", id: "run-1" } }));

    await expect(gateway.workflowApprovalDecide("s-own", "ship")).rejects.toMatchObject({ code: "APPROVAL_STARTED_BY_THIS_KEY" });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ refused: "APPROVAL_STARTED_BY_THIS_KEY" }) }));
  });

  it("[TC-PDMCP-077] starts a run naming the key, so the run can refuse it later", async () => {
    const { gateway, service } = withWorkflows();
    await gateway.workflowRunStart(WORKFLOW, {});
    expect(service.runManual.mock.calls[0]?.[2]).toMatchObject({ viaKey: { id: IDENTITY.keyId } });
  });

  it("[TC-PDFLOW-054] lets only a key that may approve run what is turned off", async () => {
    const plain = withWorkflows();
    await plain.gateway.workflowRunStart(WORKFLOW, {});
    expect(plain.service.runManual.mock.calls[0]?.[4]).toEqual({ allowDisabled: false, subject: null });
    const approver = withWorkflows("operate", { canApprove: true });
    await approver.gateway.workflowRunStart(WORKFLOW, {});
    expect(approver.service.runManual.mock.calls[0]?.[4]).toEqual({ allowDisabled: true, subject: null });
  });

  it("[TC-PDMCP-132] a run list asks for one issue by its key, and a run starts about the issue it is given", async () => {
    const queue = withWorkflows();
    await queue.gateway.workflowRunsList({ subject: "acme/app#5" });
    expect(queue.service.listRunsPage.mock.calls[0]?.[1]).toMatchObject({ subject: "acme/app#5", showCheckOnly: false });
    await queue.gateway.workflowRunsList({});
    expect(queue.service.listRunsPage.mock.calls[1]?.[1]).not.toHaveProperty("subject");
    expect(queue.service.listRunsPage.mock.calls[0]?.[1]).not.toHaveProperty("includeDry");
    await queue.gateway.workflowRunsList({ subject: "acme/app#5", includeDry: true });
    expect(queue.service.listRunsPage.mock.calls[2]?.[1]).toMatchObject({ subject: "acme/app#5", includeDry: true });
    await queue.gateway.workflowRunStart(WORKFLOW, {}, { subject: { key: "OPS-7", url: "https://tracker.example/OPS-7" } });
    expect(queue.service.runManual.mock.calls[0]?.[4]).toEqual({ allowDisabled: false, subject: { key: "OPS-7", url: "https://tracker.example/OPS-7" } });
  });

  it("[TC-PDMCP-153] a run list leaves out runs that only checked and says how many, unless it is told to include them", async () => {
    const { gateway, service } = withWorkflows();
    expect(await gateway.workflowRunsList({ workflowId: WORKFLOW })).toEqual({ runs: [{ id: "run-1", status: "succeeded" }], quietHidden: 3 });
    expect(service.listRunsPage.mock.calls[0]?.[1]).toMatchObject({ workflowId: WORKFLOW, showCheckOnly: false });
    await gateway.workflowRunsList({ includeCheckOnly: true });
    expect(service.listRunsPage.mock.calls[1]?.[1]).toMatchObject({ showCheckOnly: true });
  });

  it("[TC-PDMCP-140] starts a dry run when the key asks for one, and audits that it did", async () => {
    const { gateway, service, audit } = withWorkflows();
    await gateway.workflowRunStart(WORKFLOW, { prompt: "a secret plan" }, { dryRun: true });
    expect(service.runManual.mock.calls[0]?.[4]).toEqual({ allowDisabled: false, dryRun: true, subject: null });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "workflow_run_start", metadata: expect.objectContaining({ dryRun: true, inputKeys: ["prompt"] }) }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain("a secret plan");
    // Asking for none is the start it always was, audit included.
    await gateway.workflowRunStart(WORKFLOW, {}, { dryRun: false });
    expect(service.runManual.mock.calls[1]?.[4]).toEqual({ allowDisabled: false, subject: null });
    expect(audit.mock.calls.at(-1)?.[0]?.metadata).not.toHaveProperty("dryRun");
  });

  it("[TC-PDMCP-175] asks the service for a dry run's files only when the key does, and audits that", async () => {
    const { gateway, service, audit } = withWorkflows();
    await gateway.workflowRunStart(WORKFLOW, {}, { dryRun: true, dryRunFiles: true });
    expect(service.runManual.mock.calls[0]?.[4]).toEqual({ allowDisabled: false, dryRun: true, dryRunFiles: true, subject: null });
    expect(audit.mock.calls.at(-1)?.[0]?.metadata).toMatchObject({ dryRun: true, dryRunFiles: true });
  });

  it("[TC-PDMCP-104] answers WORKFLOWS_UNAVAILABLE on a server without the workflow module", async () => {
    const { gateway } = context();
    await expect(gateway.workflowsList()).rejects.toMatchObject({ code: "WORKFLOWS_UNAVAILABLE" });
  });

  it("[TC-PDAUTO-085] gives a session step's transcript path and conversation id at the operate tier and above, and no output to a read key", async () => {
    const transcriptPath = "/home/dev/.claude/projects/-work/3f1c.jsonl";
    const steps = [
      { id: "s-start", nodeId: "start", nodeType: "agent.start", status: "succeeded", started: true, output: { sessionKey: "$1", conversationId: "3f1c", transcriptPath } },
      { id: "s-deploy", nodeId: "deploy", nodeType: "notify", status: "queued", started: false, output: null },
    ];
    const outputs = (answer: unknown) => ((answer as { steps?: unknown[]; run?: { steps: unknown[] } }).steps ?? (answer as { run: { steps: unknown[] } }).run.steps)
      .map((step) => (step as { output: Record<string, unknown> | null }).output);
    for (const tier of ["read", "operate", "admin"] as const) {
      const { gateway, service } = withWorkflows(tier, { run: { steps } });
      service.retryStep.mockImplementation(async () => ({ run: run({ steps }), nodeId: "start", outcome: "retried" }));
      const answers = [await gateway.workflowRunGet("run-1")];
      if (tier !== "read") answers.push(await gateway.workflowStepRetry("run-1", "s-start", 4));
      for (const answer of answers) {
        const [start, deploy] = outputs(answer);
        // A read key gets a run's status, not a step's output (runForReadKey): not even the conversation id.
        if (tier === "read") expect(start).toBeNull();
        else expect(start).toMatchObject({ conversationId: "3f1c", transcriptPath });
        expect(deploy).toBeNull();
      }
    }
    // What the service holds is not changed by what a reader is given.
    expect(steps[0]?.output).toMatchObject({ transcriptPath });
  });
});
