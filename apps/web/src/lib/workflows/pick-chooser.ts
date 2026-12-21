/**
 * Who chose the host a `session.pick` took: the step's own order, a script or an AI before it, or its author (`prefer`,
 * docs/WORKFLOWS.md §4.2); and which hosts it was asked to try first, also while it waits.
 *
 * ⚠ IT IS WORKED OUT FROM WHAT IS RECORDED, AND SAID ONLY WHERE THAT IS ENOUGH. A run from before this setting, a step that has
 * none, and a reader whom the hosts are withheld from get no such line: the order is not named as if it had been alone.
 */
import { templatePaths, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import { choosesHost } from "./host-choice-form";
import { nodeTitle } from "./node-form";
import { count, record, text, wordsFor, type PickLine, type Words } from "./pick-view";
import type { WorkflowStepView } from "./types";

type PickStep = Pick<WorkflowStepView, "nodeType" | "output" | "pass">;

/** The run a step is of, where the page has it: the settings it ran with and what its other steps did. */
export interface RunAround {
  definition: WorkflowDefinition | null;
  steps: readonly WorkflowStepView[];
}

export interface PickPrefer {
  /** The hosts it put first, the first one first. */
  used: string[];
  usedMore: string | null;
  /** What it was asked for and did not go by, each with why. */
  ignored: PickLine[];
  ignoredMore: string | null;
}

/** What became of the hosts the step was asked to try first; null when it was asked for none, or nothing is known of it. */
export function pickPrefer(step: PickStep, words: Words): PickPrefer | null {
  const prefer = step.nodeType === "session.pick" ? record(step.output?.prefer) : null;
  if (!prefer) return null;
  const copy = words.workflows.runView.prefer;
  const more = (value: unknown): string | null => (count(value) > 0 ? fmt(words.workflows.runView.pick.hostsMore, { count: count(value) }) : null);
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const view: PickPrefer = {
    used: list(prefer.used).flatMap((host) => text(record(host)?.hostLabel) ?? text(record(host)?.hostId) ?? []),
    usedMore: more(prefer.usedMore),
    ignored: list(prefer.ignored).flatMap((one): PickLine[] => {
      const name = text(record(one)?.name);
      return name === null ? [] : [{ name, why: wordsFor(copy.reasons, text(record(one)?.reason) ?? "") ?? words.workflows.runView.pick.unknownReason }];
    }),
    ignoredMore: more(prefer.ignoredMore),
  };
  return view.used.length + view.ignored.length === 0 && view.usedMore === null && view.ignoredMore === null ? null : view;
}

/** The steps a pick's `prefer` reads, in the order it names them. */
function sources(node: Pick<WorkflowNode, "config">, definition: WorkflowDefinition): WorkflowNode[] {
  const parsed = templatePaths(text(node.config.prefer) ?? "");
  const ids = parsed.ok ? [...new Set(parsed.paths.flatMap((path) => (path[0] === "nodes" && path[1] !== undefined ? [path[1]] : [])))] : [];
  return ids.flatMap((id) => definition.nodes.find((one) => one.id === id) ?? []);
}

/** A step as the pick read it: in a repeat group only the same pass's counts. */
function readStep(source: WorkflowNode, node: WorkflowNode, step: PickStep, steps: readonly WorkflowStepView[]): WorkflowStepView | null {
  const rows = steps.filter((one) => one.nodeId === source.id);
  const same = source.group !== undefined && source.group === node.group ? rows.filter((one) => (one.pass ?? 0) === (step.pass ?? 0)) : rows;
  return same.at(-1) ?? null;
}

const ASKS_AI: ReadonlySet<string> = new Set(["agent.judge", "agent.run", "agent.task", "agent.wait", "agent.prompt"]);

/** Who chose the host the pick took, in words; null while it took none and where nothing recorded says it. */
export function hostChooser(step: PickStep, node: WorkflowNode | null, around: RunAround | null, words: Words): string | null {
  const took = step.nodeType === "session.pick" ? text(step.output?.hostId) : null;
  if (took === null || !node || !around?.definition || text(node.config.prefer) === null) return null;
  const copy = words.workflows.runView.prefer;
  const named = (source: WorkflowNode, said: string): string => fmt(said, { step: nodeTitle(source, words.workflows) });
  const prefer = record(step.output?.prefer);
  const used = Array.isArray(prefer?.used) ? (prefer.used as unknown[]) : [];
  const read = sources(node, around.definition).map((source) => ({ source, ran: readStep(source, node, step, around.steps) }));
  if (!used.some((host) => record(host)?.hostId === took)) {
    // It may be one of those it was asked for and does not list.
    if (count(prefer?.usedMore) > 0) return null;
    const broken = read.find(({ ran }) => ran?.status === "failed");
    return broken ? named(broken.source, copy.orderAfter) : copy.order;
  }
  const spoke = read.filter(({ ran }) => ran?.status === "succeeded");
  const by = spoke.find(({ ran }) => ran?.output?.hostId === took && ran.nodeType === "agent.judge") ?? (spoke.length === 1 ? spoke[0] : undefined);
  if (!by) return read.length === 0 ? copy.author : copy.steps;
  if (by.source.type === "agent.judge" && choosesHost(by.source.config) && by.ran?.output?.asked === false) return copy.only;
  if (by.source.type === "host.exec") return named(by.source, copy.script);
  return named(by.source, ASKS_AI.has(by.source.type) ? copy.ai : copy.step);
}
