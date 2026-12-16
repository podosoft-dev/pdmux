import type { MuxHumanInput } from "@pdmux/protocol";

import type { AuditEntry } from "../audit/audit-events";

/**
 * What a person's input that stopped a lease was, as the agent reported it beside
 * `humanInputAt` (`muxActivity.humanInputBy`): `keys` typed through a pdmux viewer, or a
 * `prompt` submitted in the CLI, with the tag it began with and the CLI's own word for how
 * it came in. Null from an agent too old to say. Never any of the prompt's text.
 */
export type InterventionBasis = MuxHumanInput;

const WORD = /^[a-z][a-z0-9_-]{0,39}$/;

/**
 * The basis as kept on a lease and put in an audit row: the source, and a tag and an origin
 * only when they are plain words. A newer agent's source is kept as it came; anything that is
 * not a word is dropped rather than shown.
 */
export function interventionBasis(by: MuxHumanInput | undefined | null): InterventionBasis | null {
  if (!by || !WORD.test(by.source)) return null;
  return {
    source: by.source,
    ...(by.tag && WORD.test(by.tag) ? { tag: by.tag } : {}),
    ...(by.origin && WORD.test(by.origin) ? { origin: by.origin } : {}),
  };
}

/**
 * The refusal's sentence for a lease a person stopped. English, as every refusal message the
 * server writes; the dashboard words it again from the structured basis in the reader's language.
 * `heldByRun`: a workflow run holds the lease. Released, its session is gone for that run, so the
 * way on is the run's page.
 */
export function interventionMessage(by: InterventionBasis | null, heldByRun = false): string {
  const release = heldByRun ? "a person can let the run go on from its page" : "release the lease to continue";
  if (!by) return `A person typed into this session; ${release}`;
  if (by.source === "keys") return `A person typed into this session through a pdmux terminal; ${release}`;
  if (by.source === "prompt") {
    const tag = by.tag ? ` starting with <${by.tag}>` : "";
    return `A person submitted a prompt${tag} in this session's CLI; ${release}`;
  }
  return `A person's input (${by.source}) reached this session; ${release}`;
}

/**
 * The audit row for a lease a person stopped: which lease and session, and the source and the
 * tag. Not the origin: that is the CLI's own record of the prompt, kept on the lease for the
 * people who hold it. Nothing of the prompt is ever here.
 */
export function interventionAudit(event: {
  leaseId: string;
  ownerId: string | null;
  hostId: string;
  backend: string;
  sessionKey: string;
  by: InterventionBasis | null;
}): AuditEntry {
  return {
    action: "session.lease.intervened",
    actorId: event.ownerId,
    targetType: "host",
    targetId: event.hostId,
    metadata: { leaseId: event.leaseId, backend: event.backend, sessionKey: event.sessionKey, source: event.by?.source ?? null, tag: event.by?.tag ?? null },
  };
}
