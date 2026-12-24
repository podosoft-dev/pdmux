/**
 * What a `session.pick` says of its choice on the run's page: the session it took and what that session's account had left,
 * and the hosts and sessions it did not take, each with why (`skipped`, docs/WORKFLOWS.md §4).
 *
 * ⚠ SILENCE IS NOT "NOTHING WAS PASSED OVER". A run of an older server and a reader through a team share get no `skipped` at
 * all, and then nothing is said. An empty list is an answer: no host is in the step's scope.
 *
 * ⚠ THE REASONS ARE AN OPEN LIST. A newer server may give one this page has no words for: it says so and goes on, and a
 * value of another shape than the one read here is left to the plain rows of the output (`PickFacts.said`).
 */
import { AI_NAMING_TYPES, describeActivity, gaugeCell, sessionPhase, USAGE_STALE_MS } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { rowStart } from "./run-rows";
import { formatFlowClock, formatFlowDateTime, sameFlowDay } from "./time";
import type { WorkflowStepView } from "./types";

export type Words = Pick<Messages, "ais" | "dash" | "pdmux" | "workflows">;
export type PickStep = Pick<WorkflowStepView, "nodeType" | "status" | "code" | "output" | "firstStartedAt" | "startedAt" | "createdAt" | "carriedFromRunId">;
type Stored = Readonly<Record<string, unknown>>;

const PICK_TYPE = "session.pick";

/** One thing the step's detail says of the choice, beside its attempt and its exit code. */
export interface PickFact {
  key: "ai" | "session" | "host" | "left" | "opening";
  label: string;
  value: string;
  /** As little left as the host card draws in its warning colour. */
  low?: boolean;
  /** What is said after the value, in the quieter colour. */
  note?: string;
}

export interface PickFacts {
  facts: PickFact[];
  /** The output's keys that are said in words, here or in the list of hosts, and so are not listed again. */
  said: ReadonlySet<string>;
}

export interface PickLine {
  name: string;
  why: string;
}

export interface PickHostLine extends PickLine {
  sessions: PickLine[];
  /** How many more sessions there were than are listed; null when there were none. */
  more: string | null;
}

export interface PickHosts {
  /** With how many hosts there are, the ones not listed too: it stays in sight while the list is closed. */
  title: string;
  hosts: PickHostLine[];
  more: string | null;
  /** The step ended with no session: the reasons are what a person opens it for. */
  foundNone: boolean;
}

export const record = (value: unknown): Stored | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Stored) : null);
export const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
export const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
/** The catalog's words for a code from the server; undefined for one it does not have (`constructor` is none either). */
export const wordsFor = (words: Readonly<Record<string, string>>, code: string): string | undefined => (Object.hasOwn(words, code) ? words[code] : undefined);

/**
 * What is left, as "50% of its 5h limit"; null when it is of another shape than this page reads.
 * ⚠ THE LIMIT IS NAMED ONLY WHERE THERE IS A NAME: there is none when all have reset (`allReset`), and a newer server can send
 * one this page does not know. The share is true without it.
 */
function shareOf(usage: Stored, words: Words): { text: string; low: boolean } | null {
  const { pct, low } = gaugeCell(usage.remainingPct);
  if (pct === null) return null;
  const window = wordsFor(words.dash.usageWindow, text(usage.window) ?? "");
  return { text: window === undefined ? `${pct}%` : fmt(words.workflows.runView.pick.share, { pct, window }), low };
}

/**
 * Every limit of the account has reset since it was measured: `window` is null, and only then.
 * ⚠ THIS IS NO OLD VALUE, though nearly always `stale`: what is left does not come from the measure but from the resets after
 * it. When they were is not in the output, so the words are the host card's (`usageResetText`) without how long ago.
 */
const allReset = (usage: Stored): boolean => usage.window === null;

/** When the taken session's account was measured: the time of day, with its date when that is another day than the step's. */
function measuredText(usage: Stored, step: PickStep, words: Words, locale: string): string {
  const copy = words.workflows.runView.pick;
  const at = text(usage.measuredAt);
  if (at === null || Number.isNaN(Date.parse(at))) return copy.measuredUnknown;
  const time = sameFlowDay(at, rowStart(step), locale) ? formatFlowClock(at, locale) : formatFlowDateTime(at, locale);
  return usage.stale === true ? fmt(step.nodeType === "session.look" ? words.workflows.runView.look.measuredOld : copy.measuredOld, { time, hours: USAGE_STALE_MS / 3_600_000 }) : fmt(copy.measured, { time });
}

/**
 * What an account had left, with how old the value is, as every step that went by it says it. Null for a value of a shape this
 * page does not read. ⚠ A USAGE OF NULL IS "NOBODY MEASURED IT", never 0%.
 */
export function usageLeft(value: unknown, step: PickStep, words: Words, locale: string): { value: string; low?: boolean; note?: string } | null {
  const copy = words.workflows.runView.pick;
  if (value === null) return { value: copy.notMeasured };
  const usage = record(value);
  const share = usage && shareOf(usage, words);
  return usage && share ? { value: share.text, low: share.low, note: allReset(usage) ? copy.limitsReset : measuredText(usage, step, words, locale) } : null;
}

/**
 * Whether the run, or the one its pick was `carried` over from, opened the session by itself, and what became of it once the run was over;
 * null when it did not. One that is left for now says from when on it is ended (`sessionEndsAt`).
 */
function openedText({ opened, sessionEnd, sessionEndsAt }: Stored, carried: boolean, words: Words, locale: string): string | null {
  const copy = words.workflows.runView.pick;
  if (opened !== true) return null;
  if (carried) return copy.openedEarlier;
  const end = wordsFor(copy.sessionEnd, (text(sessionEnd) ?? "").replace(/^kept: /u, "")) ?? copy.opened;
  const time = formatFlowDateTime(text(sessionEndsAt) ?? "", locale);
  return time === "" ? end : fmt(copy.sessionEndsAt, { end, time });
}

/** The AI a step chose by name: what it stood for when it was chosen, which its settings may no longer say. */
export function aiFact(value: unknown, words: Words): PickFact | null {
  const ai = record(value);
  const name = text(ai?.label) ?? text(ai?.name);
  if (!ai || !name) return null;
  const copy = words.workflows.runView.pick;
  const effort = text(ai.effort);
  const levels: Readonly<Record<string, string>> = words.workflows.values.effort;
  const what = [text(ai.program), text(ai.model), effort && fmt(words.ais.effort, { effort: wordsFor(levels, effort) ?? effort })].filter(Boolean).join(", ");
  const list = text(ai.list);
  const note = [list && fmt(copy.aiFromList, { list }), ai.usage === "unknown" && copy.aiUsageUnknown, ai.sameProgram === true && copy.aiSameProgram].filter(Boolean).join(", ");
  return { key: "ai", label: copy.ai, value: what ? fmt(copy.aiValue, { name, what }) : name, ...(note ? { note } : {}) };
}

/** The AIs that were tried before the one chosen, or all of them when none was, each with why it was passed over. */
export function aiPassed(output: Stored | null, words: Words): PickLine[] {
  const copy = words.workflows.runView.pick;
  return (Array.isArray(output?.aiPassed) ? output.aiPassed : []).flatMap((raw): PickLine[] => {
    const name = text(record(raw)?.name);
    return name ? [{ name, why: wordsFor(copy.aiWhy, text(record(raw)?.why) ?? "") ?? copy.unknownReason }] : [];
  });
}

/** The steps whose output says which AI they chose, and why they passed the others. */
const CHOOSES_AI: ReadonlySet<string> = new Set(AI_NAMING_TYPES);
export const passedAis = (step: Pick<PickStep, "nodeType" | "output">, words: Words): PickLine[] => (CHOOSES_AI.has(step.nodeType) ? aiPassed(step.output, words) : []);

/** The session the step took, the host it is on and what its account had left, and which keys of the output that says. */
export function pickFacts(step: PickStep, words: Words, locale: string): PickFacts {
  const facts: PickFact[] = [];
  const said = new Set<string>();
  if (!CHOOSES_AI.has(step.nodeType) || !step.output) return { facts, said };
  const { output } = step;
  const copy = words.workflows.runView.pick;
  const ai = aiFact(output.ai, words);
  if (ai) {
    facts.push(ai);
    said.add("ai");
  }
  if (Array.isArray(output.aiPassed)) said.add("aiPassed");
  if (step.nodeType !== PICK_TYPE) return { facts, said };
  const session = text(output.sessionName);
  if (session) {
    const opened = openedText(output, Boolean(step.carriedFromRunId), words, locale);
    facts.push({ key: "session", label: copy.session, value: session, ...(opened ? { note: opened } : {}) });
    said.add("sessionName");
    if (opened) for (const key of ["opened", "sessionEnd", "sessionEndsAt"]) said.add(key);
  }
  const opening = text(record(output.opening)?.hostLabel);
  if (opening) facts.push({ key: "opening", label: copy.opening, value: opening });
  // Why a host opened none stands in the list of hosts.
  if (opening || output.openFailed !== undefined) for (const key of ["opening", "openFailed", "openTries"]) said.add(key);
  const host = text(output.hostLabel);
  if (host) {
    facts.push({ key: "host", label: words.workflows.runView.rows.host, value: host });
    said.add("hostLabel");
  }
  // No key at all: the step did not go by what is left.
  const left = output.usage === undefined ? null : usageLeft(output.usage, step, words, locale);
  if (left) {
    facts.push({ key: "left", label: copy.left, ...left });
    said.add("usage");
  }
  if (Array.isArray(output.skipped)) {
    said.add("skipped");
    said.add("skippedMore");
  }
  return { facts, said };
}

/**
 * What a session was doing. An AI CLI's states have the one word the panes and the lists have for them (`sessionPhase`), which
 * calls a shell and a program "idle": here the two are told apart, since one of them may be what the step looks for.
 */
function stateText(state: string | null, words: Words): string {
  const copy = words.workflows.runView.pick.state;
  if (state === null) return copy.unknown;
  if (state === "shell") return copy.shell;
  if (state === "program") return copy.program;
  const activity = describeActivity({ state, profile: "cli" }, 0);
  // A state of a newer agent's: it is another one than the step looks for, and that is all there is to say.
  if (!activity || activity.tone === "ai") return copy.unnamed;
  return fmt(copy.other, { state: words.pdmux.pane.phase[sessionPhase(activity)] });
}

function sessionLine(raw: unknown, words: Words): PickLine[] {
  const session = record(raw);
  const name = text(session?.name);
  if (!session || !name) return [];
  const copy = words.workflows.runView.pick;
  const reason = text(session.reason) ?? "";
  const why = reason === "state" ? stateText(text(session.state), words) : (wordsFor(copy.sessions, reason) ?? copy.unknownReason);
  return [{ name, why }];
}

/** Why a host was not taken. One that was only behind says what was left there, where the step went by that. */
function hostWhy(host: Stored, words: Words, failed: ReadonlyMap<string, string>): string {
  const copy = words.workflows.runView.pick;
  const reason = text(host.reason) ?? "";
  const code = reason === "open-failed" ? failed.get(text(host.hostId) ?? "") : undefined;
  if (code !== undefined) {
    const said = wordsFor(words.workflows.runView.codes, code);
    return said === undefined ? fmt(copy.openFailedCode, { why: copy.hosts["open-failed"], code }) : fmt(copy.openFailedWhy, { why: copy.hosts["open-failed"], said });
  }
  if (reason !== "behind") return wordsFor(copy.hosts, reason) ?? copy.unknownReason;
  if (host.usage === null) return copy.behindNotMeasured;
  const usage = record(host.usage);
  const share = usage && shareOf(usage, words);
  if (!usage || !share) return copy.hosts.behind;
  if (allReset(usage)) return fmt(copy.behindReset, { share: share.text, reset: copy.limitsReset });
  return fmt(usage.stale === true ? copy.behindOld : copy.behindLeft, { share: share.text });
}

/** What each host said that opened no session, by the host's id. */
function openFailures(output: Stored | null): ReadonlyMap<string, string> {
  const listed = Array.isArray(output?.openFailed) ? output.openFailed : [];
  return new Map(listed.flatMap((one): Array<[string, string]> => {
    const hostId = text(record(one)?.hostId);
    const code = text(record(one)?.code);
    return hostId && code ? [[hostId, code]] : [];
  }));
}

function hostLine(raw: unknown, words: Words, failed: ReadonlyMap<string, string>): PickHostLine[] {
  const host = record(raw);
  const name = text(host?.hostLabel) ?? text(host?.hostId);
  if (!host || !name) return [];
  const more = count(host.sessionsMore);
  return [{
    name,
    why: hostWhy(host, words, failed),
    sessions: (Array.isArray(host.sessions) ? host.sessions : []).flatMap((session) => sessionLine(session, words)),
    more: more > 0 ? fmt(words.workflows.runView.pick.sessionsMore, { count: more }) : null,
  }];
}

/** The hosts the step did not take, as of its last look; null when there is none to name, or nothing is known of them. */
export function pickHosts(step: PickStep, words: Words): PickHosts | null {
  const listed = step.nodeType === PICK_TYPE ? step.output?.skipped : undefined;
  if (!Array.isArray(listed)) return null;
  const copy = words.workflows.runView.pick;
  const failed = openFailures(step.output);
  const hosts = listed.flatMap((host) => hostLine(host, words, failed));
  const more = count(step.output?.skippedMore);
  if (hosts.length + more === 0) return null;
  const took = text(step.output?.sessionName) !== null;
  const title = took ? copy.title.taken : step.status === "waiting" ? copy.title.now : copy.title.last;
  return {
    title: fmt(title, { count: hosts.length + more }),
    hosts,
    more: more > 0 ? fmt(copy.hostsMore, { count: more }) : null,
    foundNone: !took && step.code === "NO_SESSION",
  };
}

/**
 * What a waiting pick waits for where every host in reach lacks the same thing, its AI CLI or the sign-in: no session is
 * what is missing then. ⚠ Null as soon as one host is passed over for something else, or is not listed.
 */
export function pickWaitText(step: Pick<PickStep, "nodeType" | "status" | "output">, copy: Words["workflows"]): string | null {
  const listed = step.nodeType === PICK_TYPE && step.status === "waiting" ? step.output?.skipped : undefined;
  if (!Array.isArray(listed) || listed.length === 0 || count(step.output?.skippedMore) > 0) return null;
  const reasons = new Set(listed.map((host) => record(host)?.reason));
  const installing = reasons.delete("program-installing");
  const signedOut = reasons.delete("program-signed-out");
  if (reasons.size > 0) return null;
  const { waits } = copy.runView.pick;
  return installing && signedOut ? waits.both : waits[installing ? "program-installing" : "program-signed-out"];
}

/** No host is in the step's scope, in a sentence. ⚠ ONLY WHERE THE SERVER SAID SO, with an empty list and no session. */
export function pickNoHost(step: PickStep, words: Words): string | null {
  if (step.nodeType !== PICK_TYPE || !step.output || text(step.output.sessionName) !== null) return null;
  const { skipped, skippedMore } = step.output;
  return Array.isArray(skipped) && skipped.length === 0 && count(skippedMore) === 0 ? words.workflows.runView.pick.noHost : null;
}
