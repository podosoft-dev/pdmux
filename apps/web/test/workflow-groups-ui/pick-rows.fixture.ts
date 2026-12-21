import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { after, running, step } from "./run-rows.fixture";

/** Runs whose first step picks a session, as the engine writes its output: what it took, what it did not and why. */
type Raw = Record<string, unknown>;

/** As long as a name is kept, with no place to break; an emoji; and one that turns the rest of its line around where nothing holds it. */
export const LONG = `${"build-agent-of-the-customer-portal-in-the-second-data-centre-07".slice(0, 63)}…`;
const ODD = ["render 🚢 worker", "night\u202eshift", LONG];

export function definition(): WorkflowDefinition {
  const position = { x: 0, y: 0 };
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Fix at night", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position },
      { id: "pick", type: "session.pick", name: "Pick a session", config: { want: "shell", program: "claude", order: "mostRemaining", keepFree: 1 }, position: { x: 0, y: 110 } },
      { id: "begin", type: "agent.start", name: "Start Claude", config: { program: "claude", cwd: "~/app" }, position: { x: 0, y: 220 } },
    ],
    edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "begin", when: "success" }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

const usage = (remainingPct: number, over: Raw = {}): Raw => ({ remainingPct, window: "session", measuredAt: after(-40), stale: false, ...over });
/** Every limit has reset since it was measured, as the server writes that. */
export const RESET: Raw = { remainingPct: 100, window: null, measuredAt: after(-20 * 3600), stale: true };
const session = (name: string, reason: string, state: string | null = null): Raw => ({ name, reason, state });

/** Every reason a host and a session can have, one this page has no words for, and the states a session can be in. */
export const REASONS: Raw[] = [
  { hostId: "h1", hostLabel: "build-1", reason: "behind", usage: usage(30), sessions: [session("w2", "state", "busy"), session("review", "state", "waiting"), session("notes", "state", "idle")] },
  { hostId: "h3", hostLabel: "build-3", reason: "behind", usage: null, sessions: [] },
  { hostId: "h4", hostLabel: "build-4", reason: "behind", usage: usage(12, { window: "weekly", stale: true }), sessions: [] },
  { hostId: "h5", hostLabel: LONG, reason: "no-session", sessions: [session("main", "automation-off", "shell"), session(LONG, "held", "busy"), session(ODD[0]!, "taken", "shell"), session(ODD[1]!, "pending", "shell"), session("vim", "state", "program"), session("lost", "state"), session("later", "state", "compacting"), session("agents", "background", "idle"), session("codex", "other-program", "idle"), session("old", "not-offered", "shell")], sessionsMore: 4 },
  { hostId: "h6", hostLabel: "build-6", reason: "keep-free", sessions: [] },
  { hostId: "h7", hostLabel: "build-7", reason: "account-busy", sessions: [] },
  { hostId: "h8", hostLabel: "build-8", reason: "offline", sessions: [] },
  { hostId: "h9", hostLabel: "build-9", reason: "disabled", sessions: [] },
  { hostId: "h10", hostLabel: "build-10", reason: "program-missing", sessions: [] },
  { hostId: "h11", hostLabel: "build-11", reason: "asleep", sessions: [session("w9", "dreaming", "shell")] },
  { hostId: "h12", hostLabel: "build-12", reason: "behind", usage: usage(100, { window: undefined }), sessions: [] },
  { hostId: "h13", hostLabel: "build-13", reason: "behind", usage: RESET, sessions: [] },
];
/** As many hosts as the server lists, and the number of those it does not. */
export const MANY: Raw = { skipped: [...REASONS, ...Array.from({ length: 20 - REASONS.length }, (_, index) => ({ hostId: `more-${index}`, hostLabel: `farm-${index + 1}`, reason: "offline", sessions: [] }))], skippedMore: 6 };

export const TOOK: Raw = { hostId: "h2", hostLabel: "build-2", backend: "tmux", sessionKey: "$1", sessionName: "w1", sessionCreatedAt: 1, leaseId: "lease", account: "claude:ada@example.test" };
export const LEFT = usage(50);
/** Of a server that does not say which limit it is. */
export const NO_LIMIT = usage(100, { window: undefined });
export const LOW_AND_OLD = usage(9, { measuredAt: after(-20 * 3600), stale: true });

const steps = (pick: Raw, then: Raw[] = []): Raw[] => [step("s-start", "start", 0, 0, { nodeType: "trigger.manual", hostId: null, output: { type: "manual" } }), step("s-pick", "pick", 1, 2, { nodeType: "session.pick", hostId: null, ...pick }), ...then];

/** The run goes on in the session its pick took. */
export const took = (output: Raw): Raw => ({ ...running(), status: "running", judgeCostUsd: null, commandCostUsd: null, steps: steps({ output }, [step("s-begin", "begin", 3, null, { nodeType: "agent.start", status: "running", hostId: null, output: null })]) });
/** The pick waits: what its last look found, or no output before the first one. */
export const looking = (output: Raw | null): Raw => ({ ...took({}), steps: steps({ status: "waiting", waitingFor: "pick", finishedAt: null, output }) });
/** Its time ran out. */
export const foundNone = (output: Raw): Raw => ({ ...took({}), status: "failed", code: "STEP_FAILED", message: "A step failed", finishedAt: after(1802), steps: steps({ status: "failed", code: "NO_SESSION", message: "No session was free", finishedAt: after(1801), output }) });
