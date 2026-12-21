/**
 * Which AI CLIs a host has, and which account each one bills to.
 *
 * ⚠ AN ACCOUNT IS PROVIDER + LABEL, ACROSS HOSTS. Two hosts signed in to one
 * subscription draw from one budget, and nothing on either host says so in a form
 * the agent may read: the account id lives beside the CLI's token, and reading that
 * file is ruled out (docs/USAGE-COLLECTION.md). So the label comes from the usage
 * source when it names one, and otherwise from a label a person gave the host — and
 * the same label for the same provider on two hosts is one account.
 */
import { type AgentUsageInput, gaugeCell, limitsResetAt, liveUsage, type UsageWindowInput } from './usage.js';

/** The longest account label, as the usage contract caps `usage[].account`. */
export const ACCOUNT_LABEL_MAX = 64;

/** A provider id as the contract and the agent's profiles spell it. */
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The most labels one host keeps; far more than there are AI CLIs. */
const MAX_LABELS = 16;

/** A label, trimmed, or null when it is empty, too long or holds a control character. */
export function accountLabel(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const label = value.trim();
	if (!label || [...label].length > ACCOUNT_LABEL_MAX) return null;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f-\u009f]/.test(label)) return null;
	return label;
}

/** Whether a key may name a provider in a host's labels. */
export function isProviderId(value: unknown): value is string {
	return typeof value === 'string' && PROVIDER_ID.test(value);
}

/**
 * A host's labels as stored: provider ids only, labels trimmed, empty ones dropped —
 * clearing the field is how a person removes a label. Total: junk in gives `{}`.
 */
export function normalizeAccountLabels(input: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
	for (const [provider, value] of Object.entries(input as Record<string, unknown>)) {
		if (Object.keys(out).length >= MAX_LABELS) break;
		const label = accountLabel(value);
		if (isProviderId(provider) && label) out[provider] = label;
	}
	return out;
}

interface UsageAccountInput {
	provider?: unknown;
	account?: unknown;
}

/**
 * The account a provider bills to on one host: the label its usage report names,
 * else the host's own label for that provider, else null (nobody said).
 */
export function resolveAccount(provider: string, usage: unknown, labels: unknown): string | null {
	const rows = Array.isArray(usage) ? (usage as UsageAccountInput[]) : [];
	const row = rows.find((entry) => entry && entry.provider === provider);
	const reported = accountLabel(row?.account);
	if (reported) return reported;
	return normalizeAccountLabels(labels)[provider] ?? null;
}

/**
 * The identity of an account: the provider and the label, with the label's case and
 * surrounding space ignored — `Work` typed on one host and `work` on another is the
 * same subscription to the person who typed them.
 */
export function accountKey(provider: string, label: string): string {
	return `${provider}\u0000${label.trim().toLowerCase()}`;
}

/** A usage report with each row's account filled in from the host's labels where it named none. */
export function withAccounts<T extends { provider: string; account?: string }>(usage: readonly T[], labels: unknown): T[] {
	return usage.map((row) => {
		const account = resolveAccount(row.provider, [row], labels);
		return account && row.account !== account ? { ...row, account } : row;
	});
}

export interface AccountHostInput {
	id: string;
	usage?: unknown;
	accountLabels?: unknown;
}

export interface AccountGroup {
	key: string;
	provider: string;
	/** The label as the first host in the list wrote it. */
	label: string;
	hostIds: string[];
}

/**
 * The accounts across a set of hosts: every provider a host reports usage for or
 * has a label for, grouped by `accountKey`. A provider with no account on a host is
 * in no group — it is not one account with every other unlabelled host.
 */
export function groupAccounts(hosts: readonly AccountHostInput[]): AccountGroup[] {
	const groups = new Map<string, AccountGroup>();
	for (const host of hosts) {
		const rows = Array.isArray(host.usage) ? (host.usage as UsageAccountInput[]) : [];
		const providers = new Set<string>(Object.keys(normalizeAccountLabels(host.accountLabels)));
		for (const row of rows) if (row && isProviderId(row.provider)) providers.add(row.provider);
		for (const provider of providers) {
			const label = resolveAccount(provider, rows, host.accountLabels);
			if (!label) continue;
			const key = accountKey(provider, label);
			const group = groups.get(key) ?? { key, provider, label, hostIds: [] };
			if (!group.hostIds.includes(host.id)) group.hostIds.push(host.id);
			groups.set(key, group);
		}
	}
	return [...groups.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.label.localeCompare(b.label));
}


export interface UsageHostInput extends AccountHostInput {
	/** Whether it reports now: what a host last said before it went is not what is left now (`liveUsage`). */
	online: boolean;
	/** How far its clock is behind the server's, in ms (negative: ahead of it); null while nobody knows. */
	clockBehindMs?: number | null;
	/** When it made the report `usage` is from, in epoch seconds by its own clock. */
	reportedAt?: number | null;
}

/** A report that says what is left of an account. */
interface UsageMeasure {
	hostId: string;
	usage: AgentUsageInput;
	/** When it was taken, in ms by the server's clock; `-Infinity`, before every other, when the host did not say. */
	at: number;
}

/** One limit of an account, as one host measured it. */
interface MeasuredLimit {
	hostId: string;
	window: UsageWindowInput;
	left: number;
	at: number;
}

/** What is left of one account: its limits, or, when none is open, the report that says so. */
interface AccountValue {
	at: number;
	limits: MeasuredLimit[];
	/** The report without an open limit; null where `limits` has one. */
	over: UsageMeasure | null;
}

/**
 * How far two resets may differ and still be of one window, in seconds. Claude Code gives whole hours; the slack keeps a
 * source that rounds another way from making two windows of one (the agent's own rule, `sameWindowSlack`).
 */
const SAME_RESET_SEC = 15 * 60;

/** How long the windows the agent names are, in seconds. */
const WINDOW_SEC: Readonly<Record<string, number>> = { session: 5 * 3600, weekly: 7 * 86_400, monthly: 30 * 86_400 };

/**
 * When a host took its numbers, in ms by the server's clock.
 *
 * ⚠ EACH HOST SAYS WHEN BY ITS OWN CLOCK. While nobody knows how far that clock is off, which is from a restart of the server to
 * the host's next report, the numbers count as old as they were when it last reported, which its own clock does say. That is
 * too new by the age of that report, and never by what the clock is off.
 */
function takenAt(ts: unknown, host: UsageHostInput, now: number): number {
	if (typeof ts !== 'number' || !Number.isFinite(ts)) return Number.NEGATIVE_INFINITY;
	if (typeof host.clockBehindMs === 'number') return ts * 1000 + host.clockBehindMs;
	return typeof host.reportedAt === 'number' ? now - Math.max(0, host.reportedAt - ts) * 1000 : ts * 1000;
}

const inSeconds = (at: number): number | null => (Number.isFinite(at) ? at / 1000 : null);

/** When a window resets, in epoch seconds; null when its source did not say. */
function resetOf({ resetsAt }: UsageWindowInput): number | null {
	return typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt : null;
}

function isOver(window: UsageWindowInput, now: number): boolean {
	const reset = resetOf(window);
	return reset !== null && reset * 1000 <= now;
}

function limitsOf({ hostId, usage, at }: UsageMeasure): MeasuredLimit[] {
	return (Array.isArray(usage.windows) ? usage.windows : []).flatMap((window) => {
		const { pct } = gaugeCell(window?.remainingPct);
		return pct === null || !window.key ? [] : [{ hostId, window, left: pct, at }];
	});
}

/** The kinds of limit there are among `limits`, the shortest window first, so that two cards list them alike. */
function kindsOf(limits: readonly MeasuredLimit[]): string[] {
	const length = (key: string): number => WINDOW_SEC[key] ?? Number.MAX_VALUE;
	return [...new Set(limits.map(({ window }) => window.key))].sort((a, b) => length(a) - length(b) || (a < b ? -1 : 1));
}

function best<T>(list: readonly T[], better: (a: T, b: T) => boolean): T | null {
	return list.reduce<T | null>((top, one) => (top === null || better(one, top) ? one : top), null);
}

/**
 * A host's report as a measure, or null when it names no limit and no reset: the agent sends such a row, with the
 * present time on it, for a CLI that runs and whose numbers it cannot read.
 */
function usageMeasure(usage: AgentUsageInput, host: UsageHostInput, now: number): UsageMeasure | null {
	const measure = { hostId: host.id, usage, at: takenAt(usage.ts, host, now) };
	return limitsResetAt(usage, now) !== null || limitsOf(measure).length > 0 ? measure : null;
}

/**
 * The measures under one label, by the account they are of: a label is typed by a person, who can give two accounts one.
 *
 * ⚠ AN ACCOUNT HAS ONE WINDOW OF A KIND OPEN AT A TIME. Two that are open and reset at different times are two accounts,
 * unless the later one began after the other was last measured: the provider then replaced it before its time. Where they
 * are two, a report without a window of that kind could be of either: it is in neither, and its host goes by itself.
 */
function byAccount(measures: UsageMeasure[], now: number): UsageMeasure[][] {
	const openOf = (measure: UsageMeasure, key?: string): MeasuredLimit[] =>
		limitsOf(measure).filter(({ window }) => (key === undefined || window.key === key) && resetOf(window) !== null && !isOver(window, now));
	const split = (group: UsageMeasure[], key: string): UsageMeasure[][] => {
		const began = (resetsAt: number): number => (resetsAt - (WINDOW_SEC[key] ?? Number.POSITIVE_INFINITY)) * 1000;
		const runs: { resetsAt: number; measures: UsageMeasure[] }[] = [];
		const dated = group.flatMap((measure) => openOf(measure, key).slice(0, 1).map(({ window }) => ({ measure, resetsAt: resetOf(window)! })));
		for (const { measure, resetsAt } of dated.sort((a, b) => a.resetsAt - b.resetsAt)) {
			const run = runs.at(-1);
			const same = run && (resetsAt - run.resetsAt < SAME_RESET_SEC || run.measures.every(({ at }) => at <= began(resetsAt)));
			if (same) Object.assign(run, { resetsAt, measures: [...run.measures, measure] });
			else runs.push({ resetsAt, measures: [measure] });
		}
		return runs.length > 1 ? runs.map((run) => run.measures) : [group];
	};
	const kinds = kindsOf(measures.flatMap((measure) => openOf(measure)));
	return kinds.reduceRight<UsageMeasure[][]>((groups, key) => groups.flatMap((group) => split(group, key)), [measures]);
}

/**
 * What an account has left of one kind of limit, or null when no limit of it is open. `resets`: the reports that every
 * limit has reset.
 *
 * ⚠ WITHIN ONE WINDOW USAGE ONLY GROWS, SO THE MOST USED IS THE LATEST, WHATEVER THE TIMES SAY. Claude Code hands an idle session
 * the numbers it last heard each time it draws, and the agent dates them by the drawing: 63% used, heard hours ago, comes
 * with the time of now (2026-12-20). The time goes with the number it belongs to.
 *
 * ⚠ AN OPEN WINDOW SAYS MORE THAN ONE THAT IS OVER, whenever either was measured: it began after the other ended, and lasts to
 * its own reset. A limit whose reset nobody named cannot be placed in a window. It goes by its time, and against a window that is
 * known to be open it counts when it is both later and lower.
 */
function lastOf(limits: readonly MeasuredLimit[], resets: readonly UsageMeasure[], now: number): MeasuredLimit | null {
	const dated = limits.filter(({ window }) => resetOf(window) !== null && !isOver(window, now));
	const lastReset = Math.max(...dated.map(({ window }) => resetOf(window)!));
	const placed = best(dated.filter(({ window }) => lastReset - resetOf(window)! < SAME_RESET_SEC), (a, b) => a.left < b.left || (a.left === b.left && a.at > b.at));
	const overAt = Math.max(Number.NEGATIVE_INFINITY, ...[...limits.filter(({ window }) => isOver(window, now)), ...resets].map(({ at }) => at));
	const undated = best(limits.filter(({ window, at }) => resetOf(window) === null && at >= overAt), (a, b) => a.at > b.at || (a.at === b.at && a.left < b.left));
	if (placed && undated) return undated.left < placed.left && undated.at > placed.at ? undated : placed;
	return placed ?? undated;
}

function valueOf(measures: readonly UsageMeasure[], now: number): AccountValue | null {
	const all = measures.flatMap(limitsOf);
	const resets = measures.filter(({ usage }) => limitsResetAt(usage, now) !== null);
	const limits = kindsOf(all).flatMap((key) => lastOf(all.filter(({ window }) => window.key === key), resets, now) ?? []);
	if (limits.length > 0) return { limits, over: null, at: Math.max(...limits.map(({ at }) => at)) };
	const later = (a: UsageMeasure, b: UsageMeasure): boolean => a.at > b.at;
	const resetAt = ({ usage }: UsageMeasure): number => limitsResetAt(usage, now) ?? 0;
	const over = best(resets, (a, b) => resetAt(a) > resetAt(b) || (resetAt(a) === resetAt(b) && later(a, b))) ?? best(measures, later);
	return over && { limits, over, at: over.at };
}

/**
 * What each host's accounts have left, by the host's id: the one answer for every screen that draws it and every step that
 * goes by it.
 *
 * Hosts with one account have one budget, so they all get the account's value (`lastOf`), wherever it was measured, and a limit
 * measured on another host says so (`elsewhere`). So does a host where the CLI runs and its numbers cannot be read, and one a
 * person only named the account for. A provider whose account nobody named goes by the host's own numbers. A host that is away has none.
 *
 * ⚠ IT JOINS THE HOSTS IT IS GIVEN. Give it those of one owner, for a label is a name only among them, and only those the
 * reader may see: a value says what was used on the others.
 *
 * ⚠ EVERY TIME IN THE ANSWER IS BY THE SERVER'S CLOCK (`takenAt`), and the numbers as they came are in what the hosts sent.
 */
export function accountUsageByHost(hosts: readonly UsageHostInput[], now: number): Map<string, AgentUsageInput[]> {
	const reports = hosts.map((host) => {
		const rows = liveUsage(host.usage, host.online);
		// One row speaks for a provider, the first, as it does for the account's name.
		return { host, rows: rows.filter((row) => row === rows.find(({ provider }) => provider === row.provider)) };
	});
	const labelled = new Map<string, UsageMeasure[]>();
	for (const { host, rows } of reports) {
		for (const usage of rows) {
			const measure = usageMeasure(usage, host, now);
			const label = resolveAccount(usage.provider, rows, host.accountLabels);
			if (!measure || !label) continue;
			const key = accountKey(usage.provider, label);
			labelled.set(key, [...(labelled.get(key) ?? []), measure]);
		}
	}
	const accounts = new Map([...labelled].map(([key, measures]) => [key, byAccount(measures, now).map((group) => ({ hostIds: new Set(group.map(({ hostId }) => hostId)), value: valueOf(group, now) }))]));
	const rowOn = (host: UsageHostInput, rows: readonly AgentUsageInput[], provider: string): AgentUsageInput[] => {
		const own = rows.find((row) => row.provider === provider);
		const measure = own ? usageMeasure(own, host, now) : null;
		const label = resolveAccount(provider, rows, host.accountLabels);
		const under = (label && accounts.get(accountKey(provider, label))) || [];
		// Two accounts under the label, and nothing measured here that says which: neither is this host's for sure.
		const value = (under.find(({ hostIds }) => hostIds.has(host.id)) ?? (under.length === 1 ? under[0] : undefined))?.value ?? (measure && valueOf([measure], now));
		if (!value) return own ? [{ ...own, ts: inSeconds(takenAt(own.ts, host, now)) }] : [];
		return [{
			...own,
			provider,
			processes: own?.processes ?? 0,
			ts: inSeconds(value.at),
			windows: value.over ? value.over.usage.windows : value.limits.map(({ window, at, hostId }) => ({ ...window, ts: inSeconds(at), elsewhere: hostId !== host.id })),
			resetAt: value.over?.usage.resetAt ?? null,
			elsewhere: value.over !== null && value.over.hostId !== host.id,
			unread: own !== undefined && measure === null,
		}];
	};
	return new Map(reports.map(({ host, rows }) => {
		const providers = new Set([...rows.map(({ provider }) => provider), ...(host.online ? Object.keys(normalizeAccountLabels(host.accountLabels)) : [])]);
		return [host.id, [...providers].flatMap((provider) => rowOn(host, rows, provider))];
	}));
}
