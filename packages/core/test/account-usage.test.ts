/**
 * What an account has left, from what its hosts measured: the one answer the screens draw and the workflows go by.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { accountUsageByHost, type AgentUsageInput, agentRow, type UsageHostInput, type UsageWindowInput } from '../src/index.js';

const NOW = Date.parse('2026-12-20T09:46:00Z');
const SEC = NOW / 1000;
const MINUTE = 60;
const HOUR = 3600;
const DAY = 24 * HOUR;
/** When the weekly window these tests share resets. */
const WEEK_END = SEC + 2 * DAY;

type Row = AgentUsageInput & { account?: string };

const weekly = (usedPct: number, resetsAt: number | null = WEEK_END): UsageWindowInput => ({ key: 'weekly', usedPct, remainingPct: 100 - usedPct, resetsAt });
const session = (usedPct: number, resetsAt: number | null = SEC + 2 * HOUR): UsageWindowInput => ({ key: 'session', usedPct, remainingPct: 100 - usedPct, resetsAt });
/** What a host reports, measured `ago` seconds before now. */
const row = (ago: number, windows: UsageWindowInput[], over: Partial<Row> = {}): Row => ({ provider: 'claude', account: 'work', processes: 1, ts: SEC - ago, windows, ...over });
const host = (id: string, usage: Row | Row[], over: Partial<UsageHostInput> = {}): UsageHostInput => ({ id, usage: [usage].flat(), accountLabels: {}, online: true, clockBehindMs: 0, ...over });

/** What each host shows of Claude: the limits with the seconds since they were measured, `*` for another host's; `reset`; `-` for nothing. */
function shown(hosts: UsageHostInput[], provider = 'claude'): Record<string, string> {
	const usage = accountUsageByHost(hosts, NOW);
	return Object.fromEntries(
		hosts.map(({ id }) => {
			const own = usage.get(id)?.find((one) => one.provider === provider);
			if (!own) return [id, '-'];
			const { windows, reset, elsewhere } = agentRow(own, NOW);
			if (reset) return [id, `reset${elsewhere ? '*' : ''}`];
			return [id, windows.map((one) => `${one.key} ${one.usedPct}@${one.age.known ? Math.round(one.age.ageMs / 1000) : '?'}${one.elsewhere ? '*' : ''}`).join(', ') || 'none'];
		}),
	);
}

/** The same, checked not to depend on the order of the host list. */
function both(...hosts: UsageHostInput[]): Record<string, string> {
	const forward = shown(hosts);
	expect(shown([...hosts].reverse())).toEqual(forward);
	return forward;
}

describe('[TC-PDAUTO-678] of one window, the most used is the account\'s', () => {
	it('[TC-PDAUTO-678] 82 of 27 minutes ago beats 63 that an idle host has just drawn again, and keeps its time', () => {
		const a = host('a', row(27 * MINUTE, [weekly(82)]));
		const b = host('b', row(0, [weekly(63)]));
		expect(both(a, b)).toEqual({ a: 'weekly 82@1620', b: 'weekly 82@1620*' });
		// And again a minute later, when the idle host has sent the old number with a newer time once more.
		expect(both(a, host('b', row(-MINUTE, [weekly(63)])))).toEqual({ a: 'weekly 82@1620', b: 'weekly 82@1620*' });
	});

	it('[TC-PDAUTO-678] the same number from two hosts is as new as the later of them', () => {
		expect(both(host('a', row(HOUR, [weekly(82)])), host('b', row(MINUTE, [weekly(82)])))).toEqual({ a: 'weekly 82@60*', b: 'weekly 82@60' });
	});

	it('[TC-PDAUTO-678] each limit goes by itself, with its own time, and one that only one host knows is on both', () => {
		const a = host('a', row(50 * MINUTE, [session(10), weekly(40)]));
		const b = host('b', row(MINUTE, [session(30), weekly(38)]));
		expect(both(a, b)).toEqual({ a: 'session 30@60*, weekly 40@3000', b: 'session 30@60, weekly 40@3000*' });
		expect(both(host('a', row(MINUTE, [weekly(40)])), host('b', row(HOUR, [session(30)])))).toEqual({ a: 'session 30@3600*, weekly 40@60', b: 'session 30@3600, weekly 40@60*' });
	});

	it('[TC-PDAUTO-678] resets that differ by less than a quarter of an hour are of one window', () => {
		expect(both(host('a', row(HOUR, [weekly(82)])), host('b', row(0, [weekly(63, WEEK_END + 14 * MINUTE)])))).toEqual({ a: 'weekly 82@3600', b: 'weekly 82@3600*' });
		expect(both(host('a', row(HOUR, [weekly(82)])), host('b', row(0, [weekly(63, WEEK_END + 16 * MINUTE)])))).toEqual({ a: 'weekly 82@3600', b: 'weekly 63@0' });
	});

	it('[TC-PDAUTO-678] a window that was reset since gives way to the one that is open', () => {
		// The host has not reported since its window ended a minute ago.
		const before = host('a', row(5 * MINUTE, [session(97, SEC - MINUTE), weekly(50)]));
		expect(both(before, host('b', row(0, [session(2, SEC + 4 * HOUR)])))).toEqual({ a: 'session 2@0*, weekly 50@300', b: 'session 2@0, weekly 50@300*' });
		expect(both(before)).toEqual({ a: 'weekly 50@300' });
	});

	it('[TC-PDAUTO-678] a window the provider replaced before its time gives way to the one that began after it was measured', () => {
		const old = host('a', row(3 * DAY, [weekly(82)]));
		expect(both(old, host('b', row(MINUTE, [weekly(3, SEC + 5 * DAY)])))).toEqual({ a: 'weekly 3@60*', b: 'weekly 3@60' });
		// It began two days ago and the other was measured since: no account has two weeks at a time, so these are two accounts.
		expect(both(host('a', row(DAY, [weekly(82)])), host('b', row(MINUTE, [weekly(3, SEC + 5 * DAY)])))).toEqual({ a: `weekly 82@${DAY}`, b: 'weekly 3@60' });
	});

	it('[TC-PDAUTO-678] two accounts under one label stay apart, with every limit they have', () => {
		const a = host('a', row(MINUTE, [session(10), weekly(40)]));
		const a2 = host('a2', row(0, [session(10), weekly(20)]));
		const other = host('b', row(0, [session(30), weekly(70, WEEK_END + DAY)]));
		expect(both(a, a2, other)).toEqual({ a: 'session 10@0*, weekly 40@60', a2: 'session 10@0, weekly 40@60*', b: 'session 30@0, weekly 70@0' });
		// Which of the two a host without a weekly limit is on, nobody can say.
		expect(both(a, other, host('c', row(0, [session(5)])), host('d', row(0, [])), host('e', [], { accountLabels: { claude: 'work' } }))).toMatchObject({ c: 'session 5@0', d: 'none', e: '-' });
	});

	it('[TC-PDAUTO-678] a limit whose reset nobody named goes by its time, and by what an open window allows', () => {
		expect(both(host('a', row(HOUR, [weekly(82, null)])), host('b', row(MINUTE, [weekly(63, null)])))).toEqual({ a: 'weekly 63@60*', b: 'weekly 63@60' });
		const open = host('a', row(27 * MINUTE, [weekly(82)]));
		expect(both(open, host('b', row(0, [weekly(63, null)])))).toEqual({ a: 'weekly 82@1620', b: 'weekly 82@1620*' });
		expect(both(open, host('b', row(0, [weekly(90, null)])))).toEqual({ a: 'weekly 90@0*', b: 'weekly 90@0' });
		// Higher and measured before: it is of the window before.
		expect(both(open, host('b', row(2 * HOUR, [weekly(90, null)])))).toEqual({ a: 'weekly 82@1620', b: 'weekly 82@1620*' });
		// Measured before a window that has since ended: so has its own.
		expect(both(host('a', row(5 * MINUTE, [weekly(97, SEC - MINUTE)])), host('b', row(HOUR, [weekly(90, null)])))).toEqual({ a: 'none', b: 'none' });
	});

	it('[TC-PDAUTO-678] "every limit has reset" holds for the account until a limit of it is open', () => {
		const reset = (ago: number, over: Partial<Row> = {}): Row => row(ago, [], { processes: 0, resetAt: SEC - HOUR, ...over });
		expect(both(host('a', reset(2 * HOUR)), host('b', row(0, [])))).toEqual({ a: 'reset', b: 'reset*' });
		for (const ago of [MINUTE, 5 * HOUR]) expect(both(host('a', reset(2 * HOUR)), host('b', row(ago, [weekly(40)])))).toEqual({ a: `weekly 40@${ago}*`, b: `weekly 40@${ago}` });
		expect(both(host('a', reset(2 * HOUR)), host('b', row(5 * HOUR, [weekly(40, null)])))).toEqual({ a: 'reset', b: 'reset*' });
		expect(both(host('a', reset(2 * HOUR)), host('b', row(MINUTE, [weekly(40, null)])))).toEqual({ a: 'weekly 40@60*', b: 'weekly 40@60' });
		// Of two, the later reset; one that is still to come says nothing.
		const usage = accountUsageByHost([host('a', reset(3 * HOUR)), host('b', reset(9 * HOUR, { resetAt: SEC - 5 * MINUTE })), host('c', reset(0, { resetAt: SEC + MINUTE }))], NOW);
		expect(['a', 'b', 'c'].map((id) => usage.get(id)?.[0]?.resetAt)).toEqual([SEC - 5 * MINUTE, SEC - 5 * MINUTE, SEC - 5 * MINUTE]);
	});
});

describe('[TC-PDAUTO-679] the age of a value is by the server\'s clock', () => {
	/** A host whose clock is `behind` seconds behind, and what it measured `ago` seconds before now. */
	const off = (id: string, behind: number, ago: number, usedPct: number, over: Partial<UsageHostInput> = {}): UsageHostInput =>
		host(id, row(ago + behind, [weekly(usedPct)]), { clockBehindMs: behind * 1000, reportedAt: SEC - 20 - behind, ...over });

	it('[TC-PDAUTO-679] a host three hours behind or ahead shows its value as old as it is', () => {
		for (const behind of [3 * HOUR, -3 * HOUR, 0]) {
			expect(both(off('a', behind, 10 * MINUTE, 40))).toEqual({ a: 'weekly 40@600' });
			expect(both(off('a', behind, 10 * MINUTE, 40, { usage: [row(10 * MINUTE + behind, [weekly(40)], { account: undefined })] }))).toEqual({ a: 'weekly 40@600' });
		}
	});

	it('[TC-PDAUTO-679] another host\'s value comes with its time by the server\'s clock, not by either host\'s', () => {
		expect(both(off('a', 3 * HOUR, 27 * MINUTE, 82), off('b', -HOUR, MINUTE, 63))).toEqual({ a: 'weekly 82@1620', b: 'weekly 82@1620*' });
	});

	it('[TC-PDAUTO-679] which of two is the later is asked on one clock', () => {
		const undated = (id: string, behind: number, ago: number, usedPct: number) => host(id, row(ago + behind, [weekly(usedPct, null)]), { clockBehindMs: behind * 1000 });
		// By its own clock, ten minutes ahead, b measured last.
		expect(both(undated('a', 0, MINUTE, 20), undated('b', -10 * MINUTE, 5 * MINUTE, 70))).toEqual({ a: 'weekly 20@60', b: 'weekly 20@60*' });
	});

	it('[TC-PDAUTO-679] while nobody knows how far a clock is off, the age is the one at the host\'s last report', () => {
		for (const behind of [3 * HOUR, -3 * HOUR]) for (const unknown of [null, undefined]) {
			// Its last report was 20 seconds ago, which nobody can tell.
			expect(both(off('a', behind, 10 * MINUTE, 40, { clockBehindMs: unknown }))).toEqual({ a: 'weekly 40@580' });
		}
		// Nor when that was: the time stands as it came.
		expect(both(host('a', row(10 * MINUTE, [weekly(40)]), { clockBehindMs: null }))).toEqual({ a: 'weekly 40@600' });
	});

	it('[TC-PDAUTO-679] a value without a time has no age, on this host and on the others', () => {
		expect(both(host('a', row(0, [weekly(82)], { ts: null })), host('b', row(0, [weekly(63)])))).toEqual({ a: 'weekly 82@?', b: 'weekly 82@?*' });
	});
});

describe('[TC-PDAUTO-680] only hosts of one named account share a value', () => {
	it('[TC-PDAUTO-680] not without a label, with another one, or for another AI CLI', () => {
		const a = host('a', row(MINUTE, [weekly(82)]));
		expect(both(a, host('b', row(0, [weekly(63)], { account: 'home' })))).toEqual({ a: 'weekly 82@60', b: 'weekly 63@0' });
		expect(both(a, host('b', row(0, [weekly(63)], { account: undefined })))).toEqual({ a: 'weekly 82@60', b: 'weekly 63@0' });
		expect(both(host('a', row(MINUTE, [weekly(82)], { account: undefined })), host('b', row(0, [weekly(63)], { account: undefined })))).toEqual({ a: 'weekly 82@60', b: 'weekly 63@0' });
		const codex = host('b', row(0, [weekly(63)], { provider: 'codex' }));
		expect([both(a, codex), shown([a, codex], 'codex')]).toEqual([{ a: 'weekly 82@60', b: '-' }, { a: '-', b: 'weekly 63@0' }]);
	});

	it('[TC-PDAUTO-680] a label a person typed counts like the reported one, in any case, also where nothing was measured', () => {
		const a = host('a', row(MINUTE, [weekly(82)], { account: 'Work' }));
		const named = { accountLabels: { claude: ' work ' } };
		expect(both(a, host('b', row(0, [weekly(63)], { account: undefined }), named), host('c', [], named))).toEqual({ a: 'weekly 82@60', b: 'weekly 82@60*', c: 'weekly 82@60*' });
	});

	it('[TC-PDAUTO-680] a host whose CLI cannot be read has the account\'s value, says that it read none, and keeps its own processes', () => {
		const usage = accountUsageByHost([host('a', row(MINUTE, [weekly(82)], { processes: 3 })), host('b', row(0, [], { processes: 2 })), host('c', [], { accountLabels: { claude: 'work' } })], NOW);
		expect(['a', 'b', 'c'].map((id) => { const { processes, unread, windows } = agentRow(usage.get(id)?.[0], NOW); return [processes, unread, windows[0]?.usedPct]; })).toEqual([[3, false, 82], [2, true, 82], [0, false, 82]]);
	});

	it('[TC-PDAUTO-680] a host that is away has nothing to show, and its last numbers are nobody\'s', () => {
		const away = host('a', row(0, [weekly(95)]), { online: false, accountLabels: { claude: 'work' } });
		expect(both(away, host('b', row(HOUR, [weekly(40)])))).toEqual({ a: '-', b: 'weekly 40@3600' });
	});

	it('[TC-PDAUTO-680] names no host, whoever measured it', () => {
		const usage = accountUsageByHost([host('a', row(0, [weekly(10)])), host('secret-host', row(0, [weekly(82)]))], NOW).get('a');
		expect(usage?.[0]?.windows?.[0]).toMatchObject({ usedPct: 82, elsewhere: true });
		expect(JSON.stringify(usage)).not.toContain('secret-host');
	});

	it('[TC-PDAUTO-680] leaves what the hosts sent as it came', () => {
		const hosts = [host('a', row(MINUTE, [weekly(82)]), { clockBehindMs: 5000 }), host('b', row(0, [weekly(63)]))];
		const before = structuredClone(hosts);
		accountUsageByHost(hosts, NOW);
		expect(hosts).toEqual(before);
	});
});

describe('[TC-PDAUTO-681] the documentation says what the value is', () => {
	const doc = readFileSync(new URL('../../../docs/USAGE-COLLECTION.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');

	it.each([
		['it is the account\'s', /The numbers are the account's, as the CLI on that host last heard them/],
		['when a new one comes, and when not', /They change only when the CLI gets an answer on that host/],
		['what does not bring one', /A new agent, a reconnect or a reload of the page brings no new ones/],
		['how hosts are joined', /To join hosts, give them the same account label/],
		['which value counts', /Of one window, the most used counts/],
		['what the age means', /From one hour on .* "measured 3h ago", and from two hours on the value is dimmed/],
		['whose clock it is by', /counted on the server's clock/],
		['what stays raw', /`GET \/api\/hosts`, the database and the MCP tool `host_usage` keep what each host measured itself/],
	])('[TC-PDAUTO-681] %s', (_what, sentence) => {
		expect(doc).toMatch(sentence);
	});
});
