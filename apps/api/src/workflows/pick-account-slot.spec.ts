import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { DataSource } from "typeorm";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { hostAiFacts } from "../hosts/host-ai-facts";
import { cleanEngineRuns, flow, HOST, ORG, OWNER } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import { fleet, MINUTE, reported, type Fleet } from "./pick-fleet.fixture";
import { FLOW_START_JOB } from "./workflow-engine";
import { WorkflowRun } from "./workflow.entity";

/**
 * The slot a pick holds for the account its AI CLI uses. ⚠ NOTHING SAYS HERE WHAT AN ACCOUNT IS CALLED: the hosts' facts do, as
 * in the running server. A stand-in that answered `claude/work` once hid that the real answer has no provider.
 */

setDefaultTimeout(20_000);
const told: string[] = [];
afterEach(async () => {
  for (const id of told.splice(0)) hostAiFacts.forget(id);
  stopHeldSessions();
  await cleanEngineRuns();
});

/** A person names the accounts of a host, by AI CLI. */
function named(hostId: string, labels: Record<string, string>): void {
  told.push(hostId);
  hostAiFacts.noteLabels(hostId, labels);
}

async function accounts(db: DataSource): Promise<string[]> {
  const slots = await db.getRepository(AutomationSlot).find();
  return slots.map(({ resource }) => resource).filter((resource) => resource.startsWith("account:")).sort();
}

/** A run that took a session for `program` and holds it: its pick as it is then. */
async function holding(at: Fleet, program: string, holdAccount?: boolean) {
  const node = { id: "pick", type: "session.pick", config: { want: "shell", program, ...(holdAccount === undefined ? {} : { holdAccount }) } };
  const ask = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } };
  const { id } = await at.f.service.create(ORG, OWNER, flow([node, ask], [["start", "pick"], ["pick", "ask"]], { name: program }));
  return at.pick(await at.start(id));
}

it("[TC-PDAUTO-714] ranks the remaining sessions on a shared account even when the first choice is taken", async () => {
  const at = await fleet({ low: ["w1"], missing: ["w1"], gone: ["w1"], first: ["w1"], second: ["w1"] });
  const next = at.f.clock.now + MINUTE;
  for (const [host, left] of Object.entries({ low: 10, missing: 100, gone: 99, first: 80, second: 70 })) {
    const account = host === "first" || host === "second" ? "work" : host;
    named(host, { claude: account });
    at.views[host] = { usage: [reported(next, { weekly: left }, { account })] };
  }
  at.f.engine.setPorts({ programsOf: (id) => id === "missing" ? ["codex"] : ["claude"] });
  at.refused.add("gone/w1");
  const pick = { id: "pick", type: "session.pick", config: { want: "shell", program: "claude", order: "mostRemaining", holdAccount: false } };
  const ask = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } };
  const { id } = await at.f.service.create(ORG, OWNER, flow([pick, ask], [["start", "pick"], ["pick", "ask"]]));
  for (const hostId of ["first", "second"]) {
    const step = await at.pick(await at.start(id));
    expect(step).toMatchObject({ status: "succeeded", output: { hostId, account: "work", usage: { remainingPct: 70 } } });
    expect(await accounts(at.f.db)).toEqual([]);
  }
  expect(await at.go(id)).toBe("low/w1");
});

it("[TC-PDAUTO-715] a pick that shares an account leaves another run's hold alone", async () => {
  const at = await fleet({ h1: ["w1"], h2: ["w1"], h3: ["w1"] });
  for (const host of ["h1", "h2", "h3"]) named(host, { claude: "work" });
  expect((await holding(at, "claude")).output?.hostId).toBe("h1");
  expect((await holding(at, "claude", true)).status).toBe("waiting");
  expect((await holding(at, "claude", false)).output?.hostId).toBe("h2");
  expect(await accounts(at.f.db)).toEqual(["account:claude/work"]);
});

describe("[TC-PDAUTO-616] the slot of an account names its AI CLI too", () => {
  it("[TC-PDAUTO-616] a Claude and a Codex account of one name do not block each other", async () => {
    const at = await fleet({ h1: ["w1", "w2"] });
    named("h1", { claude: "work", codex: "work" });
    for (const program of ["claude", "codex"]) expect(await holding(at, program)).toMatchObject({ status: "succeeded", output: { hostId: "h1", account: "work" } });
    expect(await accounts(at.f.db)).toEqual(["account:claude/work", "account:codex/work"]);
  });

  it("[TC-PDAUTO-616] one account is one slot however its name is written, and the output keeps what the host said", async () => {
    const at = await fleet({ h1: ["w1"], h2: ["w1"] });
    named("h1", { claude: "Work" });
    named("h2", { claude: "work" });
    expect((await holding(at, "claude")).output).toMatchObject({ hostId: "h1", account: "Work" });
    const second = await holding(at, "claude");
    expect([second.status, second.output?.skipped]).toEqual(["waiting", [
      { hostId: "h1", hostLabel: "h1", reason: "no-session", sessions: [{ name: "w1", reason: "held", state: "shell" }] },
      { hostId: "h2", hostLabel: "h2", reason: "account-busy", sessions: [] },
    ]]);
    expect(await accounts(at.f.db)).toEqual(["account:claude/work"]);
  });
});

describe("[TC-PDAUTO-616] a run continued from a step holds the same slot again", () => {
  const SECOND = "Now commit it";

  /** A run that drove the account `Work` and whose second prompt failed, and what is known of the host since: nothing. */
  async function ended(holdAccount?: boolean): Promise<{ h: HeldSession; run: WorkflowRun }> {
    const h = await heldSession();
    named(HOST, { claude: "Work" });
    h.refuses.push(SECOND);
    const run = await h.start(flow(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude", ...(holdAccount === undefined ? {} : { holdAccount }) } },
        { id: "second", type: "agent.prompt", config: { text: SECOND } },
      ],
      [["start", "pick"], ["pick", "second"]], { name: "Fix" },
    ));
    h.refuses.length = 0;
    expect([run.status, (await h.steps(run.id)).get("pick")?.output?.account, await accounts(h.db)]).toEqual(["failed", "Work", []]);
    hostAiFacts.forget(HOST);
    return { h, run };
  }

  const taken = (h: HeldSession, resource: string): Promise<boolean> =>
    h.slots.claim([{ resource, organizationId: ORG, hostId: HOST, kind: "flow", holderId: randomUUID(), expiresAt: new Date(h.clock.now + 60 * MINUTE) }]);
  const goOn = (h: HeldSession, run: WorkflowRun) => h.service.continueRun(ORG, run.id, OWNER, { nodeId: "second", confirm: true });

  it("[TC-PDAUTO-616] so it is refused while another run drives that account", async () => {
    const { h, run } = await ended();
    await taken(h, "account:claude/work");
    const refused = await goOn(h, run).then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ code: "SESSION_TAKEN", details: { nodeId: "pick", reason: "ACCOUNT_BUSY" } });
  });

  it("[TC-PDAUTO-616] and not for the Codex account of that name, nor for a slot the version before named by the label alone", async () => {
    const { h, run } = await ended();
    for (const other of ["account:codex/work", "account:Work"]) expect(await taken(h, other)).toBe(true);
    // Made and not started, so it has what it took.
    h.lost.job = FLOW_START_JOB;
    await goOn(h, run);
    expect(await accounts(h.db)).toEqual(["account:Work", "account:claude/work", "account:codex/work"]);
  });

  describe("[TC-PDAUTO-624] and so does a failed run that a person tries again", () => {
    const retry = async (h: HeldSession, run: WorkflowRun) => h.service.retryStep(ORG, run.id, (await h.steps(run.id)).get("second")!.id, OWNER, run.revision);
    const ways: [string, (h: HeldSession, run: WorkflowRun) => Promise<unknown>][] = [
      ["a retry", retry],
      ["a skip", async (h, run) => h.service.skipStep(ORG, run.id, (await h.steps(run.id)).get("second")!.id, OWNER, run.revision)],
    ];
    const held = async (h: HeldSession): Promise<string[]> => (await h.db.getRepository(AutomationSlot).find()).map(({ resource }) => resource).filter((resource) => !resource.startsWith("dispatch:") && !resource.startsWith("session:")).sort();

    it.each([...ways, ["a continuation", goOn] as const])("[TC-PDAUTO-715] %s keeps the account label without taking its slot", async (_name, again) => {
      const { h, run } = await ended(false);
      expect(await taken(h, "account:claude/work")).toBe(true);
      await again(h, run);
      expect(await accounts(h.db)).toEqual(["account:claude/work"]);
    });

    it.each(ways)("[TC-PDAUTO-624] %s is refused while another run drives that account, and nothing is left half taken", async (_name, again) => {
      const { h, run } = await ended();
      await taken(h, "account:claude/work");
      const refused = await again(h, run).then(() => null, (error: unknown) => error);
      expect(refused).toMatchObject({ code: "SESSION_TAKEN", details: { nodeId: "pick", revision: run.revision, reason: "ACCOUNT_BUSY" } });
      expect([await held(h), await h.dispatches.leasesOfRun(ORG, run.id)]).toEqual([["account:claude/work"], []]);
      expect(await h.run(run.id)).toMatchObject({ status: "failed", revision: run.revision });
    });

    it("[TC-PDAUTO-624] nor when the run moved on as it was asked", async () => {
      const { h, run } = await ended();
      const steps = (await h.steps(run.id)).get("second")!;
      const lease = h.dispatches.lease.bind(h.dispatches);
      h.dispatches.lease = async (...args) => {
        const made = await lease(...args);
        await h.db.getRepository(WorkflowRun).update({ id: run.id }, { revision: run.revision + 1 });
        return made;
      };
      const refused = await h.service.retryStep(ORG, run.id, steps.id, OWNER, run.revision).then(() => null, (error: unknown) => error);
      expect(refused).toMatchObject({ code: "RUN_REVISION_CHANGED" });
      expect(await held(h)).toEqual([]);
    });

    /** How the run ends, or its hold on the session, and with it the account. */
    const ends: [string, (h: HeldSession, run: WorkflowRun) => Promise<unknown>][] = [
      ["succeeds", (h) => h.answer()],
      ["fails again", (h) => h.answer("SEND_INPUT_CHANGED")],
      ["is cancelled", async (h, run) => { await h.service.cancelRun(ORG, run.id, OWNER); await h.settleAll(); }],
      ["loses its session", (h) => h.dispatches.noteHeartbeat(HOST, [])],
    ];
    it.each(ends)("[TC-PDAUTO-624] a retry holds it from then on, and gives it back when it %s", async (_name, end) => {
      const { h, run } = await ended();
      h.host.silent = true;
      await retry(h, run);
      await h.settleAll();
      expect((await h.run(run.id)).status).toBe("running");
      expect(await accounts(h.db)).toEqual(["account:claude/work"]);
      // It is renewed with its session, not left to run out under the run.
      h.clock.now += 10 * MINUTE;
      await h.sweep();
      const until = async (kind: string) => (await h.db.getRepository(AutomationSlot).find()).find(({ resource }) => resource.startsWith(kind))?.expiresAt.getTime();
      expect(await until("account:")).toBe((await until("lease:"))!);
      expect(await taken(h, "account:claude/work")).toBe(false);
      await end(h, run);
      expect(await accounts(h.db)).toEqual([]);
    });
  });
});
