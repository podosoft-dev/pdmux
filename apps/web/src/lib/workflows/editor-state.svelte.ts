/**
 * One open workflow being edited: the saved definition, the draft, and what
 * `parseWorkflow` says about the draft.
 *
 * Dirty is a comparison, not a flag: undoing a change by hand makes the draft equal to
 * what was saved again, and the guard then has nothing to warn about.
 */
import { agentStartIssues, parseWorkflow, runEditUpdate, type ProgramCaps, type WorkflowBlock, type WorkflowDefinition, type WorkflowIssue } from "@pdmux/core";
import { bodyOf, editorIssue, setBlock, withBody } from "./local-blocks";
import type { AiRow } from "#lib/ais/ais.js";
import type { HttpConnectionRow } from "./connections";
import { indexIssues, type IssueIndex, withAutoLayout } from "./graph";
import type { AnswersAside } from "./host-choice-form";

export class WorkflowEditor {
  saved: WorkflowDefinition;
  draft: WorkflowDefinition;
  selected = $state<string | null>(null);
  /** The scope's programs; until they load, starts are judged by the parser alone. */
  programs = $state.raw<readonly ProgramCaps[] | null>(null);
  /** The scope's HTTP connections, for `http.request`; null when they could not be read. */
  connections = $state.raw<readonly HttpConnectionRow[] | null>(null);
  /** What a judge that now chooses a host was asked before, by its id: put back when a person changes over again, until a save. */
  readonly answersAside = new Map<string, AnswersAside>();
  validationPaused = $state(false);
  readonly issues: WorkflowIssue[];
  readonly index: IssueIndex;
  readonly dirty: boolean;
  readonly expanded: WorkflowDefinition;

  /** For a step of a run under way: the steps that started, whose lines stay as they are. Null for a workflow. */
  readonly #started: ReadonlySet<string> | null;

  /** The scope's AIs and lists of them, for a step that chooses one by name; null when they could not be read. */
  ais = $state.raw<readonly AiRow[] | null>(null);

  constructor(definition: WorkflowDefinition, programs: readonly ProgramCaps[] | null = null, connections: readonly HttpConnectionRow[] | null = null, started: ReadonlySet<string> | null = null, ais: readonly AiRow[] | null = null) {
    this.#started = started;
    this.saved = $state.raw(definition);
    this.draft = $state.raw(definition);
    this.programs = programs;
    this.connections = connections;
    this.ais = ais;
    const parsed = $derived(parseWorkflow(this.draft, { expanded: this.#started !== null }));
    this.expanded = $derived(parsed.ok ? parsed.definition : this.draft);
    this.issues = $derived.by(() => {
      if (this.validationPaused) return [];
      // The same check the server makes on save, so a start it would refuse is shown first.
      const starts = this.programs ? agentStartIssues(this.expanded, this.programs) : [];
      return [...(parsed.ok ? [] : parsed.issues), ...starts];
    });
    this.index = $derived(indexIssues(this.issues.map((issue) => editorIssue(issue, this.draft) ?? issue)));
    this.dirty = $derived(JSON.stringify(this.draft) !== JSON.stringify(this.saved));
  }

  /**
   * Every change to the draft goes through here, so a workflow that arranges itself is placed again after each one,
   * whichever panel made it: placement also reads the defaults and an approval's answer order, which the canvas does not edit.
   * Of a run only a step's settings are sent, and the server makes its lines follow: the draft shows the lines it would make.
   */
  apply(next: WorkflowDefinition): void {
    this.draft = withAutoLayout(this.#started === null ? next : this.#asTheRunWould(next, this.#started));
  }

  /** ⚠ FROM THE RUN AS IT IS, NOT FROM THE DRAFT: an answer typed after the change-over has its line too. */
  #asTheRunWould(next: WorkflowDefinition, started: ReadonlySet<string>): WorkflowDefinition {
    const was = new Map(this.saved.nodes.map((node) => [node.id, node] as const));
    const changed = next.nodes.filter((node) => was.get(node.id) !== node);
    return { ...next, edges: changed.reduce((run, node) => runEditUpdate(run, node, started), this.saved).edges };
  }

  /** After a save: what the server stored is the new baseline. */
  commit(definition: WorkflowDefinition): void {
    this.saved = definition;
    this.draft = definition;
    this.answersAside.clear();
  }

  node(id: string | null): WorkflowDefinition["nodes"][number] | null {
    if (!id) return null;
    return this.draft.nodes.find((candidate) => candidate.id === id) ?? null;
  }
}

/** The node form and canvas always work on the graph in view. Only the whole document can be saved. */
export type GraphEditor = Pick<WorkflowEditor, "draft" | "saved" | "index" | "answersAside" | "programs" | "connections" | "ais" | "apply" | "node" | "dirty">;

export function blockEditor(editor: WorkflowEditor, block: WorkflowBlock, answersAside: Map<string, AnswersAside>): GraphEditor {
  const draft = bodyOf(block, editor.draft);
  return {
    draft,
    saved: bodyOf(editor.saved.blocks?.find((one) => one.id === block.id) ?? block, editor.saved),
    answersAside,
    get programs() { return editor.programs; },
    set programs(next) { editor.programs = next; },
    connections: editor.connections,
    ais: editor.ais,
    dirty: editor.dirty,
    index: indexIssues(editor.issues.flatMap((issue) => editorIssue(issue, editor.draft, block) ?? [])),
    node: (id) => draft.nodes.find((one) => one.id === id) ?? null,
    apply: (next) => editor.apply(setBlock(editor.draft, withBody(block, next))),
  };
}
