/**
 * What the AI behind a run is said to have cost, in words a person cannot read as a bill.
 *
 * ⚠ THREE FIGURES, NEVER ADDED UP: the estimate the CLI gives of its judges and answers at API prices, the same of the steps that
 * run Claude (`agent.run`), and what a command says of itself. ⚠ NOR IS "WITHOUT AN API KEY" A WORD ON BILLING: a subscription, a bearer token or a
 * cloud provider may stand behind it, so the words never say that nothing was charged.
 */
import type { Messages } from "#lib/i18n/messages.js";

type Output = Record<string, unknown>;
type Copy = Messages["workflows"]["runView"];

/** How the answers a cost is of were signed in: all without an API key, all with one, or some with one. */
export type SignIn = "none" | "key" | "mixed";

const isOutput = (value: unknown): value is Output => typeof value === "object" && value !== null && !Array.isArray(value);
const isCost = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** A sign-in the server worked out (`judgeApiKey`); null when it is not known, or the server is older. */
export function signInOf(value: unknown): SignIn | null {
  return value === "none" || value === "key" || value === "mixed" ? value : null;
}

/** What a judge step ended with was signed in with: each of its answers says so (`apiKeySource`), and one that does not makes it unknown. */
export function judgeSignIn(output: Output | null | undefined): SignIn | null {
  const votes = Array.isArray(output?.votes) ? output.votes : [];
  const said = [...votes, ...(votes.length === 0 || typeof output?.apiKeySource === "string" ? [output] : [])].map((answer) => {
    const source = isOutput(answer) ? answer.apiKeySource : null;
    return typeof source === "string" && source !== "" ? (source === "none" ? "none" : "key") : null;
  });
  if (said.includes("key")) return said.every((one) => one === "key") ? "key" : "mixed";
  return said.every((one) => one === "none") ? "none" : null;
}

export function signInText(signIn: SignIn | null, copy: Copy): string | null {
  if (signIn === null) return null;
  return { none: copy.cost.noKey, key: copy.cost.key, mixed: copy.cost.mixed }[signIn];
}

/** A sentence around its `{cost}`, so the amount can be drawn with its own weight. */
export function aroundCost(template: string): { before: string; after: string } {
  const [before = "", after = ""] = template.split("{cost}");
  return { before, after };
}

/** The steps whose `costUsd` is an AI's estimate: a judge, Claude run without a screen, and the steps that have an AI answer the CLI's questions. */
const ESTIMATED: ReadonlySet<string> = new Set(["agent.judge", "agent.run", "agent.task", "agent.wait"]);

/** What a step's AI answers are estimated to have cost, and how they were signed in. Null for a step that asked none. */
export function estimateOf(step: { nodeType: string; output: Output | null }): { usd: number; signIn: SignIn | null } | null {
  const usd = step.output?.costUsd;
  if (!ESTIMATED.has(step.nodeType) || !isCost(usd)) return null;
  if (step.nodeType === "agent.judge") return { usd, signIn: judgeSignIn(step.output) };
  if (step.nodeType === "agent.run") return usd > 0 ? { usd, signIn: judgeSignIn(step.output) } : null;
  // Beside rules that answer without an AI, 0 reports nothing.
  return usd > 0 ? { usd, signIn: signInOf(step.output?.judgeApiKey) } : null;
}

/** The steps that say what a conversation cost in all: Claude run without a screen, and a command that reports it. */
const CONVERSATIONS: ReadonlySet<string> = new Set(["agent.run", "host.exec"]);

/**
 * What the whole conversation is said to have cost, of a step that went on in one: more than the step itself did. ⚠ NOT A TOTAL BELOW
 * THE ONE BEFORE (`REPORT_TOTAL_BELOW`): the conversation had cost more than that already.
 */
export function conversationCostOf(step: { nodeType: string; output: Output | null }): number | null {
  const total = step.output?.totalCostUsd;
  return CONVERSATIONS.has(step.nodeType) && isCost(total) && total !== step.output?.costUsd && problemOf(step.output)?.code !== "REPORT_TOTAL_BELOW" ? total : null;
}

/** Why a value a step was told of its cost was not taken as it was; null when nothing was wrong. */
function problemOf(output: Output | null): { code: string; message: string } | null {
  const problem = output?.reportProblem;
  return isOutput(problem) && typeof problem.code === "string" ? { code: problem.code, message: typeof problem.message === "string" ? problem.message : "" } : null;
}

/** Why what an `agent.run` cost is not known, in a sentence: a Claude Code that counts from zero each time it goes on in a conversation. */
export function claudeCostProblem(step: { nodeType: string; output: Output | null }, copy: Copy): { code: string; text: string } | null {
  const problem = step.nodeType === "agent.run" ? problemOf(step.output) : null;
  if (!problem) return null;
  return { code: problem.code, text: problem.code === "REPORT_TOTAL_BELOW" ? copy.agentRun.totalBelow : reportProblemText(problem, copy) };
}

/** Statuses in which the attempt the server counts has not ended, so has said no cost yet. */
const UNDER_WAY: ReadonlySet<string> = new Set(["queued", "running", "waiting"]);

/** What a command said of its own AI, over every attempt at it that ended; `attempts` is how many the sum is of. Null when it said nothing. */
export function reportedOf(step: { nodeType: string; attempt: number; status: string; output: Output | null }): { usd: number | null; attempts: number; conversationId: string | null; transcriptPath: string | null; problem: { code: string; message: string } | null } | null {
  if (step.nodeType !== "host.exec" || !step.output) return null;
  const { output } = step;
  const earlier = Array.isArray(output.previousAttempts) ? output.previousAttempts.filter(isOutput) : [];
  const told = (key: string): string | null => (typeof output[key] === "string" && output[key] !== "" ? output[key] : null);
  const [conversationId, transcriptPath] = [told("conversationId"), told("transcriptPath")];
  const problem = problemOf(output);
  // ⚠ THE ZERO OF A REFUSED TOTAL IS THE SERVER'S, NOT THE COMMAND'S WORD: its sentence says that nothing was added.
  const own = problem?.code === "REPORT_TOTAL_BELOW" && output.costUsd === 0 ? null : output.costUsd;
  const costs = [output.earlierCostUsd, ...earlier.map((attempt) => attempt.costUsd), own].filter(isCost);
  if (costs.length === 0 && conversationId === null && transcriptPath === null && problem === null) return null;
  return { usd: costs.length === 0 ? null : costs.reduce((sum, cost) => sum + cost, 0), attempts: UNDER_WAY.has(step.status) ? step.attempt : step.attempt + 1, conversationId, transcriptPath, problem };
}

/** Why a value the command reported was not used, in the reader's language; the server's own sentence for a code this page does not know. */
export function reportProblemText(problem: { code: string; message: string }, copy: Copy): string {
  const known = copy.cost.problems as Record<string, string>;
  return Object.hasOwn(known, problem.code) ? (known[problem.code] ?? "") : problem.message || problem.code;
}
