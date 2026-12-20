import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "bun:test";

import { AppException } from "../common/app-exception";
import type { HostView } from "../hosts/host-view";
import type { HostSession } from "../terminal/session-renames";
import { cleanEngineRuns, engineRun, flow, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { hostLast, HostTurns, PICKS_READ } from "./host-turns";
import type { EngineDependencies } from "./workflow-engine";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** Which host a `session.pick` takes a session on when more than one has one. */

afterEach(cleanEngineRuns);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Fleet {
  f: EngineRun;
  /** Saves a workflow that picks one session and ends, which gives the session back. */
  workflow(config?: Json): Promise<string>;
  /** Starts it, runs it to its end a minute later than the last, and says what it took: `h1/w1`. */
  go(workflowId: string, options?: { dryRun?: boolean }): Promise<string>;
  /** Writes down an ended run whose pick took `hostId` at `at`. */
  took(workflowId: string, hostId: string, at: number, step?: Partial<WorkflowStep>): Promise<void>;
  /** Sessions somebody else holds, as `h1/w1`: a lease on one is refused, and no view says so yet. */
  refused: Set<string>;
  /** Sessions that are no longer free by the time the step holds them. */
  busy: Set<string>;
  /** Called while a step looks again at the session it holds, once. */
  during: { look: (() => Promise<void>) | null };
  views: Record<string, Partial<HostView>>;
}

/** Hosts in the order of the host list, each with empty shells somebody switched automated input on for. */
async function fleet(hosts: Record<string, string[]>): Promise<Fleet> {
  const held = new Map<string, string>();
  const refused = new Set<string>();
  const busy = new Set<string>();
  const during: Fleet["during"] = { look: null };
  const views: Fleet["views"] = {};
  const view = (id: string, looking = false): HostView => ({
    id, label: id, online: true, enabled: true, tags: [], ...views[id],
    sessions: hosts[id]!.map((name): HostSession => ({
      name, backend: "tmux", tmuxId: `$${name.slice(1)}`, attached: 0, windows: 1,
      activity: { state: looking && busy.has(`${id}/${name}`) ? "busy" : "shell", source: "process" },
      automation: {
        enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "organization", pending: null,
        lease: [...held.values()].includes(`${id}/${name}`) ? { leaseId: "x", expiresAt: "", intervenedAt: null, intervenedBy: null } : null,
      },
    })),
  }) as unknown as HostView;
  const f = await engineRun({
    hosts: {
      list: async () => Object.keys(hosts).map((id) => view(id)),
      getView: async (_organizationId: string, id: string) => {
        const look = during.look;
        during.look = null;
        await look?.();
        return view(id, true);
      },
      getById: async () => ({ organizationId: ORG }),
      heartbeatReceivedAt: () => null,
    } as unknown as EngineDependencies["hosts"],
    dispatch: {
      lease: async (_organizationId: string, hostId: string, target: { sessionKey: string }) => {
        const name = `${hostId}/w${target.sessionKey.slice(1)}`;
        if (refused.has(name) || [...held.values()].includes(name)) throw new AppException("SESSION_LEASED", "Another workflow or tool holds this session", 409);
        const leaseId = randomUUID();
        held.set(leaseId, name);
        return { leaseId, expiresAt: new Date(Date.now() + MINUTE).toISOString() };
      },
      releaseLease: async (_organizationId: string, leaseId: string) => ({ released: held.delete(leaseId) }),
      leasesOfRun: async () => [],
      renewLease: async () => undefined,
      setRunTags: async () => false,
    } as unknown as EngineDependencies["dispatch"],
  });
  const go: Fleet["go"] = async (workflowId, options = {}) => {
    f.clock.now += MINUTE;
    const { id } = await f.service.runManual(ORG, workflowId, OWNER, {}, options);
    await f.settle();
    const pick = (await f.steps(id)).get("pick");
    return pick?.status === "succeeded" ? `${String(pick.output?.hostId)}/${String(pick.output?.sessionName)}` : String(pick?.status);
  };
  return {
    f, refused, busy, during, views, go,
    async workflow(config = { order: "leastRecent" }) {
      return (await f.service.create(ORG, OWNER, flow([{ id: "pick", type: "session.pick", config: { want: "shell", ...config } }], [["start", "pick"]]))).id;
    },
    async took(workflowId, hostId, at, step = {}) {
      const [runs, steps] = [f.db.getRepository(WorkflowRun), f.db.getRepository(WorkflowStep)];
      // Copied from a dry run, whose own pick counts for nothing.
      const dry = { workflowId, dryRun: true };
      if (!(await runs.existsBy(dry))) await go(workflowId, { dryRun: true });
      const ended = await runs.findOneByOrFail(dry);
      const pick = await steps.findOneByOrFail({ runId: ended.id, nodeId: "pick" });
      const runId = randomUUID();
      await runs.insert({ ...ended, id: runId, dryRun: false } as never);
      await steps.insert({ ...pick, id: randomUUID(), runId, output: { hostId }, finishedAt: new Date(at), ...step } as never);
    },
  };
}

const ONE_EACH = { h1: ["w1"], h2: ["w1"], h3: ["w1"] };

/** The hosts of `line` in the order the workflow's next pick tries them, with the number each stood at. */
async function sorted(turns: HostTurns, workflowId: string, line: string[]): Promise<string[]> {
  const candidates = line.map((hostId, index) => ({ hostId, index }));
  await turns.sort(workflowId, candidates);
  return candidates.map(({ hostId, index }) => `${hostId}:${index}`);
}

describe("[TC-PDAUTO-504] leastRecent takes the host the workflow took longest ago", () => {
  it("[TC-PDAUTO-504] goes round the hosts, never the one just taken while another has a session", async () => {
    const at = await fleet({ h1: ["w1", "w2"], h2: ["w1"], h3: ["w1"] });
    const workflow = await at.workflow();
    const took: string[] = [];
    for (let run = 0; run < 7; run += 1) took.push(await at.go(workflow));
    expect(took).toEqual(["h1/w1", "h2/w1", "h3/w1", "h1/w1", "h2/w1", "h3/w1", "h1/w1"]);
  });

  it("[TC-PDAUTO-504] takes the just taken host again when no other has a session", async () => {
    const at = await fleet({ h1: ["w1"], h2: [] });
    const workflow = await at.workflow();
    expect([await at.go(workflow), await at.go(workflow)]).toEqual(["h1/w1", "h1/w1"]);
  });

  it("[TC-PDAUTO-504] a host never taken comes first; within a host, and between hosts with the same turn, the order given stays", async () => {
    const at = await fleet(ONE_EACH);
    const workflow = await at.workflow();
    const turns = new HostTurns(at.f.db.getRepository(WorkflowStep), () => at.f.clock.now);
    // As `listed` gives them: h3's first session is one that comes before every other host's.
    const line = ["h3", "h1", "h2", "h3", "h1", "h2"];
    expect(await sorted(turns, workflow, line)).toEqual(["h3:0", "h1:1", "h2:2", "h3:3", "h1:4", "h2:5"]);
    await at.took(workflow, "h3", at.f.clock.now);
    expect(await sorted(turns, workflow, line)).toEqual(["h1:1", "h2:2", "h1:4", "h2:5", "h3:0", "h3:3"]);
    await at.took(workflow, "h1", at.f.clock.now - DAY);
    expect(await sorted(turns, workflow, line)).toEqual(["h2:2", "h2:5", "h1:1", "h1:4", "h3:0", "h3:3"]);
  });

  it("[TC-PDAUTO-504] counts this workflow's own picks of the last 30 days", async () => {
    const at = await fleet(ONE_EACH);
    const [workflow, other] = [await at.workflow(), await at.workflow()];
    const turns = new HostTurns(at.f.db.getRepository(WorkflowStep), () => at.f.clock.now);
    await at.took(workflow, "h1", at.f.clock.now - 29 * DAY);
    const now = at.f.clock.now;
    expect(await sorted(turns, workflow, ["h1", "h2", "h3"])).toEqual(["h2:1", "h3:2", "h1:0"]);
    // Each of these would put h2 behind h3.
    await at.took(workflow, "h2", now - 31 * DAY);
    await at.took(workflow, "h2", now, { carriedFromRunId: randomUUID() });
    await at.took(workflow, "h2", now, { status: "failed" });
    await at.took(workflow, "h2", now, { nodeType: "host.exec" });
    await at.took(other, "h2", now);
    expect(await sorted(turns, workflow, ["h1", "h2", "h3"])).toEqual(["h2:1", "h3:2", "h1:0"]);
  });

  it("[TC-PDAUTO-504] a dry run goes where the run goes, and counts for nothing", async () => {
    const at = await fleet({ h1: ["w1"], h2: ["w1", "w2"] });
    const workflow = await at.workflow();
    expect([await at.go(workflow, { dryRun: true }), await at.go(workflow)]).toEqual(["h1/w1", "h1/w1"]);
    // Nor while it still holds its session.
    let real = "";
    at.during.look = async () => { real = await at.go(workflow); };
    expect([await at.go(workflow, { dryRun: true }), real]).toEqual(["h2/w1", "h2/w2"]);
  });

  it("[TC-PDAUTO-504] a host counts by its latest pick, in whatever order the picks are written", async () => {
    const at = await fleet(ONE_EACH);
    const workflow = await at.workflow();
    const now = at.f.clock.now;
    await at.took(workflow, "h2", now - 1 * DAY);
    await at.took(workflow, "h2", now - 9 * DAY);
    await at.took(workflow, "h3", now - 5 * DAY);
    await at.took(workflow, "h1", now - 2 * DAY);
    expect(await at.go(workflow)).toBe("h3/w1");
  });

  it("[TC-PDAUTO-504] never adds a host: one out of reach stays so, though its turn has come", async () => {
    const at = await fleet(ONE_EACH);
    const workflow = await at.workflow({ order: "leastRecent", tags: ["build"] });
    Object.assign(at.views, { h1: { enabled: false, tags: ["build"] }, h2: { online: false, tags: ["build"] }, h3: { tags: ["build"] } });
    expect([await at.go(workflow), await at.go(workflow)]).toEqual(["h3/w1", "h3/w1"]);
    Object.assign(at.views, { h1: {}, h2: { tags: ["build"] } });
    expect([await at.go(workflow), await at.go(workflow), await at.go(workflow)]).toEqual(["h2/w1", "h3/w1", "h2/w1"]);
  });

  it("[TC-PDAUTO-504] refused a session at the same moment, goes on with the next host and not the same one", async () => {
    const at = await fleet({ h1: ["w1", "w2"], h2: ["w1"] });
    at.refused.add("h1/w1");
    const workflow = await at.workflow();
    expect(await at.go(workflow)).toBe("h2/w1");
    // With no other host left, the other session of the one that refused does.
    at.refused.add("h2/w1");
    expect(await at.go(workflow)).toBe("h1/w2");
  });

  it("[TC-PDAUTO-504] a run that looks while another has just taken a host takes the next", async () => {
    const at = await fleet({ h1: ["w1", "w2"], h2: ["w1", "w2"] });
    const workflow = await at.workflow();
    let second = "";
    // The first holds h1/w1 and has written nothing yet.
    at.during.look = async () => { second = await at.go(workflow); };
    expect([await at.go(workflow), second]).toEqual(["h1/w1", "h2/w1"]);
  });

  it("[TC-PDAUTO-504] a hold given back at once does not count, nor one whose step was never written down", async () => {
    const at = await fleet(ONE_EACH);
    const workflow = await at.workflow();
    at.busy.add("h1/w1");
    expect(await at.go(workflow)).toBe("h2/w1");
    at.busy.clear();
    at.f.clock.now -= MINUTE;
    expect(await at.go(workflow)).toBe("h1/w1");

    // The same where another run drives the account its CLI would use there.
    at.f.engine.setPorts({ accountOf: (hostId) => (hostId === "h1" ? "claude/work" : null) });
    const account = { resource: "account:claude/work", organizationId: ORG, hostId: "h1", kind: "flow" as const, holderId: randomUUID(), expiresAt: new Date(at.f.clock.now + DAY) };
    expect(await at.f.slots.claim([account])).toBe(true);
    const withProgram = await at.workflow({ order: "leastRecent", program: "claude" });
    expect(await at.go(withProgram)).toBe("h2/w1");
    await at.f.slots.release(account.holderId);
    at.f.clock.now -= MINUTE;
    expect(await at.go(withProgram)).toBe("h1/w1");

    const turns = new HostTurns(at.f.db.getRepository(WorkflowStep), () => at.f.clock.now);
    const unseen = randomUUID();
    turns.took(randomUUID(), unseen, "h1");
    expect(await sorted(turns, unseen, ["h1", "h2"])).toEqual(["h2:1", "h1:0"]);
    at.f.clock.now += 2 * MINUTE;
    expect(await sorted(turns, unseen, ["h1", "h2"])).toEqual(["h1:0", "h2:1"]);
  });

  it("[TC-PDAUTO-504] asks nothing of the database with one host to choose from, and once, for so many picks, with more", async () => {
    const at = await fleet(ONE_EACH);
    const steps = at.f.db.getRepository(WorkflowStep);
    const asked: string[] = [];
    const turns = new HostTurns(new Proxy(steps, {
      get: (target, name) => { if (name === "createQueryBuilder") asked.push(name); return Reflect.get(target, name, target) as unknown; },
    }), () => at.f.clock.now);
    await turns.sort(randomUUID(), [{ hostId: "h1" }, { hostId: "h1" }]);
    expect(asked).toEqual([]);
    const workflow = await at.workflow();
    const now = at.f.clock.now;
    for (let pick = 0; pick < PICKS_READ; pick += 1) await at.took(workflow, "h2", now - pick);
    await at.took(workflow, "h3", now - DAY);
    await at.took(workflow, "h1", now - 2 * DAY);
    // Past what is read, h3 and h1 both count as never taken: before h2, in the order given.
    expect(await sorted(turns, workflow, ["h2", "h3", "h1"])).toEqual(["h3:1", "h1:2", "h2:0"]);
    expect(asked).toHaveLength(1);
  });

  it("[TC-PDAUTO-504] puts a refused host's other sessions last and leaves what was tried alone", () => {
    const line = ["a", "b", "a", "c", "a", "b"].map((hostId, index) => ({ hostId, index }));
    hostLast(line, line[2]!);
    expect(line.map(({ hostId, index }) => `${hostId}${index}`)).toEqual(["a0", "b1", "a2", "c3", "b5", "a4"]);
  });
});

describe.each<[string, Json]>([["left out", {}], ["listed", { order: "listed" }]])("[TC-PDAUTO-505] the order %s goes by the host list", (_name, config) => {
  it("[TC-PDAUTO-505] the first host with a session, every time", async () => {
    const at = await fleet(ONE_EACH);
    const workflow = await at.workflow(config);
    expect([await at.go(workflow), await at.go(workflow), await at.go(workflow)]).toEqual(["h1/w1", "h1/w1", "h1/w1"]);
  });

  it("[TC-PDAUTO-505] refused a session, the next one in the list, on the same host first", async () => {
    const at = await fleet({ h1: ["w1", "w2"], h2: ["w1", "w2"] });
    const workflow = await at.workflow(config);
    const took = [await at.go(workflow)];
    for (const name of ["h1/w1", "h1/w2", "h2/w1"]) {
      at.refused.add(name);
      took.push(await at.go(workflow));
    }
    expect(took).toEqual(["h1/w1", "h1/w2", "h2/w1", "h2/w2"]);
  });
});
