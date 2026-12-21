/**
 * What an `agent.judge` that chose among the hosts of a look says of it (`choicesFrom`, docs/WORKFLOWS.md §3.5): the host, the
 * model's reason, and which hosts it could choose from.
 *
 * ⚠ A MODEL WROTE THE REASON and people wrote the names: both are text, never markup. The answer itself is a host's id, which
 * says nothing to a person, so every place that shows one takes its name from the hosts that were offered.
 */
import { fmt } from "#lib/i18n/index.js";
import { count, record, text, type Words } from "./pick-view";
import type { WorkflowStepView } from "./types";

type Stored = Readonly<Record<string, unknown>>;

export interface JudgeHostView {
  host: string;
  /** Empty when nobody was asked. */
  reason: string;
  /** Only one host had a session to take, so there was nothing to ask. */
  alone: boolean;
  offered: string[];
  /** How many more it could choose from than are listed; null when they all are. */
  more: string | null;
}

/** The hosts an answer could name, by id; null for a judge with answers of its own, and for a reader who is not given them. */
function offeredHosts(output: Stored | null): ReadonlyMap<string, string> | null {
  if (!Array.isArray(output?.offered)) return null;
  return new Map((output.offered as unknown[]).flatMap((value): Array<[string, string]> => {
    const host = record(value);
    const id = text(host?.hostId);
    return id === null ? [] : [[id, text(host?.hostLabel) ?? id]];
  }));
}

/** What an answer that was not used is called: the name of the host it names. Null for a judge with answers of its own. */
export function hostAnswers(output: Stored | null, words: Words): ((id: string) => string) | null {
  const offered = offeredHosts(output);
  return offered && ((id) => offered.get(id) ?? words.workflows.runView.judgeHost.notOffered);
}

/** The host a judge chose; null for a judge with answers of its own, one that chose none, and where the host is not given. */
export function judgeHostView(step: Pick<WorkflowStepView, "nodeType" | "output">, words: Words): JudgeHostView | null {
  const { output } = step;
  const host = text(output?.hostLabel);
  if (step.nodeType !== "agent.judge" || !output || host === null) return null;
  const more = count(output.offeredMore);
  return {
    host,
    reason: text(output.reason) ?? "",
    alone: output.asked === false,
    offered: [...(offeredHosts(output)?.values() ?? [])],
    more: more > 0 ? fmt(words.workflows.runView.pick.hostsMore, { count: more }) : null,
  };
}

const OFFERED_KEYS: ReadonlySet<string> = new Set(["asked", "offered", "offeredMore"]);

/** The output's keys a judge about hosts says in words. Whether it asked and what it offered are nothing to anybody without the names. */
export function judgeHostSaid(step: Pick<WorkflowStepView, "nodeType" | "output">): ReadonlySet<string> {
  if (step.nodeType !== "agent.judge" || !step.output) return new Set();
  return text(step.output.hostLabel) === null ? OFFERED_KEYS : new Set([...OFFERED_KEYS, "hostLabel", "reason"]);
}
