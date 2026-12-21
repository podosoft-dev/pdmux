import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { DataSource } from "typeorm";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { hostAiFacts } from "../hosts/host-ai-facts";
import { cleanEngineRuns, flow, HOST, ORG, OWNER } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import { fleet, MINUTE, type Fleet } from "./pick-fleet.fixture";
import { FLOW_START_JOB } from "./workflow-engine";
import type { WorkflowRun } from "./workflow.entity";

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
async function holding(at: Fleet, program: string) {
  const node = { id: "pick", type: "session.pick", config: { want: "shell", program } };
  const ask = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } };
  const { id } = await at.f.service.create(ORG, OWNER, flow([node, ask], [["start", "pick"], ["pick", "ask"]], { name: program }));
  return at.pick(await at.start(id));
}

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
  async function ended(): Promise<{ h: HeldSession; run: WorkflowRun }> {
    const h = await heldSession();
    named(HOST, { claude: "Work" });
    h.refuses.push(SECOND);
    const run = await h.start(flow(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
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
});
