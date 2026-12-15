/**
 * Whether the AI CLIs on a host have the hooks pdmux relies on, as the agent reported it
 * (`hookState` in a heartbeat, docs/AUTOMATION.md section 2.2).
 *
 * Pure judgement, so the host screen, the hosts table, the home list and MCP all read the
 * same thing. A host whose agent never said is unknown, which is not the same answer as
 * "not installed": nobody has looked.
 */

/** What a person runs on the host to add the hooks (or the events a newer CLI knows). */
export const HOOK_INSTALL_COMMAND = 'pdmux-agent hooks install';

export type HookKind = 'installed' | 'partial' | 'absent' | 'unknown';

const KINDS: readonly HookKind[] = ['installed', 'partial', 'absent', 'unknown'];

/**
 * A reported state as one of the four. ⚠ The wire value is an open string, so a state a
 * newer agent adds is `unknown` here, never a crash and never "absent".
 */
export function hookKind(state: unknown): HookKind {
	return typeof state === 'string' && (KINDS as readonly string[]).includes(state) ? (state as HookKind) : 'unknown';
}

export interface HookReading {
	id: string;
	kind: HookKind;
	/** Events found and expected; null where the agent had nothing to count. */
	found: number | null;
	expected: number | null;
	/** The CLI's version, or null when no CLI answered on the host. */
	version: string | null;
	/** Whether the CLI is on the host: it reported a version, or the host's installed list names it. */
	cliFound: boolean;
	/** For `partial`, the events the agent named missing; null when it named none. */
	missing: string[] | null;
}

/** Event names as the agent sent them: strings, once each, bounded as the contract bounds them. */
function eventNames(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const names: string[] = [];
	for (const name of value) {
		if (names.length >= 64) break;
		if (typeof name === 'string' && name.length > 0 && name.length <= 64 && !names.includes(name)) names.push(name);
	}
	return names;
}

function count(value: unknown): number | null {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * The programs of a host's hook state, or null when the agent never said (older, or its
 * first reading has not arrived). `installedIds` is the host's installed CLIs (`aiPrograms`),
 * null when that is not known either.
 */
export function hookReadings(hookState: unknown, installedIds: readonly string[] | null): HookReading[] | null {
	if (!hookState || typeof hookState !== 'object') return null;
	const programs = (hookState as { programs?: unknown }).programs;
	if (!Array.isArray(programs)) return [];
	const readings: HookReading[] = [];
	for (const program of programs) {
		if (!program || typeof program !== 'object') continue;
		const entry = program as Record<string, unknown>;
		if (typeof entry.id !== 'string' || !entry.id || readings.some((reading) => reading.id === entry.id)) continue;
		const version = typeof entry.version === 'string' && entry.version ? entry.version : null;
		readings.push({
			id: entry.id,
			kind: hookKind(entry.state),
			found: count(entry.found),
			expected: count(entry.expected),
			version,
			cliFound: version !== null || (installedIds?.includes(entry.id) ?? false),
			missing: eventNames(entry.missing),
		});
	}
	return readings;
}

/**
 * The programs a person has something to do about: hooks partial or absent for a CLI that
 * is on the host. A program whose CLI is not there is not behind, and `unknown` is not a
 * reason to ask anyone to act.
 */
export function hooksBehind(readings: readonly HookReading[] | null): HookReading[] {
	return (readings ?? []).filter((reading) => reading.cliFound && (reading.kind === 'partial' || reading.kind === 'absent'));
}

/** The one reading a single chip names: absent before partial, then the order reported. */
export function worstHookReading(behind: readonly HookReading[]): HookReading | null {
	return behind.find((reading) => reading.kind === 'absent') ?? behind[0] ?? null;
}
