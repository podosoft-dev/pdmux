/**
 * What another step may read of a step's output.
 *
 * ⚠ THE ANSWER OF A FAILED JUDGE IS ON THE STEP FOR A PERSON, AND NOWHERE ELSE. A model wrote it after reading what may be
 * an issue's text, the CLI then reported an error, and its makers say not to use such an answer. A template or a condition
 * that could read it would use it: in a command, in the branch a run takes, in a notice. So a run, a trace and a continue
 * all fill their templates from here, and a path to it names nothing.
 */

type Output = Record<string, unknown>;

function record(value: unknown): Output | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Output) : null;
}

/** `holder` with its `failure` as a template reads it: without the answer that was not used. */
function withoutAnswer(holder: Output): Output {
	const failure = record(holder.failure);
	if (!failure || !('answer' in failure)) return holder;
	const { answer: _unused, ...said } = failure;
	return { ...holder, failure: said };
}

/** A step's output as the templates and conditions of other steps read it. */
export function readableOutput(nodeType: string, output: Output | null | undefined): Output {
	if (!output) return {};
	if (nodeType !== 'agent.judge') return output;
	const own = withoutAnswer(output);
	// `verdict`: what the engine read of the CLI's result before the step was settled by it.
	const verdict = record(own.verdict);
	return {
		...own,
		...(verdict ? { verdict: withoutAnswer(verdict) } : {}),
		...(Array.isArray(own.previousAttempts) ? { previousAttempts: own.previousAttempts.map((attempt) => (record(attempt) ? withoutAnswer(attempt as Output) : attempt)) } : {}),
	};
}
