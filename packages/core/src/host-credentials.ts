/**
 * Host credentials: values pdmux keeps encrypted and hands to the hosts they are assigned to.
 *
 * One validator for the settings form and the server, one function that works out which hosts a
 * credential reaches, and the shapes the API answers with. A stored value is in none of them:
 * it goes in with a create or an edit and is never answered again.
 */

export const HOST_CREDENTIAL_KINDS = ['env', 'file', 'login'] as const;
export type HostCredentialKind = (typeof HOST_CREDENTIAL_KINDS)[number];

/**
 * The sign-in commands a `login` credential may feed. The command and its arguments are the server's;
 * a person only picks one. Two entries of the same `cli` replace each other's sign-in on a host.
 */
export const HOST_CREDENTIAL_LOGINS = {
	'codex-api-key': { cli: 'codex' },
	'codex-access-token': { cli: 'codex' },
	'gh-token': { cli: 'gh' },
} as const;
export type HostCredentialLogin = keyof typeof HOST_CREDENTIAL_LOGINS;

export const HOST_CREDENTIAL_LIMITS = {
	/** Credentials in one scope. */
	credentials: 32,
	/** Credentials on one host, counting those still being withdrawn from it. */
	perHost: 16,
	/** Tags and hosts one credential is assigned to. */
	targets: 16,
	/** UTF-8 bytes. */
	valueBytes: 16 * 1024,
	/** Characters without the white space around them: masking a shorter value would blot out other text. */
	valueChars: 8,
	path: 255,
	tag: 32,
} as const;

/** The name is also the file's name when a `file` credential gives no path. */
export const HOST_CREDENTIAL_NAME_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
export const HOST_CREDENTIAL_ENV_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Variables that decide which program runs or how the agent works. */
const REFUSED_ENV = new Set(['PATH', 'HOME', 'SHELL', 'BASH_ENV', 'NODE_OPTIONS']);
const REFUSED_ENV_PREFIXES = ['LD_', 'DYLD_', 'PDMUX_', 'GIT_'];
/** The agent's own settings and state, below the home folder. */
const REFUSED_FOLDERS = ['.config/pdmux', '.local/state/pdmux'];
/** Characters that make a path read as something else: controls, separators and every format character. */
const UNSAFE_IN_PATH = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\\]/u;

/** Where a credential goes: every host with a tag, or one host. */
export type HostCredentialTarget = { tag: string } | { hostId: string };

export interface HostCredentialInput {
	name: string;
	kind: HostCredentialKind;
	/** A variable's name, a path below the home folder (empty: the agent's own folder), or a `HOST_CREDENTIAL_LOGINS` key. */
	target: string;
	/** `file` only: may replace a file that is already there. */
	replaceExisting?: boolean;
	/** Absent on an edit: keep the stored value. */
	value?: string;
	targets: readonly HostCredentialTarget[];
}

export type HostCredentialField = 'name' | 'kind' | 'target' | 'replaceExisting' | 'value' | 'targets';
/** What is wrong, by field and code. Never quotes the input. */
export interface HostCredentialProblem {
	field: HostCredentialField;
	code: string;
}

/** What an edit may change. `name`, `kind` and `target` may be sent back, unchanged. */
export type HostCredentialUpdate = Pick<HostCredentialInput, 'targets' | 'value' | 'replaceExisting'> & Partial<Pick<HostCredentialInput, 'name' | 'kind' | 'target'>>;

/** A file path as it is stored: relative to the home folder, without `~/`. */
export function hostCredentialPath(path: string): string {
	return path.startsWith('~/') ? path.slice(2) : path;
}

function envProblem(name: string): string | null {
	if (!HOST_CREDENTIAL_ENV_PATTERN.test(name)) return 'CREDENTIAL_ENV_INVALID';
	return REFUSED_ENV.has(name) || REFUSED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) ? 'CREDENTIAL_NAME_REFUSED' : null;
}

function pathProblem(path: string): string | null {
	if (path === '') return null;
	if ([...path].length > HOST_CREDENTIAL_LIMITS.path || UNSAFE_IN_PATH.test(path)) return 'CREDENTIAL_PATH_INVALID';
	// An absolute path, a dot segment, `~name` or a trailing slash: not a file below the home folder.
	if (path.startsWith('~') || path.split('/').some((part) => part === '' || part === '.' || part === '..')) return 'CREDENTIAL_PATH_REFUSED';
	const folded = foldedPath(path);
	return REFUSED_FOLDERS.some((folder) => folded === folder || folded.startsWith(`${folder}/`)) ? 'CREDENTIAL_PATH_REFUSED' : null;
}

/** Two spellings of one file on a file system that ignores case, as macOS does. */
function foldedPath(path: string): string {
	return path.normalize('NFC').toLowerCase();
}

export function hostCredentialValueProblem(value: string): string | null {
	if (new TextEncoder().encode(value).length > HOST_CREDENTIAL_LIMITS.valueBytes) return 'CREDENTIAL_VALUE_TOO_LONG';
	// Neither a variable nor UTF-8 can hold these; storing the value would change it silently.
	if (/[\0\p{Cs}]/u.test(value)) return 'CREDENTIAL_VALUE_INVALID';
	return [...value.trim()].length < HOST_CREDENTIAL_LIMITS.valueChars ? 'CREDENTIAL_VALUE_TOO_SHORT' : null;
}

/** What is wrong with where something goes; shared with `ai-cli-installs.ts`. */
export function hostTargetsProblem(targets: readonly HostCredentialTarget[]): string | null {
	if (targets.length > HOST_CREDENTIAL_LIMITS.targets) return 'CREDENTIAL_TARGETS_TOO_MANY';
	const seen = new Set<string>();
	for (const target of targets) {
		const key = 'tag' in target ? `tag ${target.tag}` : `host ${target.hostId}`;
		const bad = 'tag' in target && (target.tag.trim() === '' || [...target.tag].length > HOST_CREDENTIAL_LIMITS.tag || /[\0\p{Cs}]/u.test(target.tag));
		if (bad || seen.has(key)) return 'CREDENTIAL_TARGETS_INVALID';
		seen.add(key);
	}
	return null;
}

/** What is wrong with a credential, by field. `stored`: an edit, which may leave the value out. */
export function hostCredentialProblems(input: HostCredentialInput, stored = false): HostCredentialProblem[] {
	const problems: HostCredentialProblem[] = [];
	const add = (field: HostCredentialField, code: string | null): void => { if (code) problems.push({ field, code }); };
	add('name', HOST_CREDENTIAL_NAME_PATTERN.test(input.name) ? null : 'CREDENTIAL_NAME_INVALID');
	if (!(HOST_CREDENTIAL_KINDS as readonly string[]).includes(input.kind)) add('kind', 'CREDENTIAL_KIND_INVALID');
	else if (input.kind === 'env') add('target', envProblem(input.target));
	else if (input.kind === 'file') add('target', pathProblem(hostCredentialPath(input.target)));
	else add('target', Object.hasOwn(HOST_CREDENTIAL_LOGINS, input.target) ? null : 'CREDENTIAL_LOGIN_INVALID');
	if (input.replaceExisting === true && input.kind !== 'file') add('replaceExisting', 'CREDENTIAL_SETTING_UNUSED');
	if (input.value !== undefined) add('value', hostCredentialValueProblem(input.value));
	else if (!stored) add('value', 'CREDENTIAL_VALUE_REQUIRED');
	add('targets', hostTargetsProblem(input.targets));
	return problems;
}

// ---------------------------------------------------------------- which hosts get which credentials

export interface PlannedCredential {
	id: string;
	name: string;
	kind: HostCredentialKind;
	target: string;
	targets: readonly HostCredentialTarget[];
}
export interface PlannedHost {
	id: string;
	tags: readonly string[];
	/** False for a computer the desktop app shares: it receives none. */
	eligible: boolean;
}

/**
 * - `deliver`: the host should have it.
 * - `overridden`: one assigned to this very host has the same variable, file or sign-in and wins.
 * - `conflict`: several with the same variable, file or sign-in and none wins, so none is newly applied.
 */
export type HostCredentialOutcome = 'deliver' | 'overridden' | 'conflict';
export interface HostCredentialAssignment {
	credentialId: string;
	outcome: HostCredentialOutcome;
}

/** What two credentials on one host cannot share. */
function slotOf({ kind, target, name }: PlannedCredential): string {
	if (kind === 'env') return `env ${target}`;
	if (kind === 'file') return target === '' ? `own ${name}` : `file ${foldedPath(target)}`;
	const login = Object.hasOwn(HOST_CREDENTIAL_LOGINS, target) ? HOST_CREDENTIAL_LOGINS[target as HostCredentialLogin].cli : target;
	return `login ${login}`;
}

/** The credentials each host is assigned, and what becomes of each there. Every host asked about has an entry. */
export function planHostCredentials(credentials: readonly PlannedCredential[], hosts: readonly PlannedHost[]): Map<string, HostCredentialAssignment[]> {
	const plan = new Map<string, HostCredentialAssignment[]>();
	for (const host of hosts) {
		const slots = new Map<string, { direct: string[]; tagged: string[] }>();
		for (const credential of host.eligible ? credentials : []) {
			const direct = credential.targets.some((target) => 'hostId' in target && target.hostId === host.id);
			if (!direct && !credential.targets.some((target) => 'tag' in target && host.tags.includes(target.tag))) continue;
			const slot = slots.get(slotOf(credential)) ?? { direct: [], tagged: [] };
			slot[direct ? 'direct' : 'tagged'].push(credential.id);
			slots.set(slotOf(credential), slot);
		}
		const assigned: HostCredentialAssignment[] = [];
		for (const { direct, tagged } of slots.values()) {
			const contenders = direct.length > 0 ? direct : tagged;
			const outcome = contenders.length === 1 ? 'deliver' : 'conflict';
			assigned.push(...contenders.map((credentialId) => ({ credentialId, outcome }) as const));
			if (direct.length > 0) assigned.push(...tagged.map((credentialId) => ({ credentialId, outcome: 'overridden' }) as const));
		}
		plan.set(host.id, assigned);
	}
	return plan;
}

// ---------------------------------------------------------------- what the API answers

/**
 * How a credential stands on one host. An open list: an agent may report a state added later.
 * `waiting`, `conflict`, `withdrawing` and `overridden` are the server's own; the rest follow a delivery.
 * `failed` always has a `code`, and so has a `withdrawing` that the host could not finish.
 */
export type HostCredentialState = 'waiting' | 'applied' | 'failed' | 'conflict' | 'overridden' | 'withdrawing' | (string & {});

export interface HostCredentialHostView {
	hostId: string;
	label: string;
	state: HostCredentialState;
	/** Why, as an error code; null when there is nothing to say. */
	code: string | null;
	/** What the host last confirmed: nothing, this value, or an earlier one. */
	applied: 'none' | 'current' | 'old';
	changedAt: string | null;
	/** Of an `env` credential the host has: absent when no session is open there that may have a value of it. */
	sessions?: HostCredentialSessions;
}

/**
 * The host's open built-in sessions, which keep what they were started with. ⚠ `old` IS AT MOST: one opened between the
 * making of the credential and its first arrival on the host is counted and has no value at all.
 */
export interface HostCredentialSessions {
	/** Opened before the present value arrived. */
	old: number;
	/** Opened since. */
	current: number;
}

export interface HostCredentialView {
	id: string;
	name: string;
	kind: HostCredentialKind;
	target: string;
	replaceExisting: boolean;
	/** Changes when, and only when, the value does. */
	revision: string;
	/** `CREDENTIAL_UNREADABLE`: the stored value cannot be decrypted and has to be entered again. */
	code: 'CREDENTIAL_UNREADABLE' | null;
	targets: HostCredentialTarget[];
	hosts: HostCredentialHostView[];
	createdAt: string;
	updatedAt: string;
}

/** A credential that is not here (any more) and that some hosts have not confirmed removing. */
export interface HostCredentialWithdrawal {
	id: string;
	name: string;
	/** Null of one the server knows only because a host said that it has it (`CREDENTIAL_HELD_UNKNOWN`). */
	kind: HostCredentialKind | null;
	hosts: HostCredentialHostView[];
}

export interface HostCredentialList {
	credentials: HostCredentialView[];
	withdrawing: HostCredentialWithdrawal[];
}

/** `POST /host-credentials/preview`: an assignment as it would be saved. `id` for one that exists. */
export interface HostCredentialPreviewRequest {
	id?: string;
	/** With `target`, for a new one: what it may clash with. Without them only the hosts are worked out. */
	kind?: HostCredentialKind;
	target?: string;
	targets: readonly HostCredentialTarget[];
}
export interface HostCredentialPreviewHost {
	hostId: string;
	label: string;
	outcome: HostCredentialOutcome;
	/** The host would hold more than `HOST_CREDENTIAL_LIMITS.perHost`, so saving is refused. */
	full: boolean;
}
export interface HostCredentialPreview {
	hosts: HostCredentialPreviewHost[];
}

/** `POST /host-credentials/:id/apply`: how the credential stands on the hosts it was asked for, before they answer. */
export type HostCredentialApplied = HostCredentialWithdrawal;

/** `GET /hosts/:hostId/credentials`: names and states. */
export interface HostCredentialsOnHost {
	credentials: (Omit<HostCredentialHostView, 'hostId' | 'label'> & {
		id: string;
		name: string;
		/** Also of one that was deleted and is still being withdrawn. Null as in `HostCredentialWithdrawal`. */
		kind: HostCredentialKind | null;
	})[];
	/** The names of what would stay on the machine if the host were deleted now. Empty while its agent can take it away. */
	leftBehind: string[];
}
