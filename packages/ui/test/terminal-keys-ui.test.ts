import { render } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { HELPER_KEY_SETS, HELPER_LIFT_KEYS, HELPER_REPEAT_KEYS } from '@pdmux/core';
import english from '../../../apps/web/src/lib/i18n/catalogs/app/en.json';
import korean from '../../../apps/web/src/lib/i18n/catalogs/app/ko.json';
import TerminalKeyBar from '../src/components/TerminalKeyBar.svelte';

/**
 * ⚠ EVERY CONTROL ON THIS ROW MUST ANSWER `pointerdown`, NOT `click`, AND CARRY
 * `tabindex="-1"`.
 *
 * A button that takes focus takes it FROM the terminal's hidden textarea, and both iOS and
 * Android close the software keyboard the instant the focused element stops being editable
 * — the row would dismiss the very keyboard it exists to serve. This is the contract the
 * whole feature rests on, so it is asserted on every control rather than sampled.
 */
function fire(el: Element, type: string, init: Record<string, number> = {}): boolean {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.assign(event, init);
	el.dispatchEvent(event);
	return event.defaultPrevented;
}
const firePointerDown = (el: Element): boolean => fire(el, 'pointerdown');

/**
 * jsdom lays nothing out, so the row's width is a number the test owns. `clientWidth` is read
 * from the stub and a resize is announced to the observer the component installed, the way a
 * browser would.
 */
let rowWidth = 0;
const observers: Array<() => void> = [];

beforeEach(() => {
	rowWidth = 0;
	observers.length = 0;
	vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => rowWidth);
	vi.stubGlobal(
		'ResizeObserver',
		class {
			constructor(callback: () => void) {
				observers.push(callback);
			}
			observe(): void {}
			disconnect(): void {}
		},
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function resize(width: number): Promise<void> {
	rowWidth = width;
	for (const notify of observers) notify();
	await tick();
}

async function renderAt(width: number, props: Record<string, unknown> = {}) {
	rowWidth = width;
	const view = render(TerminalKeyBar, { props });
	await tick();
	return view;
}

const faces = (container: HTMLElement): string[] =>
	[...container.querySelectorAll('[data-pdmux-key]')].map((el) => el.getAttribute('data-pdmux-key') ?? '');
const turnButton = (container: HTMLElement): HTMLElement | null => container.querySelector('[data-pdmux-keyset-next]');
const turn = async (container: HTMLElement): Promise<void> => {
	firePointerDown(turnButton(container) as HTMLElement);
	await tick();
};
const showing = (container: HTMLElement): string[] =>
	((container.querySelector('[data-pdmux-keys]') as HTMLElement).dataset.pdmuxKeysets ?? '').split(' ');
const keyOf = (container: HTMLElement, id: string): HTMLElement =>
	container.querySelector(`[data-pdmux-key="${id}"]`) as HTMLElement;

describe('[TC-PDUI-178] the key row answers a press without stealing focus', () => {
	it('sends a key on pointerdown and prevents the default', async () => {
		const onKey = vi.fn();
		const { container } = await renderAt(320, { onKey });
		expect(firePointerDown(keyOf(container, 'esc')), 'the press did not preventDefault — the keyboard will close').toBe(true);
		expect(onKey).toHaveBeenCalledWith('esc');
	});

	it('never lets any control take focus, on any screen', async () => {
		const { container } = await renderAt(320);
		for (let visit = 0; visit < HELPER_KEY_SETS.length; visit += 1) {
			const controls = [...container.querySelectorAll('button')];
			expect(controls.length).toBeGreaterThan(0);
			for (const control of controls) {
				expect(control.getAttribute('tabindex'), `${control.dataset.testid} is focusable`).toBe('-1');
			}
			expect(firePointerDown(turnButton(container) as HTMLElement), 'the page turn did not preventDefault').toBe(true);
			await tick();
		}
	});

	it('turns the page from a control that is not itself a key', async () => {
		// It carries no `data-pdmux-key`, so nothing can mistake it for one and send it.
		const onKey = vi.fn();
		const { container } = await renderAt(320, { onKey });
		const button = turnButton(container) as HTMLElement;
		expect(button.hasAttribute('data-pdmux-key')).toBe(false);
		expect(firePointerDown(button)).toBe(true);
		expect(onKey, 'the page turn sent a key to the terminal').not.toHaveBeenCalled();
	});

	it('gives the keys no long-press menu', async () => {
		const { container } = await renderAt(320);
		for (const button of container.querySelectorAll('button')) {
			expect(fire(button, 'contextmenu'), `${button.dataset.testid} opens a context menu`).toBe(true);
		}
	});
});

describe('[TC-PDUI-179] the row reaches every key a phone cannot type', () => {
	/**
	 * ⚠ THE ROW IS THE ONLY PATH, so the guarantee is asserted over the UNION of the screens
	 * rather than over what happens to be on screen.
	 */
	const reachable = async (container: HTMLElement): Promise<Set<string>> => {
		const seen = new Set<string>();
		for (let visit = 0; visit < HELPER_KEY_SETS.length; visit += 1) {
			for (const id of faces(container)) seen.add(id);
			if (!turnButton(container)) break;
			await turn(container);
		}
		return seen;
	};

	it('offers Shift+Tab, the editing keys, and the movement keys somewhere in the cycle', async () => {
		const { container } = await renderAt(320);
		const keys = await reachable(container);
		for (const key of ['shiftTab', 'tab', 'enter', 'paste', 'home', 'end', 'pageUp', 'pageDown', 'slash', 'pipe', 'tilde']) {
			expect(keys.has(key), `${key} is unreachable from a phone`).toBe(true);
		}
		// Backspace is the phone keyboard's own key.
		expect(keys.has('backspace')).toBe(false);
	});

	it('can still interrupt — ^C is reachable, and sent whole rather than armed', async () => {
		const onKey = vi.fn();
		const { container } = await renderAt(1100, { onKey });
		expect(faces(container)).toContain('ctrlC');
		expect(firePointerDown(keyOf(container, 'ctrlC'))).toBe(true);
		expect(onKey).toHaveBeenCalledWith('ctrlC');
	});

	it('never offers the ctrl latch, on any page', async () => {
		const { container } = await renderAt(1100);
		expect(container.querySelector('[data-pdmux-key="ctrl"]')).toBeNull();
	});

	it('gives every key a spoken name', async () => {
		// `^C` reads as "caret C" and means nothing aloud; `←` reads as nothing at all.
		const { container } = await renderAt(1100);
		expect(faces(container)).toHaveLength(21);
		for (const key of container.querySelectorAll('[data-pdmux-key]')) {
			expect((key.getAttribute('aria-label') ?? '').length, `${key.getAttribute('data-pdmux-key')}`).toBeGreaterThan(1);
		}
	});
});

/**
 * The row turns IN PLACE — there is no popover, and that is the point.
 *
 * REPORTED FROM A PHONE, TWICE. First "the special-key popup covers too much of the screen";
 * then, after the row cycled four pages of five, that Shift+Tab took two taps, Ctrl+C four,
 * and Enter sat on the second page so a CLI's yes/no question could not be answered without
 * opening the phone's keyboard.
 */
describe('[TC-PDUI-197] the row turns to the next page, keys first and the button last', () => {
	it('draws no popover, ever — the row is the panel', async () => {
		const { container } = await renderAt(320);
		for (let visit = 0; visit < HELPER_KEY_SETS.length; visit += 1) {
			expect(container.querySelector('[data-pdmux-popover]'), 'a popover came back').toBeNull();
			expect(container.querySelectorAll('[data-pdmux-keys]')).toHaveLength(1);
			for (const control of container.querySelectorAll('button')) {
				expect(control.closest('[data-pdmux-keys]'), 'a control escaped the row').not.toBeNull();
			}
			await turn(container);
		}
	});

	it('[TC-PDTERM-236] puts the page button last, with one dot per screen and the current one filled', async () => {
		const { container } = await renderAt(320);
		const cells = [...container.querySelectorAll('[data-pdmux-keys] > button')];
		expect(cells.at(-1), 'the page button is not the last cell').toBe(turnButton(container));
		expect(cells).toHaveLength(8);
		const dots = () => [...container.querySelectorAll('.pdmux-key-dot')].map((dot) => dot.hasAttribute('data-on'));
		expect(dots()).toEqual([true, false, false]);
		await turn(container);
		expect(dots()).toEqual([false, true, false]);
		await turn(container);
		expect(dots()).toEqual([false, false, true]);
	});

	it('[TC-PDTERM-236] shows one page per turn and wraps from the last back to the first', async () => {
		const { container } = await renderAt(320);
		const seen: string[][] = [];
		for (let visit = 0; visit < HELPER_KEY_SETS.length; visit += 1) {
			seen.push(showing(container));
			// Exactly this page's keys are on the row — no leftovers from the page before.
			expect(faces(container)).toEqual([...(HELPER_KEY_SETS[visit]?.keys ?? [])]);
			await turn(container);
		}
		expect(seen).toEqual(HELPER_KEY_SETS.map((set) => [set.id]));
		// ⚠ AND IT WRAPS: a button that stops on the last page does nothing there.
		expect(showing(container), 'the page turn stopped instead of wrapping').toEqual([HELPER_KEY_SETS[0]?.id]);
	});

	it('[TC-PDTERM-236] names the page it will bring, in its spoken label', async () => {
		const { container } = await renderAt(320, { t: (key: string, fallback: string) => (key.startsWith('pdmux.keys.set.') ? `page ${key.split('.').pop()}` : fallback) });
		const label = () => turnButton(container)?.getAttribute('aria-label') ?? '';
		expect(label()).toContain('page control');
		await turn(container);
		expect(label()).toContain('page move');
		await turn(container);
		expect(label()).toContain('page main');
	});

	it('[TC-PDTERM-235] opens on the first page, so esc, Shift+Tab, the arrows and Enter cost no turn', async () => {
		const { container } = await renderAt(320);
		expect(faces(container)).toEqual(['esc', 'shiftTab', 'left', 'down', 'up', 'right', 'enter']);
	});

	it('[TC-PDTERM-235] draws Shift+Tab as the word, not an icon', async () => {
		const { container } = await renderAt(320);
		const key = keyOf(container, 'shiftTab');
		expect(key.textContent?.trim()).toBe('⇧tab');
		expect(key.querySelector('svg')).toBeNull();
		expect(key.getAttribute('aria-label')).toBe('Shift Tab');
	});

	it('says which pages are showing, for a reader that cannot see the keys', async () => {
		const { container } = await renderAt(320);
		const names: string[] = [];
		for (let visit = 0; visit < HELPER_KEY_SETS.length; visit += 1) {
			const live = container.querySelector('[data-testid="terminal-keyset-name"]') as HTMLElement;
			expect(live.getAttribute('aria-live'), 'the page name is not announced on change').toBe('polite');
			names.push(live.textContent ?? '');
			await turn(container);
		}
		expect(new Set(names).size, 'two pages announce the same name').toBe(HELPER_KEY_SETS.length);
	});

	it('sends the key the page is showing, not the one the position used to hold', async () => {
		const onKey = vi.fn();
		const { container } = await renderAt(320, { onKey });
		await turn(container);
		firePointerDown(container.querySelectorAll('[data-pdmux-key]')[1] as HTMLElement);
		expect(onKey).toHaveBeenCalledWith(HELPER_KEY_SETS[1]?.keys[1]);
	});
});

describe('[TC-PDTERM-237] the row shows as many whole pages as leave every key 44px wide', () => {
	it('shows one page and the button at 320 and 390, and before it is measured', async () => {
		for (const width of [0, 320, 390]) {
			const { container, unmount } = await renderAt(width);
			expect(showing(container), `width ${width}`).toHaveLength(1);
			expect(turnButton(container), `width ${width}`).not.toBeNull();
			unmount();
		}
	});

	it('shows two pages side by side on an unfolded foldable pane, and still has the button', async () => {
		const { container } = await renderAt(834);
		expect(showing(container)).toEqual(['main', 'control']);
		expect(faces(container)).toHaveLength(14);
		expect(turnButton(container)).not.toBeNull();
		expect(container.querySelectorAll('.pdmux-key-dot')).toHaveLength(2);
		// The last screen holds the page that was left over.
		await turn(container);
		expect(showing(container)).toEqual(['move']);
	});

	it('draws no page button when every page fits', async () => {
		const { container } = await renderAt(1100);
		expect(showing(container)).toEqual(['main', 'control', 'move']);
		expect(turnButton(container)).toBeNull();
	});

	it('counts only whole pages: a width one cell short does not widen the row', async () => {
		// 21 cells need 21 * 48 + 4 = 1012px. 1011 holds only two pages and the button.
		const short = await renderAt(1011);
		expect(showing(short.container)).toEqual(['main', 'control']);
		short.unmount();
		const whole = await renderAt(1012);
		expect(showing(whole.container)).toEqual(['main', 'control', 'move']);
	});

	it('keeps the page that was showing across a resize, when it still exists', async () => {
		const { container } = await renderAt(320);
		await turn(container);
		expect(showing(container)).toEqual(['control']);
		await resize(834);
		expect(showing(container), 'the control page left the screen on a resize').toContain('control');
		await resize(320);
		expect(showing(container)).toEqual(['control']);
		// Rotating to a width that fits all of them, and back, ends where it started.
		await resize(1100);
		expect(showing(container)).toEqual(['main', 'control', 'move']);
		await resize(390);
		expect(showing(container), 'the page that was showing was lost').toEqual(['control']);
	});
});

describe('[TC-PDTERM-238] arrows and the page keys repeat while held, and nothing else does', () => {
	beforeEach(() => vi.useFakeTimers());

	const heldKey = async (id: string, width = 1100) => {
		const onKey = vi.fn();
		const view = await renderAt(width, { onKey });
		const key = keyOf(view.container, id);
		return { ...view, onKey, key };
	};

	it('repeats an arrow after 400ms, then every 100ms, until the finger lifts', async () => {
		const { key, onKey } = await heldKey('left');
		fire(key, 'pointerdown');
		expect(onKey).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(399);
		expect(onKey, 'repeated before 400ms').toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		expect(onKey).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(300);
		expect(onKey).toHaveBeenCalledTimes(5);
		fire(key, 'pointerup');
		vi.advanceTimersByTime(1000);
		expect(onKey, 'kept repeating after the finger lifted').toHaveBeenCalledTimes(5);
		expect(onKey).toHaveBeenLastCalledWith('left');
	});

	it('repeats exactly the keys the table names', async () => {
		for (const set of HELPER_KEY_SETS) {
			for (const id of set.keys) {
				const { key, onKey, unmount } = await heldKey(id);
				fire(key, 'pointerdown');
				vi.advanceTimersByTime(1000);
				// Paste waits for the finger to lift; every other key has been pressed once.
				const expected = HELPER_REPEAT_KEYS.has(id) ? 1 + 1 + 6 : HELPER_LIFT_KEYS.has(id) ? 0 : 1;
				expect(onKey, `${id}`).toHaveBeenCalledTimes(expected);
				fire(key, 'pointerup');
				unmount();
			}
		}
	});

	it('stops on cancel, on a lost capture, and on moving off the key', async () => {
		for (const stop of [
			(key: HTMLElement) => fire(key, 'pointercancel'),
			(key: HTMLElement) => fire(key, 'lostpointercapture'),
			// The browser says it at the document when the key that had the capture is gone.
			() => document.dispatchEvent(new Event('lostpointercapture')),
			// A touch pointer is captured by the key it landed on: no leave event, only moves.
			(key: HTMLElement) => fire(key, 'pointermove', { clientX: 500, clientY: 500 }),
			// A mouse is not: the move arrives at whatever is under it now.
			() => fire(document.body, 'pointermove', { clientX: 500, clientY: 500 }),
		]) {
			const { key, onKey, unmount } = await heldKey('down');
			vi.spyOn(key, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 40, top: 0, bottom: 44, width: 40, height: 44, x: 0, y: 0, toJSON: () => ({}) });
			fire(key, 'pointerdown');
			vi.advanceTimersByTime(450);
			expect(onKey).toHaveBeenCalledTimes(2);
			stop(key);
			vi.advanceTimersByTime(1000);
			expect(onKey).toHaveBeenCalledTimes(2);
			unmount();
		}
	});

	it('keeps repeating while the finger moves inside the key', async () => {
		const { key, onKey } = await heldKey('down');
		vi.spyOn(key, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 40, top: 0, bottom: 44, width: 40, height: 44, x: 0, y: 0, toJSON: () => ({}) });
		fire(key, 'pointerdown');
		fire(key, 'pointermove', { clientX: 20, clientY: 20 });
		vi.advanceTimersByTime(500);
		expect(onKey).toHaveBeenCalledTimes(3);
	});

	it('is ended by the finger that holds it, not by another one', async () => {
		const { key, onKey } = await heldKey('down');
		vi.spyOn(key, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 40, top: 0, bottom: 44, width: 40, height: 44, x: 0, y: 0, toJSON: () => ({}) });
		fire(key, 'pointerdown', { pointerId: 1 });
		fire(document.body, 'pointermove', { pointerId: 2, clientX: 500, clientY: 500 });
		fire(document.body, 'pointerup', { pointerId: 2 });
		vi.advanceTimersByTime(450);
		expect(onKey).toHaveBeenCalledTimes(2);
		// Wherever it lifts: the key may not be there any more.
		fire(document.body, 'pointerup', { pointerId: 1 });
		vi.advanceTimersByTime(1000);
		expect(onKey).toHaveBeenCalledTimes(2);
	});

	it('stops when the row changes under the finger, also when the key is gone and never hears it lift', async () => {
		for (const [id, from, change, stays] of [
			// A foldable closed while `pgdn` is held: its page leaves the row.
			['pageDown', 1100, () => resize(390), false],
			['right', 390, () => resize(834), true],
			['right', 834, () => resize(1100), true],
		] as const) {
			const { container, key, onKey, unmount } = await heldKey(id, from);
			fire(key, 'pointerdown');
			vi.advanceTimersByTime(450);
			expect(onKey).toHaveBeenCalledTimes(2);
			await change();
			expect(container.contains(key), `${id} from ${from}px`).toBe(stays);
			vi.advanceTimersByTime(1000);
			expect(onKey, `${id} from ${from}px went on`).toHaveBeenCalledTimes(2);
			unmount();
		}
	});

	it('goes on through a resize that changes none of the keys', async () => {
		const { key, onKey } = await heldKey('left', 390);
		fire(key, 'pointerdown');
		await resize(400);
		vi.advanceTimersByTime(450);
		expect(onKey).toHaveBeenCalledTimes(2);
	});

	it('stops when the caller gives the row other keys', async () => {
		const { key, onKey, rerender } = await heldKey('left', 390);
		fire(key, 'pointerdown');
		await rerender({ sets: [{ id: 'main', keys: ['left', 'right'] }] });
		vi.advanceTimersByTime(1000);
		expect(onKey).toHaveBeenCalledTimes(1);
	});

	it('stops when the window loses the focus', async () => {
		const { key, onKey } = await heldKey('right');
		fire(key, 'pointerdown');
		vi.advanceTimersByTime(450);
		window.dispatchEvent(new Event('blur'));
		vi.advanceTimersByTime(1000);
		expect(onKey).toHaveBeenCalledTimes(2);
	});

	it('stops on a page turn', async () => {
		const { container, onKey } = await heldKey('right', 320);
		fire(keyOf(container, 'right'), 'pointerdown');
		vi.advanceTimersByTime(450);
		expect(onKey).toHaveBeenCalledTimes(2);
		await turn(container);
		vi.advanceTimersByTime(1000);
		expect(onKey).toHaveBeenCalledTimes(2);
	});

	it('stops on unmount', async () => {
		const { key, onKey, unmount } = await heldKey('right');
		fire(key, 'pointerdown');
		unmount();
		vi.advanceTimersByTime(1000);
		expect(onKey).toHaveBeenCalledTimes(1);
	});

	it('stops when the page is hidden', async () => {
		const { key, onKey } = await heldKey('right');
		fire(key, 'pointerdown');
		vi.advanceTimersByTime(450);
		expect(onKey).toHaveBeenCalledTimes(2);
		vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
		document.dispatchEvent(new Event('visibilitychange'));
		vi.advanceTimersByTime(1000);
		expect(onKey).toHaveBeenCalledTimes(2);
	});
});

describe('[TC-PDTERM-287] Paste is the first key of the second page', () => {
	it('is drawn as an icon, with a spoken name in both languages, and del is gone', async () => {
		for (const [catalogue, name] of [[english, 'Paste'], [korean, korean.pdmux.keys.paste]] as const) {
			const words = catalogue.pdmux.keys as unknown as Record<string, string>;
			const { container, unmount } = await renderAt(320, { t: (key: string, fallback: string) => words[key.replace('pdmux.keys.', '')] ?? fallback });
			await turn(container);
			expect(faces(container)).toEqual(['paste', 'tab', 'ctrlC', 'ctrlD', 'ctrlR', 'ctrlL', 'ctrlZ']);
			const key = keyOf(container, 'paste');
			expect(key.getAttribute('aria-label')).toBe(name);
			expect(key.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
			expect(key.textContent?.trim()).toBe('');
			unmount();
		}
		expect(korean.pdmux.keys.paste).not.toBe(english.pdmux.keys.paste);
	});
});

describe('[TC-PDTERM-288] Paste acts when the finger is lifted on it', () => {
	const BOX = { left: 100, right: 140, top: 10, bottom: 54, width: 40, height: 44, x: 100, y: 10, toJSON: () => ({}) };
	const ON = { clientX: 120, clientY: 30 };
	const pressed = async () => {
		const onKey = vi.fn();
		const view = await renderAt(834, { onKey });
		const key = keyOf(view.container, 'paste');
		vi.spyOn(key, 'getBoundingClientRect').mockReturnValue(BOX);
		expect(fire(key, 'pointerdown', { pointerId: 1, ...ON }), 'the press would take the focus').toBe(true);
		expect(onKey, 'it acted when the finger landed').not.toHaveBeenCalled();
		return { ...view, key, onKey };
	};

	it('calls once, inside the pointerup itself, also after the finger moved about on the key', async () => {
		const { key, onKey } = await pressed();
		fire(key, 'pointermove', { pointerId: 1, clientX: 500, clientY: 500 });
		fire(key, 'pointerup', { pointerId: 1, clientX: 139, clientY: 53 });
		expect(onKey.mock.calls).toEqual([['paste']]);
		fire(key, 'lostpointercapture', { pointerId: 1 });
		fire(key, 'pointerup', { pointerId: 1, ...ON });
		expect(onKey, 'one press called twice').toHaveBeenCalledTimes(1);
	});

	it('is no press when the finger lifts elsewhere, the press is cancelled, or the row changed', async () => {
		const ends: Record<string, (view: Awaited<ReturnType<typeof pressed>>) => unknown> = {
			// A touch is captured: the key itself hears the finger lift somewhere else.
			'lifted beside the key': ({ key }) => fire(key, 'pointerup', { pointerId: 1, clientX: 141, clientY: 30 }),
			'lifted above the row': ({ key }) => fire(key, 'pointerup', { pointerId: 1, clientX: 120, clientY: 9 }),
			'cancelled by a scroll': ({ key }) => fire(key, 'pointercancel', { pointerId: 1, ...ON }),
			'another finger': ({ key }) => fire(key, 'pointerup', { pointerId: 2, ...ON }),
			'the page turned': ({ container }) => turn(container),
			'the foldable closed': () => resize(390),
			'the window left': () => window.dispatchEvent(new Event('blur')),
			'the page hidden': () => {
				vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
				document.dispatchEvent(new Event('visibilitychange'));
			},
		};
		for (const [name, end] of Object.entries(ends)) {
			const view = await pressed();
			await end(view);
			if (name !== 'another finger') fire(document.body, 'pointerup', { pointerId: 1, ...ON });
			expect(view.onKey, name).not.toHaveBeenCalled();
			view.unmount();
			vi.restoreAllMocks();
			vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => rowWidth);
		}
	});

	it('is not pressed by a finger that landed on another key', async () => {
		const onKey = vi.fn();
		const { container } = await renderAt(834, { onKey });
		vi.spyOn(keyOf(container, 'paste'), 'getBoundingClientRect').mockReturnValue(BOX);
		fire(keyOf(container, 'tab'), 'pointerdown', { pointerId: 1 });
		fire(keyOf(container, 'tab'), 'pointerup', { pointerId: 1, ...ON });
		expect(onKey.mock.calls).toEqual([['tab']]);
	});
});

describe('[TC-PDTERM-239] the row has no scroll buttons', () => {
	it('draws none on any screen', async () => {
		const { container } = await renderAt(1100);
		expect(container.querySelector('[data-pdmux-scroll]')).toBeNull();
		expect(container.querySelector('[data-testid^="terminal-scroll"]')).toBeNull();
		const narrow = await renderAt(320);
		expect(narrow.container.querySelector('[data-pdmux-scroll]')).toBeNull();
	});
});
