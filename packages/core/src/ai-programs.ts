/**
 * Which AI CLIs a host has installed, as its agent reported them.
 *
 * The agent looks them up on the PATH of the user's login shell at start and hourly
 * (`aiPrograms` in hello and heartbeat). A host whose agent never said is unknown,
 * which is not the same answer as "none".
 */

/** The AI CLIs the agent ships profiles for, in the order a screen lists them. */
export const AI_PROGRAM_IDS = ['claude', 'codex', 'opencode', 'gemini'] as const;

interface AiProgramsInput {
	programs?: unknown;
}

/**
 * The ids of the AI CLIs a host reported installed, or null when it never said —
 * an agent too old to look, or one whose first look has not arrived. An empty list
 * is an answer: it looked and found none.
 */
export function installedPrograms(aiPrograms: unknown): string[] | null {
	if (!aiPrograms || typeof aiPrograms !== 'object') return null;
	const programs = (aiPrograms as AiProgramsInput).programs;
	if (!Array.isArray(programs)) return [];
	const ids: string[] = [];
	for (const program of programs) {
		const id = program && typeof program === 'object' ? (program as { id?: unknown }).id : null;
		if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
	}
	return ids;
}
