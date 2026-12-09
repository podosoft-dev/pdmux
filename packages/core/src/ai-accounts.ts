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
