import type { WorkflowDefinition } from "@pdmux/core";

/** Only the explicit upgrade button transfers a draft. Never autosave a workflow to persistent storage. */
interface Transfer {
  user: string;
  workflow: string;
  version: number;
  draft: WorkflowDefinition;
}

const key = "pdmux.workflow.upgrade";

export function keepDraft(transfer: Transfer): boolean {
  try {
    sessionStorage.setItem(key, JSON.stringify(transfer));
    return true;
  } catch {
    return false;
  }
}

/** A changed revision must never acquire an older draft as its next save. */
export function takeDraft(user: string, workflow: string): Transfer | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    sessionStorage.removeItem(key);
    const item: Transfer = JSON.parse(raw);
    if (item.user !== user || item.workflow !== workflow || !Number.isInteger(item.version)) return null;
    const draft = item.draft;
    if (typeof draft.name !== "string" || !Array.isArray(draft.nodes) || !Array.isArray(draft.edges) || !Array.isArray(draft.inputs)) return null;
    return item;
  } catch {
    return null;
  }
}
