import { AppException } from "../common/app-exception";
import { keyNow, type KeysNow } from "../key-permissions/key-now";
import type { KeyPermissionsService } from "../key-permissions/key-permissions.service";
import type { WorkflowRun } from "./workflow.entity";

/**
 * Whether the key that asked for a run of one node may still have the AI asked, looked at when that is about to happen: such a run
 * can wait in the queue, for a drain or for a place on its host, longer than its permission lasts.
 */

export interface NodeRunKeys extends KeysNow {
  permissions: Pick<KeyPermissionsService, "require">;
}

/** Why the AI is not asked, as the run says it; null to go on. */
export interface NodeRunKeyRefusal {
  code: "KEY_GONE" | "KEY_PERMISSION_GONE";
  message: string;
}

/**
 * ⚠ THE CHECK THE DOORS MAKE (`KeyPermissionsService.require`): taken back, run out, or given by somebody who is no administrator any
 * more. The key itself no request verifies here, so it is read too. What cannot be read throws, and nothing is asked meanwhile.
 */
export async function nodeRunKeyRefusal(run: Pick<WorkflowRun, "id" | "startedViaKeyId" | "startedById">, { permissions, ...keys }: NodeRunKeys): Promise<NodeRunKeyRefusal | null> {
  const key = run.startedViaKeyId === null ? null : await keyNow(run.startedViaKeyId, run.startedById, keys);
  if (!key) {
    return { code: "KEY_GONE", message: "The API key that asked for this was deleted, turned off or has run out, so the AI was not asked" };
  }
  try {
    await permissions.require(key, "runs:override", {
      code: "KEY_PERMISSION_GONE", message: "The API key that asked for this may no longer run one node by itself, so the AI was not asked", status: 403, about: { type: "workflow-run", id: run.id },
    });
    return null;
  } catch (error: unknown) {
    if (error instanceof AppException && error.code === "KEY_PERMISSION_GONE") return { code: "KEY_PERMISSION_GONE", message: error.message };
    throw error;
  }
}
