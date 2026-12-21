/**
 * What a `session.look` found, on the run's page: whether it was clear which host to take and why, and the hosts it saw, in the
 * order the session pick after it would try them (docs/WORKFLOWS.md §4.2).
 *
 * ⚠ NO HOSTS IN THE OUTPUT IS NO ANSWER ABOUT HOSTS. A reader through a team share gets neither the hosts nor their number: the
 * sentence then says no more than the branch does, and nothing is counted. An empty list is an answer.
 *
 * ⚠ A NUMBER THAT IS NULL WAS NOT REPORTED, and is left out; it is never 0.
 */
import { fmt } from "#lib/i18n/index.js";
import { LOOK_CLOSE_PCT, USAGE_STALE_MS, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { unclearCounted } from "./host-choice-form";
import { count, record, text, usageLeft, wordsFor, type PickStep, type Words } from "./pick-view";
import type { WorkflowStepView } from "./types";

const LOOK_TYPE = "session.look";

type LookStep = PickStep & Pick<WorkflowStepView, "branch">;

/** One thing said of a host: its tags, what its account had left, how busy it was. */
export interface LookFact {
  key: "sessions" | "left" | "account" | "load" | "cpu" | "memory" | "tags";
  label: string;
  value: string;
  note?: string;
}

export interface LookHostLine {
  name: string;
  facts: LookFact[];
  /** Why an AI CLI would not be started on it now; null when it would. */
  blocked: string | null;
}

export interface LookView {
  /** Whether it was clear; null where the output does not say. */
  lead: string | null;
  /** Why it was not, one sentence each. */
  reasons: string[];
  /** The heading of the list, with how many hosts there were, the ones not listed too; null where no hosts are given. */
  title: string | null;
  hosts: LookHostLine[];
  more: string | null;
  /** The output's keys that are said here, and so are not listed again. */
  said: ReadonlySet<string>;
}

const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

function hostLine(raw: unknown, step: LookStep, words: Words, locale: string): LookHostLine[] {
  const host = record(raw);
  const name = text(host?.hostLabel) ?? text(host?.hostId);
  if (!host || !name) return [];
  const copy = words.workflows.runView.look;
  const facts: LookFact[] = [];
  const free = number(host.freeSessions);
  if (free !== null) facts.push({ key: "sessions", label: copy.sessions, value: String(free) });
  const left = host.usage === undefined ? null : usageLeft(host.usage, step, words, locale);
  if (left) facts.push({ key: "left", label: words.workflows.runView.pick.left, value: left.value, ...(left.note ? { note: left.note } : {}) });
  const account = text(host.account);
  if (account) facts.push({ key: "account", label: copy.account, value: account });
  const load = number(host.load1);
  const cores = number(host.cores);
  // One decimal is what tells two hosts apart; more is noise.
  if (load !== null) facts.push({ key: "load", label: copy.load, value: cores === null ? load.toFixed(1) : fmt(copy.loadOf, { load: load.toFixed(1), cores }) });
  const cpu = number(host.cpuPct);
  if (cpu !== null) facts.push({ key: "cpu", label: copy.cpu, value: `${Math.round(cpu)}%` });
  const memory = number(host.memPct);
  if (memory !== null) facts.push({ key: "memory", label: copy.memory, value: `${Math.round(memory)}%` });
  const tags = (Array.isArray(host.tags) ? (host.tags as unknown[]) : []).flatMap((tag) => text(tag) ?? []);
  if (tags.length > 0) facts.push({ key: "tags", label: copy.tags, value: tags.join(", ") });
  const blocked = text(host.blocked);
  return [{ name, facts, blocked: blocked === null ? null : (wordsFor(copy.blocked, blocked) ?? copy.blockedOther) }];
}

/** Why the first host was not plain. What was measured long ago and what was never measured are two things a person does something else about. */
function reasonText(reason: string, first: Readonly<Record<string, unknown>> | null, node: Pick<WorkflowNode, "config"> | null, definition: Pick<WorkflowDefinition, "nodes"> | null, words: Words): string {
  const copy = words.workflows.runView.look.reasons;
  if (reason === "unknown") {
    if (record(first?.usage)?.stale === true) return fmt(copy.old, { hours: USAGE_STALE_MS / 3_600_000 });
    const pick = definition?.nodes.find((one) => one.id === node?.config.pick);
    return pick && pick.config.program === undefined ? copy.noProgram : copy.unknown;
  }
  if (reason === "close") return node ? fmt(copy.close, { pct: number(node.config.closePct) ?? LOOK_CLOSE_PCT.default }) : copy.closeAny;
  return reason === "busy" ? copy.busy : words.workflows.runView.pick.unknownReason;
}

function leadText(branch: string | null, total: number | null, node: Pick<WorkflowNode, "config"> | null, words: Words): string | null {
  const copy = words.workflows.runView.look;
  if (branch === "none") return copy.none;
  if (branch === "unclear") return copy.unclear;
  if (branch !== "clear") return null;
  if (total === 1) return copy.only;
  return node && unclearCounted(node.config).length === 0 ? copy.notAsked : copy.clear;
}

/** What a look at the hosts says of itself; null for another step, and for one that has not looked. */
export function lookView(step: LookStep, node: Pick<WorkflowNode, "config"> | null, definition: Pick<WorkflowDefinition, "nodes"> | null, words: Words, locale: string): LookView | null {
  if (step.nodeType !== LOOK_TYPE || !step.output) return null;
  const { output } = step;
  const copy = words.workflows.runView.look;
  // Without the list a number of hosts is nothing to anybody, and is not left among the plain rows either.
  const said = new Set<string>(["count", "hostsMore"]);
  const given = Array.isArray(output.hosts) ? (output.hosts as unknown[]) : null;
  const hosts = (given ?? []).flatMap((host) => hostLine(host, step, words, locale));
  if (given) said.add("hosts");
  const more = given ? count(output.hostsMore) : 0;
  const total = given ? (number(output.count) ?? hosts.length + more) : null;
  const unclear = Array.isArray(output.unclear) ? (output.unclear as unknown[]).flatMap((reason) => text(reason) ?? []) : null;
  if (unclear) said.add("unclear");
  const reasons = step.branch === "unclear" ? (unclear ?? []).map((reason) => reasonText(reason, record(given?.[0]), node, definition, words)) : [];
  const lead = leadText(step.branch, total, node, words);
  return {
    lead: lead !== null && reasons.length > 0 ? copy.unclearWhy : lead,
    reasons,
    title: total === null || total === 0 ? null : fmt(copy.title, { count: total }),
    hosts,
    more: more > 0 ? fmt(words.workflows.runView.pick.hostsMore, { count: more }) : null,
    said,
  };
}
