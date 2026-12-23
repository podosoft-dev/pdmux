/**
 * The row of `automation_slots` that remembers a session a workflow run opened itself (`workflows/session-open.ts`), from before it is
 * asked for until it is gone, or somebody's. Its name says which: the step, the session's name and, once a host has reported it, its key.
 */
const OPENED = "opened:";

export interface OpenedSession {
  stepId: string;
  name: string;
  /** Null until a report of the host had it. */
  sessionKey: string | null;
}

/** At most 141 letters, of the 160 a resource takes: a key has 64, a name 32. */
export const openedResource = (stepId: string, name: string, sessionKey: string | null = null): string =>
  `${OPENED}${stepId}/${name}${sessionKey === null ? "" : `/${sessionKey}`}`;

export function readOpenedResource(resource: string): OpenedSession | null {
  const [, stepId, name, sessionKey] = /^opened:([^/]+)\/([^/]+)(?:\/(.+))?$/u.exec(resource) ?? [];
  return stepId && name ? { stepId, name, sessionKey: sessionKey ?? null } : null;
}

/** Held on a host while a step waits there for the session it asked for, so that no other opens one meanwhile. */
export const openingResource = (hostId: string): string => `opening:${hostId}`;
