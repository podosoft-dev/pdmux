import { humanInputOf, humanInputSentence, type HumanInputWords } from "../human-input.js";
import { isTeamEntry, sharingOf } from "../team-shares/list-origin.js";
import type { HostView, SessionAutomation } from "./types.js";

/** What the pane shows about automated input, most pressing first. */
export type AutomationState = "intervened" | "leased" | "pending";

/** What the pane says when a person stopped the workflow run that holds the session. */
export interface StoppedRunWords {
  intervened: string;
  stopped: string;
}

/** The session a pane shows as its host last reported it, found by the id pdmux names it by; undefined until a report names it. */
export function reportedSession(
  host: Pick<HostView, "sessions"> | undefined,
  slot: { sessionId?: string; tmuxId?: string },
): HostView["sessions"][number] | undefined {
  if (!host || (!slot.sessionId && !slot.tmuxId)) return undefined;
  return host.sessions.find((candidate) =>
    slot.tmuxId ? candidate.tmuxId === slot.tmuxId : candidate.sessionId === slot.sessionId);
}

/** What the page knows of the two switches above a session's own. A server older than one, or one that did not answer, leaves it out. */
export interface InputGates {
  /** The server's switch (`automationEnabled`). */
  enabled?: boolean;
  /** The organization's pause (`automationPaused`). */
  paused?: boolean;
}

/** Why nothing goes into any session of a host now, whatever the session's own switch says; null when nothing is known to be in the way. */
export function inputHeld(host: Pick<HostView, "origin" | "sharing"> | undefined, gates: InputGates): "serverOff" | "paused" | null {
  // In the desktop app a server's host stands beside the app's own: the switches read there are the app's.
  if (!host || host.origin?.kind === "server") return null;
  if (gates.enabled === false) return "serverOff";
  // A host that a team shares belongs to somebody else's organization: the pause read here is not that one's.
  return gates.paused === true && !isTeamEntry(sharingOf(host)) ? "paused" : null;
}

/**
 * ⚠ A PERSON TYPING INTO A HELD SESSION OUTRANKS EVERYTHING: the workflow has stopped
 * sending and is waiting for somebody to release it, and that is what the pane must say.
 *
 * Automated input being on is no state of its own: it is the default, so a badge for it would stand on every pane.
 */
export function automationState(automation: SessionAutomation | undefined): AutomationState | null {
  if (!automation) return null;
  if (automation.lease?.intervenedAt) return "intervened";
  if (automation.lease) return "leased";
  return automation.pending ? "pending" : null;
}

/**
 * What the pane's badge and menu say about automated input. A lease a person stopped says
 * what the person did, as the run's step does (`humanInputSentence`), when the host's agent
 * said; from an older agent it says only that a person typed, as before.
 *
 * ⚠ A LEASE A RUN HOLDS HAS ITS OWN WORDS. A tool goes on once the hold is let go; a run does not: the session is
 * gone for it, and its page is where it is let go on.
 */
export function automationText(
  automation: SessionAutomation | undefined,
  states: Record<AutomationState, string>,
  stopped: string,
  words: HumanInputWords,
  run: StoppedRunWords,
): string {
  const state = automationState(automation);
  if (!state) return "";
  const by = state === "intervened" ? humanInputOf(automation?.lease?.intervenedBy) : null;
  // The basis says who typed and how; the rest says what that did, without saying "a person typed" twice.
  const held = state === "intervened" && automation?.lease?.run ? run : null;
  return by ? `${humanInputSentence(by, words)} ${held?.stopped ?? stopped}` : (held?.intervened ?? states[state]);
}
