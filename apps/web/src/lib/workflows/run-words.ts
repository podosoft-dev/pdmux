/**
 * What the new-workflow dialog says about an issue template and each way it can run. The three
 * definitions differ (one pushes and opens a pull request, two never push; one asks before the push,
 * two before the start), so each template has words of its own for each choice, and nothing in them
 * is shared that is true of only one: [TC-PDWEB-396] holds every sentence to facts of the definition
 * the choice makes.
 */
import type { Messages } from "#lib/i18n/messages.js";
import { TEMPLATE_QUESTIONS, type TemplateRuns, type WorkflowTemplateId } from "./templates";

export type IssueTemplateId = Extract<WorkflowTemplateId, "issueEndToEnd" | "githubIssues" | "jiraIssues">;

type Workflows = Messages["workflows"];

/** Whether a template asks how it runs, and so has words for each way. One that delivers or releases runs one way only. */
export function isIssueTemplate(id: WorkflowTemplateId): id is IssueTemplateId {
  const questions = TEMPLATE_QUESTIONS[id];
  return questions !== undefined && questions.delivery === undefined && questions.release === undefined;
}

export interface RunWords {
  /** The line at the top of the questions. */
  description: string;
  /** In the choice: what runs by itself, where a person is asked and what is left for one at the end. */
  what: string;
  /** In the choice, under that: the risk that is real for this definition. */
  risk: string;
  /** Behind the info button: what becomes of an issue a run left open. */
  again: string;
  /** Beside Create while a run without a person has neither a label nor an author. */
  needsFilter: string;
}

export function runWords(copy: Workflows, id: IssueTemplateId, runs: TemplateRuns): RunWords {
  const words = copy.gallery;
  return {
    // One line whatever the choice: a line that followed the choice moved the choices under the pointer.
    description: copy.templates[id].description,
    ...words.how[id][runs],
    needsFilter: words.needsFilter[TEMPLATE_QUESTIONS[id]?.tracker ?? "github"],
  };
}
