/** What the gallery's templates are built with, shared by `templates.ts` and the templates that have a file of their own. */
import { ISSUE_SKIP_DEFAULT, ISSUE_TRACKER_DEFAULT_BASE_URL, WORKFLOW_SCHEMA, githubWebOrigin, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { autoLayout } from "./graph";
import type { TemplateAnswers, TemplateCoder } from "./templates";

const origin = { x: 0, y: 0 };

export function node(id: string, type: string, config: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, config, position: origin, ...extra };
}

export function build(name: string, nodes: WorkflowNode[], edges: WorkflowDefinition["edges"], rest: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return autoLayout({ schema: WORKFLOW_SCHEMA, name, inputs: [], nodes, edges, ...rest });
}

/** What the start says itself: a program, or nothing, and then it starts the AI its pick chose. */
export const namedProgram = (coder: TemplateCoder): { program?: string } => ("program" in coder ? { program: coder.program } : {});

/**
 * What the gallery's finds pass over: an issue an open run of ANY workflow of the organization
 * is about, so two queues on one repository never work on one issue at once; one this workflow
 * already ran three times; and one whose last run ended less than half an hour ago. An issue
 * still open when its run ends therefore comes back after 30 minutes, three runs in all: no
 * label keeps it out, since `issue.find` can only require labels, not leave one out.
 */
export const GALLERY_ISSUE_SKIP = { ...ISSUE_SKIP_DEFAULT, held: "any" } as const;

/**
 * Every step that waits for a turn, in a run without a person: an AI answers what the CLI asks (WORKFLOWS.md §3.6.1).
 * A question it hands to a person waits 30 minutes for an answer in the session, then the run hands over.
 */
export const AI_ANSWERS = { questions: { by: "ai", personMinutes: 30 } } as const;

/** `text` matched as itself in a pattern. */
const literally = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The web origin of the GitHub the answers' connection reaches: github.com's when they name none. */
export function githubWeb(answers: TemplateAnswers): string {
  return githubWebOrigin(answers.connectionOrigin ?? new URL(ISSUE_TRACKER_DEFAULT_BASE_URL.github).origin);
}

/**
 * The ship task's outcome: the address of a pull request of `repo` on the GitHub at `web` (an origin) and
 * nothing else on the line, so the comment that quotes it (`nodes.ship.output.value`) links only there and
 * says nothing more.
 */
export function pullRequestPattern(repo: string, web = "https://github.com"): string {
  return `^${literally(web)}/${literally(repo)}/pull/[0-9]+$`;
}
