import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AgentJobsService } from "../agents/agent-jobs.service";
import { ReconnectingAgent, TAKES_INPUT, type Says } from "../agents/reconnecting-agent.fixture";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import type { AppException } from "../common/app-exception";
import { cleanEngineRuns, flow, HOST, ORG, type Json } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, type HeldSession } from "./held-session.fixture";

/**
 * Automated input in the moment after an agent connects again, through the real gateway, the real dispatch service and the
 * real engine: the server has the connection and not yet what the agent can do (`AgentRegistryService.isReady`).
 */

setDefaultTimeout(20_000);
const agents: ReconnectingAgent[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) agent.close();
  stopHeldSessions();
  await cleanEngineRuns();
});

const CALLER = { id: "owner", name: "Owner", via: "web" as const };

/** The held session of an agent that is connected and ready, and that agent. */
async function connected(says?: Says): Promise<{ h: HeldSession; agent: ReconnectingAgent }> {
  let h: HeldSession | null = null;
  const agent = new ReconnectingAgent(HOST, (version) => { if (h) h.agent.version = version; });
  agents.push(agent);
  h = await heldSession({ jobs: new AgentJobsService(agent.registry) }, { transport: agent.registry });
  await agent.back(says);
  return { h, agent };
}

/** What becomes of a request a person makes now: the code it is refused with, or "taken". */
async function asked(h: HeldSession): Promise<{ code: string; details?: unknown }> {
  try {
    await h.dispatches.submit({ organizationId: ORG, hostId: HOST, target: SESSION, action: "send", request: { text: "hello", submit: true }, caller: CALLER });
    return { code: "taken" };
  } catch (error: unknown) {
    const { code, details } = error as AppException;
    return { code, ...(details === undefined ? {} : { details }) };
  }
}

const CONNECTING = { code: "HOST_OFFLINE", details: { connecting: true } };

/** Picks the CLI, then does `node` in it. */
const then = (node: Json, between: Json[] = []): Json => {
  const ids = ["start", "pick", ...between.map((one) => String(one.id)), String(node.id)];
  return flow([{ id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, ...between, node], ids.slice(1).map((id, index) => [ids[index]!, id] as [string, string]), { name: "Reconnect" });
};

const codes = async (h: HeldSession): Promise<Array<[string, string | null]>> => (await h.db.getRepository(SessionDispatch).find({ order: { createdAt: "ASC" } })).map((row) => [row.status, row.code]);

describe("[TC-PDAUTO-621] a request while the agent reconnects", () => {
  it("[TC-PDAUTO-621] is refused as for a host that is away until the hello is handled and the welcome is out", async () => {
    const { h, agent } = await connected();
    agent.connect();
    // The connection is there, and a changed configuration still goes to it.
    expect(agent.registry.isConnected(HOST)).toBe(true);
    expect(await asked(h)).toEqual(CONNECTING);
    await agent.hello();
    expect(await asked(h)).toEqual(CONNECTING);
    await agent.row();
    // The agent has its programs and its native sessions from the welcome.
    expect(await asked(h)).toEqual(CONNECTING);
    await agent.welcome();
    expect(await asked(h)).toEqual({ code: "taken" });
  });

  it("[TC-PDAUTO-621] is the same when the welcome goes out before the hello arrives", async () => {
    const { h, agent } = await connected();
    agent.leave();
    expect(await asked(h)).toEqual({ code: "HOST_OFFLINE" });
    agent.connect();
    await agent.welcome();
    expect(await asked(h)).toEqual(CONNECTING);
    await agent.hello();
    expect(await asked(h)).toEqual(CONNECTING);
    await agent.row();
    expect(await asked(h)).toEqual({ code: "taken" });
  });

  it.each([
    ["says nothing of input", { version: "0.1.40", terminal: { nativeSessions: true, screenProtocol: 1 } }, "HOST_DISPATCH_UNSUPPORTED"],
    ["says nothing of terminals", { version: "0.1.10" }, "HOST_DISPATCH_UNSUPPORTED"],
    ["has input turned off", { terminal: { ...TAKES_INPUT, dispatch: false } }, "DISPATCH_DISABLED"],
  ] as Array<[string, Says, string]>)("[TC-PDAUTO-621] an agent that %s keeps its own answer once its hello is handled", async (_name, says, code) => {
    const { h } = await connected(says);
    expect(await asked(h)).toEqual({ code });
  });

  it("[TC-PDAUTO-621] a request taken before waits in the queue and goes out when the agent is ready", async () => {
    const { h, agent } = await connected();
    expect(await asked(h)).toEqual({ code: "taken" });
    agent.connect();
    await h.settleAll();
    expect(await codes(h)).toEqual([["queued", null]]);
    await agent.hello();
    await agent.welcome();
    await agent.row();
    h.clock.now += 5_000;
    await h.settleAll();
    expect(await codes(h)).toEqual([["done", "ok"]]);
  });
});

describe("[TC-PDAUTO-621] a workflow step while the agent reconnects", () => {
  it.each([{}, { retry: { attempts: 0, delayMs: 0 } }])("[TC-PDAUTO-621] waits and sends its prompt once the agent is ready, with no attempt used (%o)", async (retry) => {
    const { h, agent } = await connected();
    h.meanwhile.submit = async () => { agent.connect(); };
    const { id } = await h.start(then({ id: "ask", type: "agent.prompt", config: { text: "Fix the test" }, ...retry }));
    const before = (await h.steps(id)).get("ask")!;
    expect([before.status, before.code, before.dispatchId]).toEqual(["waiting", null, null]);
    // It looks again and again, and stands.
    for (let look = 0; look < 12; look++) {
      h.clock.now += 1_000;
      await h.settleAll();
    }
    expect([(await h.run(id)).status, h.prompts()]).toEqual(["running", []]);
    await agent.hello();
    await agent.welcome();
    await agent.row();
    h.clock.now += 1_000;
    await h.settleAll();
    const after = (await h.steps(id)).get("ask")!;
    expect([after.status, after.attempt, h.prompts()]).toEqual(["succeeded", before.attempt, ["Fix the test"]]);
  });

  it("[TC-PDAUTO-621] does not take an agent that comes back from its update for the one before it", async () => {
    const { h, agent } = await connected({ version: "0.1.46", terminal: TAKES_INPUT });
    h.meanwhile.told = async () => { agent.leave(); agent.connect(); };
    const { id } = await h.start(then({ id: "reply", type: "agent.answer", config: { session: "pick", choice: 1 } }, [{ id: "ask", type: "agent.prompt", config: { text: "Go" } }]));
    const before = (await h.steps(id)).get("reply")!;
    expect([before.status, before.code]).toEqual(["queued", "HOST_OFFLINE"]);
    await agent.hello({ version: "0.1.54", terminal: TAKES_INPUT });
    await agent.welcome();
    await agent.row();
    h.clock.now += 5_000;
    await h.settleAll();
    expect((await h.steps(id)).get("reply")!.status).toBe("succeeded");
    expect(h.sent().map((frame) => frame.action)).toEqual(["send", "keys"]);
  });

  it("[TC-PDAUTO-621] fails at once for an agent that is too old and has said so", async () => {
    const { h } = await connected({ version: "0.1.46", terminal: TAKES_INPUT });
    const { id } = await h.start(then({ id: "reply", type: "agent.answer", config: { session: "pick", choice: 1 } }));
    const step = (await h.steps(id)).get("reply")!;
    expect([step.status, step.code]).toEqual(["failed", "AGENT_TOO_OLD"]);
  });
});
