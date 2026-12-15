/**
 * How an ended run's page opens: what came out of a run that succeeded, the step that stopped one
 * that failed or was handed over, and the words a decision row and a step's issue output use.
 *
 * ⚠ DECIDED BY THE RUN'S OWN DATA, NEVER BY A NODE'S ID OR TITLE. A workflow's author names nodes
 * as they like ("ship", "update", "Tell the team"); what a step produced is in its output, and the
 * step a run stopped at is the one its status, its repeat group's `nodeId` or its hand-over's
 * `from` names.
 */
import { HANDOFF_TYPE, REPEAT_TYPE } from "@pdmux/core";
import type { WorkflowStepView } from "./types";

/** A web address a page may link to: http or https only, never a script or a data address. */
export function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  // A value with a space in it is a sentence that holds an address, not an address.
  if (text === "" || /\s/.test(text)) return null;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The paths of a pull request (or merge request) on the trackers pdmux reads: `/pull/N` and
 * `/pulls/N` (GitHub, Gitea, Forgejo), `/-/merge_requests/N` (GitLab), `/pull-requests/N`
 * (Bitbucket). The repository is what comes before.
 */
const PULL_PATH = /^\/(.+?)\/(?:-\/merge_requests|pulls?|pull-requests)\/(\d+)\/?$/u;

/** A pull request's name from its address, `owner/repo#N` (`!N` for a merge request); null for any other address. */
export function pullRequestName(address: string): string | null {
  const url = httpUrl(address);
  if (!url) return null;
  const match = PULL_PATH.exec(new URL(url).pathname);
  if (!match) return null;
  const [, repo = "", number = ""] = match;
  return `${decodeURIComponent(repo)}${address.includes("/merge_requests/") ? "!" : "#"}${number}`;
}

/** An issue an output names: its key and address, and its title when the output read one. */
export interface IssueLink {
  key: string;
  url: string;
  title: string | null;
}

/** The issue an output names by `key` and an http `url`, as an issue step records it; null for any other output. */
export function issueLinkOf(output: Record<string, unknown> | null | undefined): IssueLink | null {
  if (!output || typeof output.key !== "string" || output.key === "") return null;
  const url = httpUrl(output.url);
  if (!url) return null;
  return { key: output.key, url, title: typeof output.title === "string" && output.title.trim() !== "" ? output.title.trim() : null };
}

/** The address of the comment an output posted (`comment.url`); null when it posted none. */
export function commentUrlOf(output: Record<string, unknown> | null | undefined): string | null {
  const comment = output?.comment;
  if (typeof comment !== "object" || comment === null) return null;
  return httpUrl((comment as Record<string, unknown>).url);
}

/** One thing a run that succeeded produced, as a link. */
export interface ResultLink {
  kind: "pull" | "issue" | "comment";
  url: string;
  /** `owner/repo#N` for a pull request, the key (and title) for an issue; empty for a comment, which says it in words. */
  name: string;
}

type EndedRun = { status: string; subject?: { key: string; url: string | null } | null; steps: readonly WorkflowStepView[] };

/**
 * What a run that succeeded produced, in the order a person looks for it: the pull requests its steps
 * returned, the issue it worked on, and the last comment it posted there. Nothing for any other run.
 */
export function resultLinks(run: EndedRun): ResultLink[] {
  if (run.status !== "succeeded") return [];
  const done = run.steps.filter((step) => step.status === "succeeded" && step.output);
  const pulls = new Map<string, string>();
  for (const step of done) {
    for (const value of Object.values(step.output ?? {})) {
      const url = httpUrl(value);
      const name = url ? pullRequestName(url) : null;
      if (url && name && !pulls.has(url)) pulls.set(url, name);
    }
  }
  const links: ResultLink[] = [...pulls].map(([url, name]) => ({ kind: "pull", url, name }));
  const issues = done.flatMap((step) => issueLinkOf(step.output) ?? []);
  const subjectUrl = httpUrl(run.subject?.url);
  const issue = run.subject && subjectUrl ? { key: run.subject.key, url: subjectUrl } : (issues.at(-1) ?? null);
  if (issue) {
    const title = issues.findLast((read) => read.key === issue.key && read.title)?.title ?? null;
    links.push({ kind: "issue", url: issue.url, name: title ? `${issue.key} ${title}` : issue.key });
  }
  const comment = done.map((step) => commentUrlOf(step.output)).findLast((url) => url !== null);
  if (comment) links.push({ kind: "comment", url: comment, name: "" });
  return links;
}

function newest(steps: readonly WorkflowStepView[], nodeId: string): WorkflowStepView | null {
  return steps.findLast((step) => step.nodeId === nodeId && !step.cleanup) ?? null;
}

/** Inside a repeat group, the step that ended the group: the one its output names (`nodeId`), followed down. */
function innermost(steps: readonly WorkflowStepView[], step: WorkflowStepView): WorkflowStepView {
  let at = step;
  for (let depth = 0; depth < 8 && at.nodeType === REPEAT_TYPE; depth++) {
    const inner = typeof at.output?.nodeId === "string" ? newest(steps, at.output.nodeId) : null;
    if (!inner) break;
    at = inner;
  }
  return at;
}

/**
 * The step that stopped a failed or handed-over run: for a failure, its last failed step of the run
 * itself (never the clean-up that ran after it); for a hand-over, the step whose edge led there; inside
 * a repeat group, the inner step that ended the group. Null for any other run, or when none is recorded.
 */
export function stopStep(run: EndedRun): WorkflowStepView | null {
  const main = run.steps.filter((step) => !step.cleanup);
  if (run.status === "failed") {
    const failed = main.findLast((step) => step.status === "failed");
    return failed ? innermost(main, failed) : null;
  }
  if (run.status === "handed-over") {
    const handoff = main.findLast((step) => step.nodeType === HANDOFF_TYPE && step.status === "succeeded");
    const from = Array.isArray(handoff?.output?.from) ? (handoff.output.from as unknown[]) : [];
    for (const entry of from) {
      const nodeId = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>).nodeId : null;
      const step = typeof nodeId === "string" ? newest(main, nodeId) : null;
      if (step) return innermost(main, step);
    }
    return null;
  }
  return null;
}

/**
 * The reason alone, for a row under a sentence that says it whole: its first sentence, without what to
 * do about it. A text of one sentence is returned as it is.
 */
export function shortReason(text: string): string {
  const match = /^[\s\S]*?[.!?。](?=\s)/u.exec(text.trim());
  return match ? match[0] : text.trim();
}

/** What the AI decided, as the run page says it: the act in the reader's words, then the AI's own words as they are. */
export interface DecisionAct {
  act: "allowOnce" | "refuse" | "approve" | "sendBack" | null;
  /** The plan mode an approval switches to (`approve (bypass)`); null for the mode that keeps asking. */
  mode: string | null;
  words: string;
}

/**
 * The engine records an answer in its own words (`allow once`, `refuse: <words>`, `approve`,
 * `approve (<mode>)`, `send back: <words>`), and a question's answer as the CLI's option or the
 * text typed. Only a permission's and a plan's answers are read as acts; anything else is shown as it is.
 */
export function decisionAct(decision: { kind?: string | null; answer: string }): DecisionAct {
  const { kind, answer } = decision;
  const plain: DecisionAct = { act: null, mode: null, words: answer };
  const permission = kind === "permission" || kind == null;
  const plan = kind === "plan" || kind == null;
  if (permission && answer === "allow once") return { act: "allowOnce", mode: null, words: "" };
  if (permission && (answer === "refuse" || answer.startsWith("refuse: "))) return { act: "refuse", mode: null, words: answer.slice("refuse: ".length).trim() };
  if (plan && answer === "approve") return { act: "approve", mode: null, words: "" };
  const approveIn = plan ? /^approve \(([A-Za-z]+)\)$/u.exec(answer) : null;
  if (approveIn) return { act: "approve", mode: approveIn[1] ?? null, words: "" };
  if (plan && (answer === "send back" || answer.startsWith("send back: "))) return { act: "sendBack", mode: null, words: answer.slice("send back: ".length).trim() };
  return plain;
}
