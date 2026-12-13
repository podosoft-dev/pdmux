import { isAdmin, isPersonalScope, type ScopedSession } from "../fleet/session-scope";

/** Who is reading, as far as answering an approval goes. */
export interface ApprovalReader {
  id: string;
  /** A fleet administrator, or the person in their own scope: answers every run's approvals. */
  canManage: boolean;
}

/** The reader as the workflow routes see them (`actorOf`). */
export function approvalReaderOf(session: ScopedSession & { user: { id: string } }): ApprovalReader {
  return { id: session.user.id, canManage: isAdmin(session) || isPersonalScope(session) };
}

/**
 * Whether this reader may answer an approval of a run `ownerId` started: the run's owner, or a
 * fleet administrator. One rule for the approvals list, the answer, and the personal feed, so a
 * notification never calls somebody to an approval the list would not show them.
 */
export function mayAnswerApproval(ownerId: string, reader: ApprovalReader): boolean {
  return ownerId === reader.id || reader.canManage;
}
