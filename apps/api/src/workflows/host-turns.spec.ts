import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "bun:test";

import { cleanEngineRuns, ORG, type Json } from "./engine-run.fixture";
import { hostLast, HostTurns, PICKS_READ } from "./host-turns";
import { fleet, MINUTE } from "./pick-fleet.fixture";
import { WorkflowStep } from "./workflow.entity";

/** Which host a `session.pick` takes a session on when more than one has one. */

afterEach(cleanEngineRuns);

const DAY = 24 * 60 * MINUTE;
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
    at.f.engine.setPorts({ accountOf: (hostId) => (hostId === "h1" ? "work" : null) });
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
