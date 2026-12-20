import { afterEach, describe, expect, it } from "bun:test";

import { AppException } from "../common/app-exception";
import type { HostView } from "../hosts/host-view";
import type { McpTier } from "../mcp/mcp-tier";
import { cleanEngineRuns, engineRun, flow, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import { WorkflowStep } from "./workflow.entity";

/** A clean-up command on the host that the run's pick chose: that host, as it stands when the clean-up runs, and no other. */
afterEach(cleanEngineRuns);

const FIRST = "a1111111-1111-4111-8111-111111111111";
const SECOND = "a2222222-2222-4222-8222-222222222222";

interface Fleet {
  f: EngineRun;
  /** Each host as it is now: whose it is, its tags, and whether a session can be picked on it. */
  hosts: Map<string, { organizationId: string; tags: string[]; free: boolean }>;
  owner: { tier: McpTier | null };
}

async function fleet(): Promise<Fleet> {
  const hosts: Fleet["hosts"] = new Map([[FIRST, { organizationId: ORG, tags: ["build"], free: false }], [SECOND, { organizationId: ORG, tags: ["build"], free: true }]]);
  const owner: Fleet["owner"] = { tier: "admin" };
  const view = (id: string): HostView => {
    const host = hosts.get(id);
    if (host?.organizationId !== ORG) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    return {
      id, label: id.slice(0, 2), online: true, enabled: true, tags: host.tags, agentVersion: "0.1.50", capabilities: ["files"],
      resource: { cpuPct: 5, memPct: 20, load1: 0.1 },
      sessions: host.free ? [{ name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { state: "shell", source: "process" }, automation: { enabled: true, enabledFrom: "session", lease: null, pending: null } }] : [],
    } as unknown as HostView;
  };
  const f = await engineRun({
    hosts: {
      list: async () => [...hosts.keys()].filter((id) => hosts.get(id)?.organizationId === ORG).map(view),
      getView: async (_organizationId: string, id: string) => view(id),
      getById: async (id: string) => ({ organizationId: hosts.get(id)?.organizationId ?? null }),
      heartbeatReceivedAt: () => f.clock.now,
    } as never,
    authority: { ceilingFor: async () => owner.tier },
  });
  return { f, hosts, owner };
}

const MINUTE = 60_000;
const command = (id: string, config: Json, extra: Json = {}): Json => ({ id, type: "host.exec", config: { command: id, ...config }, ...extra });
/** Picks a session, fails on its host, and a minute later cleans up on the host of the pick. */
const work = (extra: Json = {}): Json => flow([
  { id: "pick", type: "session.pick", config: { want: "shell" } },
  command("build", {}),
  { id: "clean", type: "cleanup.start" },
  { id: "minute", type: "delay", config: { ms: MINUTE } },
  command("undo", { session: "pick" }),
], [["start", "pick"], ["pick", "build"], ["clean", "minute"], ["minute", "undo"]], extra);
const commands = (f: EngineRun): unknown[] => f.out.filter((one) => one.kind === "exec").map((one) => [one.what.command, one.what.hostId]);

/** Runs `raw` until its clean-up waits, lets `change` happen to the fleet, and lets the clean-up go on. */
async function cleaned(raw: Json, change: (all: Fleet) => void = () => undefined): Promise<{ sent: unknown[]; undo: Json; cleanup: string; f: EngineRun }> {
  const all = await fleet();
  const { f } = all;
  f.answers.set("build", { exitCode: 2 });
  const { id, status, cleanupStatus } = await f.start(raw);
  expect({ status, cleanupStatus }).toEqual({ status: "failed", cleanupStatus: "running" });
  change(all);
  f.clock.now += MINUTE;
  await f.settle();
  const { status: end, code, message } = (await f.steps(id)).get("undo")!;
  return { sent: commands(f), undo: { status: end, code, message }, cleanup: (await f.run(id)).cleanupStatus, f };
}

describe("a clean-up command on the host of the run's pick", () => {
  it("[TC-PDAUTO-506] runs on the host the pick chose, in no session and without its lease", async () => {
    const one = await cleaned(work({ hostScope: { tags: ["build"], hostIds: [FIRST, SECOND] } }));
    expect(one.undo).toMatchObject({ status: "succeeded", code: null });
    expect(one.cleanup).toBe("succeeded");
    expect(one.sent).toEqual([["build", SECOND], ["undo", SECOND]]);
    expect(one.f.out.filter((what) => what.kind === "dispatch")).toEqual([]);
  });

  it("[TC-PDAUTO-506] fails and goes to no other host when the pick never picked a session", async () => {
    const one = await cleaned(flow([
      command("build", { hostId: FIRST }),
      { id: "pick", type: "session.pick", config: { want: "shell" } },
      { id: "clean", type: "cleanup.start" },
      { id: "minute", type: "delay", config: { ms: MINUTE } },
      command("undo", { session: "pick" }),
    ], [["start", "build"], ["build", "pick"], ["clean", "minute"], ["minute", "undo"]]));
    expect(one.undo).toEqual({ status: "failed", code: "SESSION_NOT_PICKED", message: "pick picked no session in this run, so there is no host to run this on" });
    expect(one.sent).toEqual([["build", FIRST]]);
    expect(one.cleanup).toBe("failed");
  });

  it("[TC-PDAUTO-506] takes the last pass's host when a repeat group picked more than once", async () => {
    const all = await fleet();
    const { f, hosts } = all;
    // The first host has the free session until a command ran, the second one from then on.
    const ran = (): boolean => commands(f).length > 0;
    hosts.set(FIRST, { organizationId: ORG, tags: [], get free() { return !ran(); } });
    hosts.set(SECOND, { organizationId: ORG, tags: [], get free() { return ran(); } });
    f.answers.set("build", { exitCode: 2 });
    f.answers.set("stop", { exitCode: 3 });
    const { id } = await f.start(flow([
      { id: "loop", type: "repeat", config: { max: 2 } },
      { id: "pick", type: "session.pick", config: { want: "shell" }, group: "loop" },
      command("build", {}, { group: "loop" }),
      command("stop", { hostId: FIRST }),
      { id: "clean", type: "cleanup.start" },
      command("undo", { session: "pick" }),
    ], [["start", "loop"], ["pick", "build"], ["build", "loop", "failure"], ["loop", "stop", "exhausted"], ["clean", "undo"]]));
    const picks = await f.db.getRepository(WorkflowStep).find({ where: { runId: id, nodeId: "pick" }, order: { pass: "ASC" } });
    expect(picks.map((pick) => pick.output?.hostId)).toEqual([FIRST, SECOND]);
    expect(commands(f).at(-1)).toEqual(["undo", SECOND]);
  });

  it("[TC-PDAUTO-507] sends nothing to a host that has lost the tag the workflow's scope asks for, or left the organization", async () => {
    const scope = { hostScope: { tags: ["build"] } };
    const gone: Array<[string, string, (all: Fleet) => void]> = [
      ["its tag", "HOST_OUT_OF_SCOPE", ({ hosts }) => { hosts.get(SECOND)!.tags = ["lab"]; }],
      ["every tag", "HOST_OUT_OF_SCOPE", ({ hosts }) => { hosts.get(SECOND)!.tags = []; }],
      ["the organization", "HOST_NOT_FOUND", ({ hosts }) => { hosts.get(SECOND)!.organizationId = "personal:other"; }],
      ["the fleet", "HOST_NOT_FOUND", ({ hosts }) => { hosts.delete(SECOND); }],
    ];
    for (const [what, code, change] of gone) {
      const one = await cleaned(work(scope), change);
      expect([what, one.undo.status, one.undo.code, one.cleanup]).toEqual([what, "failed", code, "failed"]);
      expect(one.sent).toEqual([["build", SECOND]]);
    }
    // Without a scope only the organization counts.
    expect((await cleaned(work(), ({ hosts }) => { hosts.get(SECOND)!.tags = []; })).undo.status).toBe("succeeded");
    expect((await cleaned(work(), ({ hosts }) => { hosts.get(SECOND)!.organizationId = "personal:other"; })).undo).toMatchObject({ status: "failed", code: "HOST_NOT_FOUND" });
  });

  it("[TC-PDAUTO-507] sends nothing once the workflow's owner has lost access", async () => {
    for (const tier of [null, "read"] as const) {
      const { f, owner } = await fleet();
      f.answers.set("build", { exitCode: 2 });
      // Lost while the build runs, so the clean-up's first command finds it so.
      Object.defineProperty(owner, "tier", { get: () => (commands(f).length > 0 ? tier : "admin") });
      const { id } = await f.start(flow([{ id: "pick", type: "session.pick", config: { want: "shell" } }, command("build", {}), { id: "clean", type: "cleanup.start" }, command("undo", { session: "pick" })], [["start", "pick"], ["pick", "build"], ["clean", "undo"]]));
      expect((await f.steps(id)).get("undo")).toMatchObject({ status: "failed", code: "OWNER_AUTHORITY_REDUCED" });
      expect((await f.run(id)).cleanupStatus).toBe("failed");
      expect(commands(f)).toEqual([["build", SECOND]]);
    }
  });
});
