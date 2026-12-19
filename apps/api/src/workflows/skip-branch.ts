import { skipWays, type WorkflowDefinition } from "@pdmux/core";

import { AppException } from "../common/app-exception";

/**
 * The branch a skipped step is put down with: the one the person named, or null for the step's `success` edges.
 *
 * ⚠ NEVER SILENTLY NOWHERE. A step with named branches and no `success` edge used to be passed over into nothing: the run ended
 * `succeeded`, and what the author drew after the step, a clean-up included, did not run. Now the person is asked which way.
 */
export function skipBranch(definition: WorkflowDefinition, nodeId: string, asked: string | undefined): string | null {
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return null;
  const { branches, required, approval } = skipWays(definition, node);
  if (approval !== null && (asked === undefined ? required : asked !== "success" || required)) {
    const what = approval === nodeId ? `${nodeId} is an approval` : `${nodeId} holds the approval ${approval}`;
    throw new AppException("SKIP_DECIDES_APPROVAL", `${what}, and a skip gives no answer to one. ${approval === nodeId ? "Try it again to ask the question again" : "Try again or skip the step inside it that failed"}`, 409, { nodeId, approval });
  }
  if (asked === undefined) {
    if (!required) return null;
    throw new AppException("SKIP_BRANCH_REQUIRED", `${nodeId} leads on by its branches only; say which one the run goes on by: ${branches.join(", ")}`, 409, { nodeId, branches });
  }
  if (approval === null && !branches.includes(asked)) {
    throw new AppException("SKIP_BRANCH_INVALID", `${nodeId} has no branch ${asked} to go on by${branches.length > 0 ? `; it has ${branches.join(", ")}` : ""}`, 409, { nodeId, branches });
  }
  return asked === "success" ? null : asked;
}
