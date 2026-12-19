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

/** Statuses in which the attempt the server counts has not ended, so has said no cost yet. */
const UNDER_WAY: ReadonlySet<string> = new Set(["queued", "running", "waiting"]);

/** What a command said of its own AI, over every attempt at it that ended; `attempts` is how many the sum is of. Null when it said nothing. */
export function reportedOf(step: { nodeType: string; attempt: number; status: string; output: Output | null }): { usd: number | null; attempts: number; transcriptPath: string | null; problem: { code: string; message: string } | null } | null {
  if (step.nodeType !== "host.exec" || !step.output) return null;
  const { output } = step;
  const earlier = Array.isArray(output.previousAttempts) ? output.previousAttempts.filter(isOutput) : [];
  const costs = [output.earlierCostUsd, ...earlier.map((attempt) => attempt.costUsd), output.costUsd].filter(isCost);
  const transcriptPath = typeof output.transcriptPath === "string" && output.transcriptPath !== "" ? output.transcriptPath : null;
  const problem = isOutput(output.reportProblem) && typeof output.reportProblem.code === "string" ? { code: output.reportProblem.code, message: typeof output.reportProblem.message === "string" ? output.reportProblem.message : "" } : null;
  if (costs.length === 0 && transcriptPath === null && problem === null) return null;
  return { usd: costs.length === 0 ? null : costs.reduce((sum, cost) => sum + cost, 0), attempts: UNDER_WAY.has(step.status) ? step.attempt : step.attempt + 1, transcriptPath, problem };
}

/** Why a value the command reported was not used, in the reader's language; the server's own sentence for a code this page does not know. */
export function reportProblemText(problem: { code: string; message: string }, copy: Copy): string {
  const known = copy.cost.problems as Record<string, string>;
  return Object.hasOwn(known, problem.code) ? (known[problem.code] ?? "") : problem.message || problem.code;
}
