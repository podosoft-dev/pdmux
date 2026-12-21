import { APPROVAL_GATE_NOTE } from "@pdmux/mcp";

import type { ApiKeyIdentity } from "../auth/api-keys";
import { AppException } from "../common/app-exception";

/**
 * Whether a personal API key may answer workflow approvals, and the refusals when it may not.
 *
 * ⚠ ONE PLACE DECIDES, TWO DOORS ASK IT. The same key reaches MCP (`podokit-key-identity.ts`,
 * then `fleet-gateway.ts`) and the REST API (`workflow.http.ts`). A rule each door kept for
 * itself drifted once already: a write-tier key without the scope was refused over MCP and
 * answered over REST.
 */

/**
 * The scope that lets a key answer workflow approvals. Only a server administrator can give it
 * (`adminOnly`), and it counts only while the key's person still is one.
 */
export const WORKFLOW_APPROVE_SCOPE = "workflow:approve";

/**
 * ⚠ THE SCOPE IS NOT ENOUGH: ITS GIVER MUST STILL BE A SERVER ADMINISTRATOR. PodoKit refuses
 * the scope to anyone else when the key is made, but the key outlives that moment, and a
 * verified key carries its stored scopes without the role. So the role is read again on every
 * call: a key of somebody who has since been demoted stops deciding at once, and decides again
 * if they are made an administrator again.
 */
export async function keyMayApprove(key: Pick<ApiKeyIdentity, "userId" | "scopes">, isServerAdmin: (userId: string) => Promise<boolean>): Promise<boolean> {
  if (!key.scopes.includes(WORKFLOW_APPROVE_SCOPE)) return false;
  return isServerAdmin(key.userId);
}

/**
 * The refusals of somebody who would go past an approval they may not answer. Each leaves an audit row at both doors: who keeps
 * trying to get past a gate is what an operator looks for. The last two are the service's, for anybody (`WorkflowsService.pastApproval`,
 * `WorkflowsService.continuable`). Its refusal of an edit (`EDIT_NEEDS_APPROVER`) is none of them: a door lets no key that far with such
 * an edit (`assertRunEditKeepsGate`, `APPROVAL_NEEDS_PERSON`), and that refusal leaves the row.
 */
export const GATE_REFUSALS: ReadonlySet<string> = new Set(["APPROVAL_NEEDS_PERSON", "APPROVAL_KEY_NOT_ALLOWED", "SKIP_NEEDS_APPROVER", "CONTINUE_NEEDS_APPROVER"]);

/** A key that may not approve, refused the same way whichever door it came through. */
export function approvalKeyNotAllowed(): AppException {
  return new AppException("APPROVAL_KEY_NOT_ALLOWED", `This key is not allowed to decide approvals. ${APPROVAL_GATE_NOTE}`, 403);
}

/** Why turning a workflow on needs the approval right, told with every refusal and every workflow saved turned off. */
export const ENABLE_NOTE =
  "Turning a workflow on lets its schedule or webhook start runs with nobody there, so a key needs the workflow:approve scope a server " +
  "administrator gave. Without it, a workflow is saved turned off: tell the person to turn it on from the workflows page. Turning one off needs no scope.";

/** A key without the approval right turning a workflow on (or importing one turned on), refused the same way at both doors. */
export function enableKeyNotAllowed(): AppException {
  return new AppException("APPROVAL_KEY_NOT_ALLOWED", `This key may not turn a workflow on. ${ENABLE_NOTE}`, 403);
}

/**
 * ⚠ SKIPPING AN APPROVAL IS DECIDING IT: one that timed out stops the run, and passing over it
 * lets the run on. No key does it, allowed to approve or not; a person skips it on the page.
 */
export function approvalSkipNeedsPerson(nodeId: string): AppException {
  return new AppException("APPROVAL_NEEDS_PERSON", `Skipping the approval ${nodeId} would decide it. ${APPROVAL_GATE_NOTE}`, 403, { approval: nodeId });
}

/** The branch named in a skipped step's place goes around an approval the step may have led to: refused to a key that may not decide approvals. */
export function branchSkipNeedsPerson(nodeId: string, branch: string, approvalId: string): AppException {
  return new AppException("APPROVAL_NEEDS_PERSON", `Skipping ${nodeId} by its branch ${branch} would go around the approval ${approvalId}. ${APPROVAL_GATE_NOTE}`, 403, { approval: approvalId });
}

/** A repeat group is skipped whole, the approval in it unanswered: refused to a key that may not decide approvals. */
export function groupSkipNeedsPerson(groupId: string, approvalId: string): AppException {
  return new AppException("APPROVAL_NEEDS_PERSON", `Skipping the group ${groupId} would pass over the approval ${approvalId} in it. ${APPROVAL_GATE_NOTE}`, 403, { approval: approvalId });
}
