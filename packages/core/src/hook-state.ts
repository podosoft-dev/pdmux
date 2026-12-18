/**
 * Whether the AI CLIs on a host have the hooks pdmux relies on, as the agent reported it
 * (`hookState` in a heartbeat, docs/AUTOMATION.md section 2.2).
 *
 * Pure judgement, so the host screen, the hosts table, the home list and MCP all read the
 * same thing. A host whose agent never said is unknown, which is not the same answer as
 * "not installed": nobody has looked.
 */

/** The first agent that installs hooks itself and reports who did and why not. */
export const HOOK_AUTO_AGENT_VERSION = '0.1.51';

/** The oldest Claude Code the agent installs hooks for by itself (a skills folder with hooks in it). */
export const HOOK_AUTO_CLAUDE_VERSION = '2.1.157';

/** For `old-cli`, per program: the first version the agent installs hooks for, and the program's own command that updates it. */
const TOO_OLD: Readonly<Record<string, { minimum: string; command: string }>> = {
	claude: { minimum: HOOK_AUTO_CLAUDE_VERSION, command: 'claude update' },
	opencode: { minimum: '1.18.29', command: 'opencode upgrade' },
};

/**
 * What a reported path or account name must never hold: control characters (a newline ends the command a person
 * pastes) and the invisible format characters (a direction override can make a command read as another one).
 */
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * What a path in a command must never hold, whatever shell it is pasted into: inside single quotes fish reads `\'` as a
 * quote, so `/x\';cmd;#` runs `cmd`, and csh and tcsh expand `!` there. Such a path gets the line that finds the agent.
 * The agent sends no such path either (`HookBinOK`).
 */
const QUOTE_BREAKING = /[\\!]/;

/** A path that needs no quoting: nothing a shell reads as more than a name. */
const PLAIN_PATH = /^\/[A-Za-z0-9._/+@-]+$/;

/**
 * The agent's own file as an absolute path that can be put in a command, or null. Spaces, quotes and other
 * characters a POSIX shell reads are allowed, because the command quotes the path (`shellQuote`); control and format
 * characters are not, nor a backslash or `!` (`QUOTE_BREAKING`), nor anything but an absolute POSIX path. The contract
 * bounds the length.
 */
export function hookBinary(bin: unknown): string | null {
	return typeof bin === 'string' && bin.length > 1 && bin.length <= 256 && bin.startsWith('/') && !UNSAFE_TEXT.test(bin) && !QUOTE_BREAKING.test(bin)
		? bin
		: null;
}

/** The account the agent runs as, as text that may be shown, or null. Shown only, never put in a command. */
export function hookAccount(user: unknown): string | null {
	return typeof user === 'string' && user.length > 0 && user.length <= 64 && !UNSAFE_TEXT.test(user) && user.trim() === user ? user : null;
}

/**
 * One word for a POSIX shell (sh, bash, zsh): single quotes, with a quote inside written as `'\''`. Inside single
 * quotes a shell reads nothing, so a space, `$`, a backtick or `;` stays part of the path.
 */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * When the path is not known (an agent older than the field, a value that is not a path, a reader who may not see
 * it): find the agent that runs on this host and run that file. `ps` lists the running `… run` command of the
 * installed agent (`pdmux-agent`) and of the desktop app's own (`pdmux-link-…`), and `sed` keeps the path before
 * ` run`, spaces and all. Measured on macOS 2026-12-17 (the desktop app's agent) and on Linux (procps): piped, both
 * `ps` print the whole command line. When none runs, the shell stops with the message and runs nothing.
 *
 * ⚠ ONLY THE PASTING ACCOUNT'S OWN AGENT. Any local user can start a process named `…/pdmux-agent run`, so a line is
 * kept only when its first column, the process's user id, is `id -u`. The hooks live in the agent's account, and the
 * card tells a person to run the line as that account, so an agent of another account is never the one wanted. `uid`
 * and one `-o` per column are what procps and the BSD `ps` of macOS both take (`-o uid=,command=` would make the BSD
 * one read `,command=` as the first column's header).
 */
export const HOOK_FINDER = `BIN=$(ps -ax -o uid= -o command= | grep -E "^ *$(id -u) +.*[p]dmux-(agent|link)[^ ]* run" | head -1 | sed -E 's/^ *[0-9]+ +//; s/ run( .*)?$//'); "\${BIN:?pdmux agent is not running}"`;

/**
 * The command a person runs ON a Mac or Linux host, in a POSIX shell. `bin` is the file the service runs, checked
 * again here because this string ends up in a shell: a plain path as it is, any other path in single quotes, and
 * without a usable one the line that finds the running agent. Never the bare program name: no install puts it on a
 * Mac's PATH. A Windows host gets no command at all (`hookNote`).
 */
export function hookCommandLine(bin: unknown, verb: 'install' | 'uninstall', provider?: 'codex'): string {
	const path = hookBinary(bin);
	const file = path === null ? HOOK_FINDER : PLAIN_PATH.test(path) ? path : shellQuote(path);
	return `${file} hooks ${verb}${provider ? ` --provider ${provider}` : ''}`;
}

/** What a person runs on the host to add the hooks (or the events a newer CLI knows). */
export function hookInstallCommand(bin?: unknown): string {
	return hookCommandLine(bin, 'install');
}

/** Dotted numbers compared by part; null when either is not a version. */
export function versionAtLeast(version: string | null | undefined, minimum: string): boolean | null {
	const parse = (value: string | null | undefined): number[] | null => {
		const match = typeof value === 'string' ? /^v?(\d+(?:\.\d+){0,3})/.exec(value) : null;
		return match?.[1] ? match[1].split('.').map(Number) : null;
	};
	const have = parse(version);
	const need = parse(minimum);
	if (!have || !need) return null;
	for (let i = 0; i < Math.max(have.length, need.length); i += 1) {
		const diff = (have[i] ?? 0) - (need[i] ?? 0);
		if (diff !== 0) return diff > 0;
	}
	return true;
}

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
	/** Who put the hooks there; null from an agent that does not say (or says a word this does not know). */
	by: 'agent' | 'person' | 'both' | null;
	/** When the agent wrote its hooks (unix seconds). */
	at: number | null;
	/**
	 * Why the agent did not install or repair them, as a code of plain characters; null when none.
	 * ⚠ DATA FROM A HOST: it only ever selects one of this file's sentences, and a code that is
	 * not known selects the general one. It is never printed.
	 */
	reason: string | null;
	/** When a hook of this CLI last ran (unix seconds). */
	seenAt: number | null;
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

const BYS: readonly string[] = ['agent', 'person', 'both'];
const REASON = /^[a-z0-9-]{1,24}$/;

function seconds(value: unknown): number | null {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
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
			by: typeof entry.by === 'string' && BYS.includes(entry.by) ? (entry.by as HookReading['by']) : null,
			at: seconds(entry.at),
			reason: typeof entry.reason === 'string' && REASON.test(entry.reason) ? entry.reason : null,
			seenAt: seconds(entry.seenAt),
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

/** The `bin` of a reported hook state, as a safe path or null. */
export function hookStateBinary(hookState: unknown): string | null {
	return hookState && typeof hookState === 'object' ? hookBinary((hookState as { bin?: unknown }).bin) : null;
}

/** The `user` of a reported hook state: the account the agent runs as, or null. */
export function hookStateAccount(hookState: unknown): string | null {
	return hookState && typeof hookState === 'object' ? hookAccount((hookState as { user?: unknown }).user) : null;
}

/** Which sentence a program's card row says. The words live in the catalogues; this is only the choice. */
export type HookNoteId =
	| 'by-agent'
	| 'by-person'
	| 'both'
	| 'pending'
	| 'off-host'
	| 'off-account'
	| 'off-org'
	| 'disabled'
	| 'hooks-disabled'
	| 'edited'
	| 'symlink'
	| 'read-only'
	| 'unparseable'
	| 'managed'
	| 'unsafe'
	| 'taken'
	| 'old-cli'
	| 'failed'
	| 'codex-needs-trust'
	| 'codex-no-signal'
	| 'no-signal'
	| 'codex-shared'
	| 'windows'
	| 'old-agent'
	| 'other'
	| 'not-checked';

export interface HookNote {
	id: HookNoteId;
	/** Whose hooks they are, for a sentence that names the program. */
	program: string;
	/** The one command a person can copy and run on the host; null where there is nothing to run. */
	command: string | null;
	/** Whether somebody has something to do, which is when a list shows a chip. Off for a choice made on purpose. */
	needsPerson: boolean;
	/** Installed by the agent and no hook has run yet: sessions that were already open do not know them. */
	noSignal: boolean;
	/**
	 * Installed, but the host said their signals reach no session (reason `no-signal`): the screen is read instead.
	 * The state's word is not "installed" then. It clears when the agent hears a hook of the CLI in a session again.
	 */
	unheard: boolean;
	/** For `old-agent` the answer is the update button, not a command. */
	updateAgent: boolean;
	at: number | null;
	version: string | null;
	/** The version a sentence asks for (`old-cli`, `old-agent`). */
	minimum: string | null;
}

export interface HookNoteContext {
	/** The agent's reported file (`hookState.bin`), checked again here. */
	bin?: unknown;
	/** The host's agent version; null when it never said. */
	agentVersion?: string | null;
	/** Whether any program of the report carries a field only a 0.1.51 agent sends. */
	newFields?: boolean;
	/** The host's OS as its agent said it (`darwin`, `linux`, `windows`); null when not known. */
	os?: string | null;
}

/** Reasons nobody has to act on: somebody chose it. */
const CHOSEN = new Set(['off-host', 'off-account', 'off-org', 'removed', 'disabled', 'hooks-disabled']);

const WITH_INSTALL = new Set(['edited', 'symlink', 'failed']);

const WAITING = new Set(['read-only', 'unparseable', 'managed', 'unsafe', 'taken']);

/** Whether the agent that sent this report installs hooks itself (the version, else the fields it sends). */
function sendsHookNotes(context: HookNoteContext, reading: HookReading): boolean {
	const known = versionAtLeast(context.agentVersion ?? null, HOOK_AUTO_AGENT_VERSION);
	if (known !== null) return known;
	return Boolean(context.newFields || reading.by || reading.at || reading.reason || reading.seenAt || hookBinary(context.bin));
}

/** Whether any program of a hook state carries a field only an agent that installs hooks sends. */
export function hookStateHasNewFields(hookState: unknown): boolean {
	if (!hookState || typeof hookState !== 'object') return false;
	if (hookStateBinary(hookState)) return true;
	return (hookReadings(hookState, null) ?? []).some((reading) => reading.by || reading.at || reading.reason || reading.seenAt);
}

function note(id: HookNoteId, reading: HookReading, extra: Partial<HookNote> = {}): HookNote {
	return {
		id,
		program: reading.id,
		command: null,
		needsPerson: false,
		noSignal: false,
		unheard: false,
		updateAgent: false,
		at: reading.at,
		version: reading.version,
		minimum: null,
		...extra,
	};
}

/**
 * THE sentence for one program of a host, and the one command that goes with it. Pure, so the
 * host screen, the chips and MCP say the same thing.
 *
 * ⚠ ORDER: a reason the agent gave wins over what the files say, because the files cannot say
 * "somebody turned it off". An unknown reason is the general sentence, never a guess, and an
 * agent that sends none of the new fields (older than 0.1.51) is told to update first.
 */
export function hookNote(reading: HookReading, context: HookNoteContext = {}): HookNote {
	const judged = judgeNote(reading, context);
	// ⚠ NO COMMAND ON WINDOWS. `hooks install` runs there, but the hooks it writes call the agent through a POSIX shell
	// and the agent installs none by itself on Windows for that reason. Nobody has seen them run there, so the card
	// gives no command to paste and no update that would install them; it says so instead.
	if (context.os === 'windows' && (judged.command !== null || judged.updateAgent)) return note('windows', reading);
	return judged;
}

function judgeNote(reading: HookReading, context: HookNoteContext): HookNote {
	const command = (verb: 'install' | 'uninstall', provider?: 'codex'): string => hookCommandLine(context.bin, verb, provider);
	const codex = reading.id === 'codex';
	const behind = reading.kind === 'absent' || reading.kind === 'partial';
	if (reading.kind === 'unknown') return note('not-checked', reading);
	if (!sendsHookNotes(context, reading)) {
		if (!behind) return note('by-person', reading);
		return note('old-agent', reading, { needsPerson: reading.cliFound, updateAgent: true, minimum: HOOK_AUTO_AGENT_VERSION });
	}
	const reason = reading.reason;
	// Installed and running, but no signal reaches a session: the agent reads that CLI's turns from the screen. Nothing
	// for a person to do, so no chip and no command. Codex 0.178.0 runs every session's hooks from one shared process.
	if (reason === 'no-signal' && !behind) return note(codex ? 'codex-shared' : 'no-signal', reading, { unheard: true });
	if (reason && (behind || CHOSEN.has(reason))) {
		if (reason === 'removed') return note('off-account', reading, { command: command('install') });
		if (CHOSEN.has(reason)) return note(reason as HookNoteId, reading);
		if (WITH_INSTALL.has(reason)) return note(reason as HookNoteId, reading, { needsPerson: true, command: command('install') });
		if (WAITING.has(reason)) return note(reason as HookNoteId, reading, { needsPerson: true });
		if (reason === 'old-cli' && Object.hasOwn(TOO_OLD, reading.id)) return note('old-cli', reading, { needsPerson: true, ...TOO_OLD[reading.id] });
		if (reason === 'needs-trust' && codex) {
			return note('codex-needs-trust', reading, { needsPerson: true, command: command('install', 'codex') });
		}
		// The agent does it by itself: it has not got to it yet, or the program has not run here.
		if (reason === 'pending') return note('pending', reading);
		// Anything else is the general sentence: the agent did not install, and the way to learn why is to run it.
		return note('other', reading, { needsPerson: true, command: command('install') });
	}
	if (codex) {
		if (behind) return note('codex-needs-trust', reading, { needsPerson: true, command: command('install', 'codex') });
		return reading.seenAt ? note('by-person', reading) : note('codex-no-signal', reading, { needsPerson: true });
	}
	// ⚠ NO REASON IS NOT A PROMISE: an agent that installs none by itself (Windows) gives none, and nobody has to act.
	if (behind) return note('other', reading, { command: command('install') });
	const noSignal = !reading.seenAt && reading.by !== null && reading.by !== 'person';
	if (reading.by === 'agent') return note('by-agent', reading, { command: command('uninstall'), noSignal });
	if (reading.by === 'both') return note('both', reading, { command: command('uninstall'), noSignal });
	return note('by-person', reading);
}
