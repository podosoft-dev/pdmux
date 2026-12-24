/**
 * AI CLIs pdmux installs on hosts: one exact version of each for a scope, and the tags and hosts it is for.
 *
 * One validator for the settings form and the server, the rule for which hosts a version reaches, and the shapes the API
 * answers with. Where the files come from and how they are checked is the server's alone.
 */
import { hostTargetsProblem, type HostCredentialTarget } from './host-credentials.js';

/**
 * The CLIs pdmux installs. Not Gemini CLI: it updates itself, and nothing turns that off under an account that is not
 * root. One that a person installed is used like any other.
 */
export const AI_CLI_IDS = ['claude', 'codex', 'opencode'] as const;
export type AiCliId = (typeof AI_CLI_IDS)[number];
export type AiCliTarget = HostCredentialTarget;

/** ⚠ THREE NUMBERS AND NOTHING ELSE, no `latest`: it goes into an address and names a folder. */
const VERSION = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/;

/**
 * The first version of each that, started as pdmux starts it, was seen to update neither itself nor a CLI that a person
 * installed. Claude Code before 2.1.118 does not know `DISABLE_UPDATES`, and opencode before 1.19.0 updates by itself.
 * Codex 0.145.0 is the first that its vendor lists with hashes. The agent has the same in its own table (`aicli/table.go`).
 */
export const AI_CLI_OLDEST: Readonly<Record<AiCliId, string>> = { claude: '2.1.118', codex: '0.145.0', opencode: '1.19.0' };

/** opencode 2 is another package with other screens, which nothing here has been tried with. */
const NEWEST_MAJOR: Partial<Record<AiCliId, number>> = { opencode: 1 };

function versionProblem(programId: AiCliId, version: string): AiCliProblem['code'] | null {
	if (!isAiCliVersion(version)) return 'AI_CLI_VERSION_INVALID';
	const [numbers, oldest] = [version, AI_CLI_OLDEST[programId]].map((text) => text.split('.').map(Number)) as [number[], number[]];
	const differs = numbers.findIndex((number, at) => number !== oldest[at]);
	if (differs >= 0 && numbers[differs]! < oldest[differs]!) return 'AI_CLI_VERSION_TOO_OLD';
	return numbers[0]! > (NEWEST_MAJOR[programId] ?? Infinity) ? 'AI_CLI_VERSION_UNSUPPORTED' : null;
}

export function isAiCliId(id: string): id is AiCliId {
	return (AI_CLI_IDS as readonly string[]).includes(id);
}

export function isAiCliVersion(version: string): boolean {
	return VERSION.test(version);
}

export type AiCliField = 'version' | 'targets';
/** What is wrong, by field and code. Never quotes the input. */
export interface AiCliProblem {
	field: AiCliField;
	code: 'AI_CLI_VERSION_INVALID' | 'AI_CLI_VERSION_TOO_OLD' | 'AI_CLI_VERSION_UNSUPPORTED' | 'AI_CLI_TARGETS_TOO_MANY' | 'AI_CLI_TARGETS_INVALID';
}

export interface AiCliInput {
	version: string;
	targets: readonly AiCliTarget[];
}

export function aiCliProblems(programId: AiCliId, { version, targets }: AiCliInput): AiCliProblem[] {
	const problems: AiCliProblem[] = [];
	const unfit = versionProblem(programId, version);
	if (unfit !== null) problems.push({ field: 'version', code: unfit });
	const wrong = hostTargetsProblem(targets);
	if (wrong !== null) problems.push({ field: 'targets', code: wrong === 'CREDENTIAL_TARGETS_TOO_MANY' ? 'AI_CLI_TARGETS_TOO_MANY' : 'AI_CLI_TARGETS_INVALID' });
	return problems;
}

/** Through what a host is to have a CLI: named itself, which comes first, or by one of its tags. Null: it is not. */
export function aiCliReach(targets: readonly AiCliTarget[], host: { id: string; tags: readonly string[]; eligible: boolean }): 'host' | 'tag' | null {
	if (!host.eligible) return null;
	if (targets.some((target) => 'hostId' in target && target.hostId === host.id)) return 'host';
	return targets.some((target) => 'tag' in target && host.tags.includes(target.tag)) ? 'tag' : null;
}

// ---------------------------------------------------------------- what the API answers

/**
 * How the files were checked when the version was saved. `signature`: the vendor signed the list of files. `registry`:
 * the npm registry signed that this is the package it was given, which is not the vendor's word. `digest`: two lists of
 * the vendor's agree on the hash, and nothing is signed.
 */
export type AiCliCheck = 'signature' | 'registry' | 'digest';

/** An open list: an agent may report a state added later. `failed` always has a `code`. */
export type AiCliState = 'waiting' | 'downloading' | 'installed' | 'failed' | 'removing' | (string & {});

export interface AiCliHostView {
	hostId: string;
	label: string;
	/** Through what the host is to have it; null for one it is being removed from. */
	by: 'host' | 'tag' | null;
	state: AiCliState;
	/** Why, as an error code; null when there is nothing to say. */
	code: string | null;
	/** The version the host said it uses now, which may be the one before; null while it has none. */
	version: string | null;
	/** Processes that still run an earlier version there, when the host said so. */
	inUse: number | null;
	/** How often this version was tried, of at most five. */
	tries: number;
	/** When it is tried again by itself; null when it is not. */
	nextTryAt: string | null;
	changedAt: string | null;
	/** Whether the CLI said it is signed in when it was last asked; null when that is not known. Only `GET /ai-cli-installs` says it. */
	signedIn?: boolean | null;
}

export interface AiCliInstallView {
	programId: AiCliId;
	version: string;
	checkedBy: AiCliCheck;
	/** Changes when, and only when, the version does. */
	revision: string;
	/** What a host of each platform fetches, in bytes. */
	files: { platform: string; size: number }[];
	targets: AiCliTarget[];
	hosts: AiCliHostView[];
	createdAt: string;
	updatedAt: string;
}

/** A CLI that no longer is to be installed anywhere, and that some hosts have not confirmed removing. */
export interface AiCliRemoval {
	programId: AiCliId;
	hosts: AiCliHostView[];
}

export interface AiCliInstallList {
	installs: AiCliInstallView[];
	removing: AiCliRemoval[];
}

/** `POST /ai-cli-installs/preview`: what saving the same input would do. Nothing is stored. */
export interface AiCliPreview {
	version: string;
	checkedBy: AiCliCheck;
	/** What a host of each platform fetches, and the most it takes unpacked, in bytes. */
	files: { platform: string; size: number; unpackedSize: number }[];
	/** The hosts it would go to. */
	hosts: { hostId: string; label: string; by: 'host' | 'tag' }[];
}

/** `POST /ai-cli-installs/:programId/apply`: how it stands on the hosts it was asked for, before they answer. */
export type AiCliApplied = AiCliRemoval;
