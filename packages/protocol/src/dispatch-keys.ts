/**
 * The keys a `dispatch` with action `keys` may press, and the key an AI profile names
 * as its interrupt.
 *
 * ⚠ A CLOSED LIST ON PURPOSE. Each name maps to a tmux key name on one backend and to
 * the bytes a terminal sends on the other; a name the agent cannot map would be a key
 * it silently does not press. A newer key is an addition here and in the agent at once.
 * Digits and `y`/`n` are here because that is how CLIs number and confirm a choice.
 */
export const DISPATCH_KEYS = [
	'enter',
	'escape',
	'tab',
	'backtab',
	'up',
	'down',
	'left',
	'right',
	'space',
	'backspace',
	'ctrl-c',
	'0',
	'1',
	'2',
	'3',
	'4',
	'5',
	'6',
	'7',
	'8',
	'9',
	'y',
	'n',
] as const;
export type DispatchKey = (typeof DISPATCH_KEYS)[number];
