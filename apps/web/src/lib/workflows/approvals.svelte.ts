/**
 * The approvals waiting on this person, for the shell's inbox.
 *
 * One reader per shell: the header shows the inbox in the sidebar on one screen and in the
 * dashboard's toolbar on another, and both draw this list. It reads `GET /workflows/approvals`
 * once and again whenever the fleet stream says workflows moved — no polling loop.
 */
import { getContext, setContext } from "svelte";
import { workflowsApi } from "./api";
import type { WorkflowApprovalView } from "./types";

export class WorkflowApprovals {
  items = $state<WorkflowApprovalView[]>([]);
  /** `failed` keeps the last list on screen and says it may be stale; it is not "none waiting". */
  state = $state<"loading" | "ok" | "failed">("loading");
  private stopListening: (() => void) | null = null;
  private loading = false;
  private again = false;

  constructor(private readonly events: { onWorkflowsChanged(listener: () => void): () => void }) {}

  start(): void {
    if (this.stopListening) return;
    this.stopListening = this.events.onWorkflowsChanged(() => void this.load());
    void this.load();
  }

  dispose(): void {
    this.stopListening?.();
    this.stopListening = null;
  }

  /** Coalesces: a notice that arrives while a read is in flight makes one more read, not one each. */
  async load(): Promise<void> {
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    try {
      do {
        this.again = false;
        try {
          this.items = await workflowsApi.approvals();
          this.state = "ok";
        } catch {
          this.state = "failed";
        }
      } while (this.again);
    } finally {
      this.loading = false;
    }
  }

  /** Drops an answered approval at once; the next read confirms it. */
  answered(stepId: string): void {
    this.items = this.items.filter((item) => item.stepId !== stepId);
    void this.load();
  }
}

const KEY = Symbol("pdmux.workflow-approvals");

export function provideWorkflowApprovals(approvals: WorkflowApprovals | null): void {
  setContext(KEY, approvals);
}

/** Null when this shell has no workflows to ask about (switched off, or the desktop shell). */
export function useWorkflowApprovals(): WorkflowApprovals | null {
  return getContext<WorkflowApprovals | null | undefined>(KEY) ?? null;
}
