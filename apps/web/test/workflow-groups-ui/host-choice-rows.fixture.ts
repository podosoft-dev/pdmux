import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { LONG, TOOK } from "./pick-rows.fixture";
import { after, HOST, running, step } from "./run-rows.fixture";

/** Runs that choose their host: a look, a script or an AI that decides, and the pick that tries its host first, as the engine writes them. */
export type Raw = Record<string, unknown>;
export type Decider = "script" | "ai";

export const EMOJI = "render 🚢 worker";

export function definition(decides: Decider, over: { look?: Raw; pick?: Raw } = {}): WorkflowDefinition {
  const position = { x: 0, y: 0 };
  const ai = decides === "ai";
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Fix at night", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position },
      { id: "look", type: "session.look", name: "Look at the farm", config: { pick: "pick", ...over.look }, position },
      ai ? { id: "decide", type: "agent.judge", name: "Ask which", config: { hostId: HOST, prompt: "Which?", choicesFrom: "look" }, position }
        : { id: "decide", type: "host.exec", name: "Score them", config: { hostId: HOST, command: "sh", args: ["{{ nodes.look.output.hosts }}"], readOnly: true }, position },
      { id: "pick", type: "session.pick", name: "Pick a session", config: { want: "shell", program: "claude", prefer: ai ? "{{ nodes.decide.output.hostId }}" : "{{ nodes.decide.output.stdout }}", ...over.pick }, position },
      { id: "begin", type: "agent.start", name: "Start Claude", config: { program: "claude", cwd: "~/app" }, position },
    ],
    edges: [["start", "look", "success"], ["look", "decide", "unclear"], ["look", "pick", "clear"], ["look", "pick", "none"], ["decide", "pick", ai ? "decided" : "success"], ["decide", "pick", "failure"], ["pick", "begin", "success"]]
      .map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

export const usage = (remainingPct: number, over: Raw = {}): Raw => ({ remainingPct, window: "session", measuredAt: after(-40), stale: false, ...over });
/** A host that reports everything. */
export const seen = (hostLabel: string, over: Raw = {}): Raw => ({
  hostId: `id-${hostLabel}`, hostLabel, tags: ["gpu"], freeSessions: 2, account: "claude:ada@example.test", usage: usage(50), load1: 0.52, cores: 8, cpuPct: 12.4, memPct: 41.6, blocked: null, ...over,
});
/** One that reports nothing that may be missing. */
export const bare = (hostLabel: string, over: Raw = {}): Raw => seen(hostLabel, { tags: [], freeSessions: 1, account: null, usage: null, load1: null, cores: null, cpuPct: null, memPct: null, ...over });

/** The first hosts hold what is hard to draw: a name as long as they come, an emoji, every reason to be busy and one without words, and nulls. */
export const ODD: Raw[] = [
  seen(LONG, { tags: ["gpu", "a-tag-somebody-wrote-without-a-single-space-until-it-was-as-long-as-a-tag-can-be", "<b>bold</b>"], account: "claude:the-operations-team-of-the-customer-portal@mail.example.test" }),
  seen(EMOJI, { usage: usage(46, { stale: true, measuredAt: after(-20 * 3600) }), blocked: "load", load1: 31.07 }),
  bare("build-3"),
  seen("build-4", { blocked: "cpu", cpuPct: 99.6 }),
  seen("build-5", { blocked: "memory", memPct: 97 }),
  seen("build-6", { blocked: "asleep" }),
  seen("build-7", { usage: usage(100, { window: null, stale: true, measuredAt: after(-20 * 3600) }), cores: null }),
];
/** As many as a look lists, and some more. */
export const MANY: Raw[] = [...ODD, ...Array.from({ length: 50 - ODD.length }, (_, index) => seen(`farm-${index + 1}`))];

const ranLook = (branch: string, output: Raw): Raw => step("s-look", "look", 1, 1, { nodeType: "session.look", hostId: null, branch, output });
export const unclear = (hosts: Raw[], reasons: string[], over: Raw = {}): Raw => ranLook("unclear", { hosts, count: hosts.length, unclear: reasons, ...over });
export const clear = (hosts: Raw[]): Raw => ranLook("clear", { hosts, count: hosts.length, unclear: [] });

export const offer = (...labels: string[]): Raw[] => labels.map((hostLabel) => ({ hostId: `id-${hostLabel}`, hostLabel }));
export const REASON = `It has the most left.\n<img src=x onerror="document.title='ran'"> [a link](https://example.test/)\n${"a-reason-without-a-space-".repeat(16)}`;
export const chose = (hostLabel: string, over: Raw = {}): Raw => step("s-decide", "decide", 3, 9, {
  nodeType: "agent.judge", branch: "decided",
  output: { hostId: `id-${hostLabel}`, hostLabel, reason: REASON, asked: true, costUsd: 0.04, durationMs: 8_000, apiKeySource: "none", offered: offer(LONG, EMOJI, "build-3"), offeredMore: 4, ...over },
});
export const scored = (stdout: string, over: Raw = {}): Raw => step("s-decide", "decide", 3, 1, { output: { command: "sh", argCount: 1, exitCode: 0, stdout, stderr: "", truncated: false, timedOut: false }, ...over });

export const picked = (hostLabel: string, prefer?: Raw, over: Raw = {}): Raw => step("s-pick", "pick", 14, 1, {
  nodeType: "session.pick", hostId: null, output: { ...TOOK, hostId: `id-${hostLabel}`, hostLabel, usage: usage(46), skipped: [], ...(prefer ? { prefer } : {}) }, ...over,
});
export const wanted = (used: string[], ignored: Raw[] = [], over: Raw = {}): Raw => ({ used: offer(...used), ignored, ...over });
/** Every reason a name can be left out for, and one without words here. */
export const LEFT_OUT: Raw[] = [{ name: "biuld-2", reason: "unknown" }, { name: EMOJI, reason: "ambiguous" }, { name: LONG, reason: "not-candidate" }, { name: "build-9", reason: "asleep" }];

export function run(...steps: Raw[]): Raw {
  const begin = steps.some((one) => one.nodeId === "pick" && one.status === "succeeded");
  return {
    ...running(), judgeCostUsd: null, commandCostUsd: null,
    steps: [step("s-start", "start", 0, 0, { nodeType: "trigger.manual", hostId: null, output: { type: "manual" } }), ...steps, ...(begin ? [step("s-begin", "begin", 16, null, { nodeType: "agent.start", status: "running", hostId: null, output: null })] : [])],
  };
}
