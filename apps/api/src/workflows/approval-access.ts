import { AppException } from "../common/app-exception";
import { canManageFleet, type ScopedSession } from "../fleet/session-scope";

/** Who is reading, as far as answering an approval goes. */
export interface ApprovalReader {
  id: string;
  /** A fleet administrator, or the person in their own scope: answers every run's approvals. */
  canManage: boolean;
}

/** The reader as the workflow routes see them (`actorOf`). */
export function approvalReaderOf(session: ScopedSession & { user: { id: string } }): ApprovalReader {
  return { id: session.user.id, canManage: canManageFleet(session) };
}

/**
 * Whether this reader may answer an approval of a run `ownerId` started: the run's owner, or a
 * fleet administrator. One rule for the approvals list, the answer, and the personal feed, so a
 * notification never calls somebody to an approval the list would not show them.
 */
export function mayAnswerApproval(ownerId: string, reader: ApprovalReader): boolean {
  return ownerId === reader.id || reader.canManage;
}

/**
 * The refusal of an answer that grants a permission, or null. ⚠ SUCH AN ANSWER IS A PERSON'S, ON THE PAGE: not a key's, nor a
 * notification button's or a link's (`via`). FAIL CLOSED: only a caller that says it is a person gives one, so a new way of deciding
 * is refused here until it is meant to be allowed.
 */
export function grantRefused(by: { person?: boolean; via?: unknown }): AppException | null {
  if (by.person === true && by.via === undefined) return null;
  return new AppException(
    "APPROVAL_GRANT_NEEDS_PERSON",
    "This answer grants a permission to a session, so only a person signed in to the web app chooses it, on the run's page",
    403,
  );
}

/** The refusal to continue a run that has not ended. One that still waits for its start approval is refused for this too, whoever asks. */
export function runNotFinished(status: string): AppException {
  return new AppException("RUN_NOT_FINISHED", "Only a run that has ended can be continued", 409, { status });
}

/**
 * A run a team member started on a workflow shared with them. In a personal scope only its owner
 * starts a run, apart from a member through a share (`team-access.ts`); schedules and webhooks start
 * none (`startedById` null). ⚠ That member never answers the run's approvals, named or not, on the
 * page or from a notification.
 */
export function startedThroughShare(run: { ownerId: string; startedById: string | null; organizationId: string }): boolean {
  return run.organizationId.startsWith("personal:") && run.startedById !== null && run.startedById !== run.ownerId;
}
