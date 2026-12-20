/**
 * What another step may read of a step's output.
 *
 * ⚠ THE ANSWER OF A FAILED JUDGE IS ON THE STEP FOR A PERSON, AND NOWHERE ELSE. A model wrote it after reading what may be
 * an issue's text, the CLI then reported an error, and its makers say not to use such an answer. A template or a condition
 * that could read it would use it: in a command, in the branch a run takes, in a notice. So a run, a trace and a continue
 * all fill their templates from here, and a path to it names nothing.
 *
 * So are the single answers of a judge that asks several times (`votes`): one of them is not what the step came to, and those
 * that lost, or that a failure cut short, were not followed. What the step came to is its `choice` and its `reason`.
 *
 * The earlier attempts of a command (`host.exec`) are read as a judge's are, whole: what a judge's leave out is an answer nobody
 * followed, and a command gives none. Its output in an attempt is the same text as the `stdout` a step that failed for good has.
 *
 * What the engine notes on a step for itself while it runs a command or an `agent.run` is no part of what that gave (`OWN_MARKS`).
 */

type Output = Record<string, unknown>;

/**
 * The engine's own marks on an output, by the kind of step: how it waited for a command that was not finished (`retry.pending`) and
 * when its commands were sent, which are fields of the step, the job it waits for, and a command's answer before the step has looked at
 * it (`result`). A job stays there when nobody could say that it stopped, also after a person passed over the step.
 */
const OWN_MARKS: Readonly<Record<string, readonly string[]>> = { 'host.exec': ['pending', 'launchedAt', 'firstStartedAt', 'job', 'result'], 'agent.run': ['job'] };

function record(value: unknown): Output | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Output) : null;
}

/** `whole` as a template reads it: without its single answers, and its `failure` without the answer that was not used. */
function withoutAnswer(whole: Output): Output {
	const { votes: _single, ...holder } = whole;
	const failure = record(holder.failure);
	if (!failure || !('answer' in failure)) return holder;
	const { answer: _unused, ...said } = failure;
	return { ...holder, failure: said };
}

/** A step's output as the templates and conditions of other steps read it. */
export function readableOutput(nodeType: string, output: Output | null | undefined): Output {
	if (!output) return {};
	const marks = OWN_MARKS[nodeType];
	if (marks?.some((key) => key in output)) return Object.fromEntries(Object.entries(output).filter(([key]) => !marks.includes(key)));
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
