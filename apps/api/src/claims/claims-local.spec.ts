import { afterEach, describe, expect, it } from "bun:test";
import type { AgentDownstream, AgentLocalRequest, AgentLocalResult } from "@pdmux/protocol";

import { AgentLocalService, LOCAL_REQUESTS_PER_WINDOW } from "../agents/agent-local.service";
import { HostBudget } from "../agents/host-budget";
import type { AuditEntry } from "../audit/audit-events";
import { Host } from "../hosts/host.entity";
import { registerClaimOperations } from "./claims-local";
import { claimsHarness, HOST_A, HOST_B, HOST_X, NATIVE_1, tmux, native, type ClaimsHarness } from "./testing/claims-harness";

const open: ClaimsHarness[] = [];

afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

let sequence = 0;
const requestId = (): string => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;

interface LocalHarness {
  h: ClaimsHarness;
  local: AgentLocalService;
  sent: Array<{ hostId: string; frame: AgentDownstream }>;
  audits: AuditEntry[];
  ask(hostId: string, request: Omit<AgentLocalRequest, "requestId">): Promise<AgentLocalResult>;
}

async function harness(budget?: HostBudget): Promise<LocalHarness> {
  const h = await claimsHarness();
  open.push(h);
  const sent: LocalHarness["sent"] = [];
  const audits: AuditEntry[] = [];
  const hosts = h.db.getRepository(Host);
  const local = new AgentLocalService(
    { getById: (id) => hosts.findOne({ where: { id } }) },
    (hostId, frame) => { sent.push({ hostId, frame }); return true; },
    budget,
    () => h.clock.now,
  );
  registerClaimOperations(local, h.service, async (entry) => { audits.push(entry); });
  return { h, local, sent, audits, ask: (hostId, request) => local.handle(hostId, { requestId: requestId(), ...request }) };
}

const inTmux = (tmuxId: string): AgentLocalRequest["session"] => ({ backend: "tmux", tmuxId });

describe("[TC-PDCOORD-028] a local request acts as the session the agent found, on the host whose connection carried it", () => {
  it("[TC-PDCOORD-028] sets, checks and releases as that session, and answers on that host's connection", async () => {
    const { h, ask, sent } = await harness();
    await h.report(HOST_A, [tmux("$3", "api"), tmux("$4", "docs")]);
    const set = await ask(HOST_A, { op: "claimSet", session: inTmux("$3"), claimSet: { repo: "org/app", issue: "PD-1", paths: ["src/api/**"], stage: "implement" } });
    expect(set.code).toBe("ok");
    expect(set.claimSet?.created).toBe(true);
    expect(sent.map((entry) => [entry.hostId, entry.frame.type])).toEqual([[HOST_A, "localResult"]]);
    expect(sent[0]?.frame).toEqual({ type: "localResult", result: set });
    const [row] = await h.rows();
    expect([row?.hostId, row?.backend, row?.sessionKey]).toEqual([HOST_A, "tmux", "$3"]);

    // The other session's check sees the claim; the owner's own check leaves it out.
    const other = await ask(HOST_A, { op: "claimCheck", session: inTmux("$4"), claimCheck: { repo: "org/app", paths: ["src/**"] } });
    expect(other.claimCheck?.overlaps.map((overlap) => [overlap.owner, overlap.hostLabel, overlap.pairs])).toEqual([["api", "build-01", [{ mine: "src/**", theirs: "src/api/**" }]]]);
    expect((await ask(HOST_A, { op: "claimCheck", session: inTmux("$3"), claimCheck: { repo: "org/app", paths: ["src/**"] } })).claimCheck?.overlaps).toEqual([]);

    // A session releases only its own claim: $4 has none, and $3's stays.
    expect((await ask(HOST_A, { op: "claimRelease", session: inTmux("$4"), claimRelease: { repo: "org/app" } })).code).toBe("CLAIM_NOT_FOUND");
    expect(await h.rows()).toHaveLength(1);
    const released = await ask(HOST_A, { op: "claimRelease", session: inTmux("$3"), claimRelease: { repo: "org/app" } });
    expect([released.code, released.claimRelease?.claim.id]).toEqual(["ok", set.claimSet?.claim.id]);
    expect(await h.rows()).toHaveLength(0);
  });

  it("[TC-PDCOORD-028] refuses a session its host has not reported, and keeps another organization's host out", async () => {
    const { h, ask } = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [native(NATIVE_1)]);
    // `$3` is HOST_A's; over HOST_B's connection it names nothing.
    expect((await ask(HOST_B, { op: "claimSet", session: inTmux("$3"), claimSet: { repo: "org/app", paths: [], stage: "plan" } })).code).toBe("CLAIM_SESSION_NOT_FOUND");
    expect((await ask(HOST_B, { op: "claimSet", session: { backend: "native", sessionId: NATIVE_1 }, claimSet: { repo: "org/app", paths: [], stage: "plan" } })).code).toBe("ok");
    await h.report(HOST_X, [tmux("$3")]);
    const elsewhere = await ask(HOST_X, { op: "claimCheck", session: inTmux("$3"), claimCheck: { repo: "org/app", paths: [] } });
    expect([elsewhere.code, elsewhere.claimCheck?.overlaps]).toEqual(["ok", []]);
  });
});

describe("[TC-PDCOORD-029] a local request goes through the same claim rules as the other paths", () => {
  it("[TC-PDCOORD-029] refuses what the REST and MCP paths refuse, with their codes, and announces a new overlap once", async () => {
    const { h, ask } = await harness();
    await h.report(HOST_A, [tmux("$3"), tmux("$4")]);
    const set = (tmuxId: string, claimSet: NonNullable<AgentLocalRequest["claimSet"]>) => ask(HOST_A, { op: "claimSet", session: inTmux(tmuxId), claimSet });
    expect((await set("$3", { repo: "org/app", paths: ["/etc/**"], stage: "plan" })).code).toBe("CLAIM_PATH_INVALID");
    expect((await set("$3", { repo: "https://x-access-token:abc@github.com/org/app", paths: [], stage: "plan" })).code).toBe("CLAIM_REPO_INVALID");
    expect((await set("$3", { repo: "org/app", paths: [], stage: "ship" })).code).toBe("CLAIM_STAGE_INVALID");
    expect(await h.rows()).toHaveLength(0);

    await set("$3", { repo: "org/app", paths: ["src/**"], stage: "plan" });
    expect(h.notices).toHaveLength(0);
    const second = await set("$4", { repo: "org/app", paths: ["src/api/x.ts"], stage: "implement" });
    expect(second.claimSet?.overlaps).toHaveLength(1);
    expect(h.notices.map((notice) => notice.event)).toEqual(["claim.overlap"]);
    // Set again unchanged: a refresh announces nothing.
    await set("$4", { repo: "org/app", paths: ["src/api/x.ts"], stage: "implement" });
    expect(h.notices).toHaveLength(1);
  });
});

describe("[TC-PDCOORD-030] a local change is audited as the session on the host, never with its patterns", () => {
  it("[TC-PDCOORD-030] records set and release with the REST fields and the session, and a check records nothing", async () => {
    const { h, ask, audits } = await harness();
    await h.report(HOST_A, [tmux("$3", "api")]);
    const set = await ask(HOST_A, { op: "claimSet", session: inTmux("$3"), claimSet: { repo: "org/app", issue: "PD-1", paths: ["src/secret-plan/**", "docs/x.md"], stage: "implement" } });
    await ask(HOST_A, { op: "claimCheck", session: inTmux("$3"), claimCheck: { repo: "org/app", paths: ["src/**"] } });
    await ask(HOST_A, { op: "claimRelease", session: inTmux("$3"), claimRelease: { repo: "org/app" } });
    const id = set.claimSet?.claim.id;
    expect(audits).toEqual([
      { action: "claim.set", actorId: null, actorName: "api (build-01)", targetType: "claim", targetId: id, metadata: { repo: "org/app", issue: "PD-1", stage: "implement", patterns: 2, hostId: HOST_A, created: true, via: "agent", backend: "tmux", session: "$3" } },
      { action: "claim.release", actorId: null, actorName: "api (build-01)", targetType: "claim", targetId: id, metadata: { repo: "org/app", issue: "PD-1", stage: "implement", patterns: 2, hostId: HOST_A, via: "agent", backend: "tmux", session: "$3" } },
    ]);
    expect(JSON.stringify(audits)).not.toContain("secret-plan");
  });
});

describe("[TC-PDCOORD-031] local requests have their own budget per host", () => {
  it("[TC-PDCOORD-031] refuses past the budget on that host only, and allows again once the window passes", async () => {
    expect(LOCAL_REQUESTS_PER_WINDOW).toBe(60);
    const { h, ask } = await harness(new HostBudget(2, 60_000));
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    const check = (hostId: string, tmuxId: string) => ask(hostId, { op: "claimCheck", session: inTmux(tmuxId), claimCheck: { repo: "org/app", paths: [] } });
    expect((await check(HOST_A, "$3")).code).toBe("ok");
    expect((await check(HOST_A, "$3")).code).toBe("ok");
    expect((await check(HOST_A, "$3")).code).toBe("LOCAL_RATE_LIMITED");
    expect((await check(HOST_B, "$5")).code).toBe("ok");
    h.clock.now += 60_001;
    expect((await check(HOST_A, "$3")).code).toBe("ok");
  });
});

describe("[TC-PDCOORD-032] every local request is answered by name", () => {
  it("[TC-PDCOORD-032] answers an operation it does not know, a missing payload and a session without an id", async () => {
    const { h, ask, sent } = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    const unknown = await ask(HOST_A, { op: "grantCheck", session: inTmux("$3") });
    expect([unknown.op, unknown.code]).toEqual(["grantCheck", "LOCAL_OP_UNSUPPORTED"]);
    expect((await ask(HOST_A, { op: "claimSet", session: inTmux("$3") })).code).toBe("LOCAL_REQUEST_INVALID");
    expect((await ask(HOST_A, { op: "claimCheck", session: { backend: "native" }, claimCheck: { repo: "org/app", paths: [] } })).code).toBe("LOCAL_REQUEST_INVALID");
    expect(sent).toHaveLength(3);
    expect(sent.every((entry) => entry.hostId === HOST_A && entry.frame.type === "localResult")).toBe(true);
  });

  it("[TC-PDCOORD-032] answers a host that no longer exists, and a failure it did not expect, instead of staying silent", async () => {
    const sent: AgentDownstream[] = [];
    const local = new AgentLocalService({ getById: async () => null }, (_hostId, frame) => { sent.push(frame); return true; });
    local.register("claimCheck", async () => { throw new Error("boom"); });
    const request = { requestId: requestId(), op: "claimCheck", session: inTmux("$3"), claimCheck: { repo: "org/app", paths: [] } };
    expect((await local.handle(HOST_A, request)).code).toBe("HOST_NOT_FOUND");
    const broken = new AgentLocalService({ getById: async () => { throw new Error("database down"); } }, (_hostId, frame) => { sent.push(frame); return true; });
    broken.register("claimCheck", async () => ({ code: "ok", message: "" }));
    expect((await broken.handle(HOST_A, request)).code).toBe("LOCAL_FAILED");
    expect(sent).toHaveLength(2);
    expect(() => local.register("claimCheck", async () => ({ code: "ok", message: "" }))).toThrow();
  });
});
