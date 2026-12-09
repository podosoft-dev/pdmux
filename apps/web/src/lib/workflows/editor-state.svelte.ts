/**
 * One open workflow being edited: the saved definition, the draft, and what
 * `parseWorkflow` says about the draft.
 *
 * Dirty is a comparison, not a flag: undoing a change by hand makes the draft equal to
 * what was saved again, and the guard then has nothing to warn about.
 */
import { parseWorkflow, type WorkflowDefinition, type WorkflowIssue } from "@pdmux/core";
import { indexIssues, type IssueIndex } from "./graph";

export class WorkflowEditor {
  saved: WorkflowDefinition;
  draft: WorkflowDefinition;
  selected = $state<string | null>(null);
  readonly issues: WorkflowIssue[];
  readonly index: IssueIndex;
  readonly dirty: boolean;

  constructor(definition: WorkflowDefinition) {
    this.saved = $state.raw(definition);
    this.draft = $state.raw(definition);
    this.issues = $derived.by(() => {
      const parsed = parseWorkflow(this.draft);
      return parsed.ok ? [] : parsed.issues;
    });
    this.index = $derived(indexIssues(this.issues));
    this.dirty = $derived(JSON.stringify(this.draft) !== JSON.stringify(this.saved));
  }

  apply(next: WorkflowDefinition): void {
    this.draft = next;
  }

  /** After a save: what the server stored is the new baseline. */
  commit(definition: WorkflowDefinition): void {
    this.saved = definition;
    this.draft = definition;
  }

  node(id: string | null): WorkflowDefinition["nodes"][number] | null {
    if (!id) return null;
    return this.draft.nodes.find((candidate) => candidate.id === id) ?? null;
  }
}
