/**
 * A row whose windows have all reset (`resetAt`, no windows) draws no gauge: a full one would
 * be a measurement nobody took, an empty one would read as "almost out". The card says it in
 * words of its own, which are not those for a provider without a row.
 */
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { agentRows } from '@pdmux/core';
import UsageGaugeRow from '../src/components/UsageGaugeRow.svelte';

afterEach(cleanup);

const NOW = 1_800_000_000_000;
const sec = NOW / 1000;
const DAY = 86_400;

const draw = (usage: unknown[]) => {
	const { container } = render(UsageGaugeRow, { props: { row: agentRows(usage, ['codex'], NOW)[0]! } });
	return container;
};

describe('[TC-PDAGENT-547] an account whose windows have all reset has no gauge', () => {
	const reset = { provider: 'codex', processes: 0, ts: sec - 4 * DAY, windows: [], resetAt: sec - DAY };

	it('[TC-PDAGENT-547] says so and not what a provider without a row says, and dims with its age', () => {
		const container = draw([reset]);
		expect(container.querySelector('.pdmux-gauge')).toBeNull();
		expect(container.querySelector('[data-pdmux-window]')).toBeNull();
		expect(container.querySelector('[data-pdmux-usage-reset]')?.textContent).toContain('all limits reset');
		expect(container.querySelector('[data-pdmux-empty="usage"]')).toBeNull();
		expect(draw([]).querySelector('[data-pdmux-empty="usage"]')?.textContent).toBe('no budget reported');
		expect(container.querySelector('.pdmux-agent-count')?.textContent).toBe('0');
		expect(container.querySelector('.pdmux-row')?.classList.contains('pdmux-stale')).toBe(true);
	});

	it('[TC-PDAGENT-547] draws none while the program runs, or when nobody knows when it was measured', () => {
		expect(draw([{ ...reset, processes: 2 }]).querySelector('.pdmux-gauge')).toBeNull();
		const undated = draw([{ ...reset, ts: null }]);
		expect(undated.querySelector('.pdmux-gauge')).toBeNull();
		expect(undated.querySelector('.pdmux-row')?.classList.contains('pdmux-stale')).toBe(false);
	});
});
