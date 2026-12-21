import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { hostAiFacts } from "../hosts/host-ai-facts";
import { FakeHost, RUN_CONVERSATION } from "./agent-run.fixture";
import { cleanEngineRuns, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, type HeldSession } from "./held-session.fixture";

/**
 * Work that runs apart from its host's agent, in a run that holds a session: a detached command, and a Claude that goes on in
 * an earlier step's conversation. It types into no session, and the run has its session and its account for as long as it runs.
 */

setDefaultTimeout(20_000);
const T1 = 1_797_000_000;

afterEach(async () => {
  hostAiFacts.forget(HOST);
  stopHeldSessions();
  await cleanEngineRuns();
});

const PICK: Json = { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } };
const suite: Json = { id: "suite", type: "host.exec", config: { session: "pick", command: "suite", detached: true, timeLimitMinutes: 60 } };
const plan: Json = { id: "plan", type: "agent.run", config: { session: "pick", prompt: "Plan it", timeLimitMinutes: 60 } };
const work: Json = { id: "work", type: "agent.run", config: { resume: "plan", prompt: "Do it", timeLimitMinutes: 60 } };

interface Case {
  nodes: Json[];
  edges: [string, string][];
  /** The step that fails, and from which the run is continued. */
  last: string;
}
const CASES: [string, Case][] = [
  ["a detached command", { nodes: [PICK, suite], edges: [["start", "pick"], ["pick", "suite"]], last: "suite" }],
  ["a resumed agent.run", { nodes: [PICK, plan, work], edges: [["start", "pick"], ["pick", "plan"], ["plan", "work"]], last: "work" }],
];

async function setUp(): Promise<{ h: HeldSession; host: FakeHost; hear: () => Promise<void> }> {
  const host = new FakeHost();
  const h = await heldSession({ jobs: host.port }, { tmux: { reported: T1, made: T1 } });
  host.now = () => h.clock.now;
  hostAiFacts.noteLabels(HOST, { claude: "Work" });
  const hear = async (): Promise<void> => {
    await h.settleAll();
    while (host.outbox.length > 0) {
      for (const state of host.outbox.splice(0)) await h.engine.agentRuns.take(HOST, state);
      await h.settleAll();
    }
  };
  return { h, host, hear };
}

/** What is held now, by the kind of thing: the lease of the session with when that was made, the account, the place on the host. */
async function held(h: HeldSession): Promise<unknown[]> {
  const slots = await h.db.getRepository(AutomationSlot).find();
  return slots
    .map(({ resource, sessionCreatedAt }) => (resource.startsWith("account:") ? resource : `${resource.split(":")[0]}${sessionCreatedAt === null ? "" : ` made at ${sessionCreatedAt}`}`))
    .sort();
}

/** The run up to its last step, which fails after the job ended with 1. */
async function failedAtLast({ nodes, edges, last }: Case) {
  const all = await setUp();
  const { h, host, hear } = all;
  const run = await h.start(flow(nodes, edges, { name: "Nightly" }));
  await hear();
  for (const node of nodes.slice(1)) {
    expect((await h.steps(run.id)).get(String(node.id))?.status).toBe("waiting");
    expect(await held(h)).toEqual(["account:claude/work", "host", `lease made at ${T1}`]);
    host.end(host.starts.at(-1)!.jobId, node.id === last ? { exitCode: 1 } : {});
    await hear();
  }
  expect([(await h.run(run.id)).status, await held(h), h.sent()]).toEqual(["failed", [], []]);
  return { ...all, run, started: host.starts.length };
}

describe("[TC-PDAUTO-592] work apart from the agent, in a run that holds a session", () => {
  it.each(CASES)("[TC-PDAUTO-592] %s: a continued run takes the same session and account again, and starts it once", async (_name, at) => {
    const { h, host, hear, run, started } = await failedAtLast(at);
    const next = await h.service.continueRun(ORG, run.id, OWNER, { nodeId: at.last, confirm: true });
    await hear();
    expect(await held(h)).toEqual(["account:claude/work", "host", `lease made at ${T1}`]);
    expect(host.starts).toHaveLength(started + 1);
    const args = host.starts.at(-1)!.args ?? [];
    if (at.last === "work") expect(args[args.indexOf("--resume") + 1]).toBe(RUN_CONVERSATION);
    host.end(host.starts.at(-1)!.jobId);
    await hear();
    expect([(await h.run(next.id)).status, await held(h), h.sent()]).toEqual(["succeeded", [], []]);
  });

  it.each(CASES)("[TC-PDAUTO-592] %s: nothing starts once another session has that number, and nothing stays held", async (_name, at) => {
    const { h, host, hear, run, started } = await failedAtLast(at);
    h.tmux.reported = h.tmux.made = T1 + 500;
    // A person switched the new one on, so nothing but the time it was made tells the two apart.
    await h.dispatches.setEnabled(ORG, HOST, SESSION, true, { id: "owner", name: "Owner", by: "person" });
    const refused = await h.service.continueRun(ORG, run.id, OWNER, { nodeId: at.last, confirm: true }).then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ code: "SESSION_MAY_BE_ANOTHER", details: { nodeId: "pick" } });
    await hear();
    expect([host.starts.length, await held(h)]).toEqual([started, []]);
  });
});
