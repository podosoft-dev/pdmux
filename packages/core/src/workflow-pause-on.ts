/**
 * The ends of a run after which a workflow switches itself off until a person has looked: the definition's
 * `pauseOn`. Nothing a run does switches it on again.
 */

export const WORKFLOW_PAUSE_ENDS = ['failed', 'cancelled', 'handed-over', 'succeeded'] as const;
export type WorkflowPauseEnd = (typeof WORKFLOW_PAUSE_ENDS)[number];

/** Reads a definition's `pauseOn`; a problem goes to `add`. Undefined when there is one. */
export function parsePauseOn(raw: unknown, add: (path: string, code: string, message: string) => void): WorkflowPauseEnd[] | undefined {
	const ends = Array.isArray(raw) ? (raw as unknown[]) : [];
	if (ends.length === 0 || new Set(ends).size !== ends.length || !ends.every((end) => (WORKFLOW_PAUSE_ENDS as readonly unknown[]).includes(end))) {
		add('pauseOn', 'FIELD_INVALID', `pauseOn lists ends of a run, each once: ${WORKFLOW_PAUSE_ENDS.join(', ')}. Leave it out to go on after every end`);
		return undefined;
	}
	return [...ends] as WorkflowPauseEnd[];
}

/** Whether a run that ends this way switches its workflow off. */
export function pausesOn(definition: { pauseOn?: readonly WorkflowPauseEnd[] }, end: string): boolean {
	return definition.pauseOn?.some((named) => named === end) ?? false;
}
