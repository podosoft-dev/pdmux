import { describe, expect, it } from 'vitest';
import {
	ACCOUNT_LABEL_MAX,
	accountKey,
	groupAccounts,
	normalizeAccountLabels,
	resolveAccount,
	withAccounts,
} from '../src/index.js';

describe('[TC-PDAUTO-019] an account is a provider and a label', () => {
	it('[TC-PDAUTO-019] uses the usage report\'s label first, then the host\'s, then nothing', () => {
		const labels = { claude: 'work', codex: 'home' };
		expect(resolveAccount('claude', [{ provider: 'claude', account: 'team' }], labels)).toBe('team');
		expect(resolveAccount('claude', [{ provider: 'claude' }], labels)).toBe('work');
		expect(resolveAccount('codex', [], labels)).toBe('home');
		expect(resolveAccount('gemini', [], labels)).toBeNull();
		// A label the contract would refuse is no label.
		expect(resolveAccount('claude', [{ provider: 'claude', account: '   ' }], labels)).toBe('work');
	});

	it('[TC-PDAUTO-019] joins the same provider and label across hosts, case and space aside', () => {
		const groups = groupAccounts([
			{ id: 'a', usage: [{ provider: 'claude' }], accountLabels: { claude: 'Work' } },
			{ id: 'b', usage: [], accountLabels: { claude: ' work ' } },
			{ id: 'c', usage: [{ provider: 'claude', account: 'work' }] },
			{ id: 'd', accountLabels: { codex: 'work' } },
			// No label anywhere: in no group, not one big group of the unlabelled.
			{ id: 'e', usage: [{ provider: 'claude' }] },
		]);
		expect(groups).toEqual([
			{ key: accountKey('claude', 'work'), provider: 'claude', label: 'Work', hostIds: ['a', 'b', 'c'] },
			{ key: accountKey('codex', 'work'), provider: 'codex', label: 'work', hostIds: ['d'] },
		]);
	});

	it('[TC-PDAUTO-019] fills a row\'s account from the host only where the report named none', () => {
		const rows = withAccounts(
			[{ provider: 'claude' }, { provider: 'codex', account: 'team' }, { provider: 'gemini' }],
			{ claude: 'work', codex: 'home' },
		);
		expect(rows).toEqual([{ provider: 'claude', account: 'work' }, { provider: 'codex', account: 'team' }, { provider: 'gemini' }]);
	});

	it('[TC-PDAUTO-019] stores provider ids and trimmed labels only', () => {
		expect(
			normalizeAccountLabels({
				claude: '  work ',
				codex: '',
				'Bad Key': 'x',
				gemini: 'g'.repeat(ACCOUNT_LABEL_MAX + 1),
				opencode: 'a\u0000b',
				'open-code': 'ok',
			}),
		).toEqual({ claude: 'work', 'open-code': 'ok' });
		expect(normalizeAccountLabels(null)).toEqual({});
		expect(normalizeAccountLabels(['claude'])).toEqual({});
	});
});
