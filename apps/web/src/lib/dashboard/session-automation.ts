import type { HostView, SessionAutomation } from "./types.js";

/** What the pane shows about automated input, most pressing first. */
export type AutomationState = "intervened" | "leased" | "pending" | "allowed";

/** The automation block of the session a pane shows, found by the id pdmux names it by. */
export function sessionAutomation(
  host: Pick<HostView, "sessions"> | undefined,
  slot: { sessionId?: string; tmuxId?: string },
): SessionAutomation | undefined {
  if (!host || (!slot.sessionId && !slot.tmuxId)) return undefined;
  const session = host.sessions.find((candidate) =>
    slot.tmuxId ? candidate.tmuxId === slot.tmuxId : candidate.sessionId === slot.sessionId);
  return session?.automation;
}

/**
 * ⚠ A PERSON TYPING INTO A HELD SESSION OUTRANKS EVERYTHING: the workflow has stopped
 * sending and is waiting for somebody to release it, and that is what the pane must say.
 */
export function automationState(automation: SessionAutomation | undefined): AutomationState | null {
  if (!automation) return null;
  if (automation.lease?.intervenedAt) return "intervened";
  if (automation.lease) return "leased";
  if (automation.pending) return "pending";
  return automation.enabled ? "allowed" : null;
}
