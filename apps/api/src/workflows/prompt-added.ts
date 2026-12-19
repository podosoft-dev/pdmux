import { readQuestions, TASK_TYPE, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";

/**
 * The most a command may be for the CLI's question to show all of it, in a terminal of 80 × 24:
 * the dialog's own lines (rule, title, two fences, the question, four rows, one of them wrapped,
 * the footer) leave about 11 lines, and the gutter takes 3 of 80 columns; a line that wraps
 * takes two. pdmux's refusal of a command shown in part (`PARTIAL_WORDS`) and the lines it adds
 * to a prompt (`PROMPT_ADDED`) both say these numbers, from here.
 */
export const COMMAND_FITS = { lines: 10, characters: 70 } as const;

/**
 * The most a Write and an Edit may be for their question to show all of it, in the same terminal. Measured with
 * Claude Code 2.1.353 at 80 × 24 on 2026-12-19: a Write of 12 lines shows whole; an Edit draws up to three lines
 * that stay on each side of the change, and 13 lines in all did not.
 */
export const FILE_FITS = { lines: 10, changed: 6 } as const;

/**
 * How to keep a command checkable: what the refusal advises and what a prompt answered by an AI is told first.
 * ⚠ THE FILE IT SENDS THE CLI TO HAS A SIZE OF ITS OWN: told only to write the script first, a CLI wrote it whole, and
 * that Write was refused in turn (`partialRefusal`). One line, and with the refusal's first sentence within what a
 * decision's record keeps (`QUESTION_MAX`).
 */
export const COMMAND_ADVICE = `Keep each command within ${COMMAND_FITS.lines} lines of at most ${COMMAND_FITS.characters} characters; write a longer script into a file inside the working folder first (Write at most ${FILE_FITS.lines} such lines, then Edit in at most ${FILE_FITS.changed} at a time), then run it, one command at a time.`;

/**
 * What pdmux adds after the person's own text of a prompt whose questions an AI answers: a
 * command longer than its question shows cannot be checked, and is refused (`PARTIAL_WORDS`).
 * Said before the work, so the CLI does not write one. The person's text is sent as written,
 * and these lines after it; the step's output keeps them (`added`) for the run page.
 */
export const PROMPT_ADDED = `pdmux adds: an AI answers the questions you ask while you work on this, and it can check a command only when its question shows all of it. ${COMMAND_ADVICE}`;

const WAIT_TYPE = "agent.wait";

/**
 * The lines pdmux adds to the prompt `node` sends, or null: an `agent.task` whose questions an
 * AI answers, and an `agent.prompt` that an `agent.wait` answered by an AI follows on success.
 * A prompt whose questions a person answers is sent as it is.
 */
export function promptAdded(definition: Pick<WorkflowDefinition, "nodes" | "edges">, node: WorkflowNode): string | null {
  if (node.type === TASK_TYPE) return readQuestions(node.config) ? PROMPT_ADDED : null;
  if (node.type !== "agent.prompt") return null;
  const answered = definition.edges.some((edge) => {
    if (edge.from !== node.id || edge.when !== "success") return false;
    const next = definition.nodes.find((candidate) => candidate.id === edge.to);
    return next?.type === WAIT_TYPE && readQuestions(next.config) !== null;
  });
  return answered ? PROMPT_ADDED : null;
}

/** The text sent: the person's own, then pdmux's added lines after a blank line. */
export function withAdded(text: string, added: string | null): string {
  return added ? `${text}\n\n${added}` : text;
}
