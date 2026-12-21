/**
 * Whether what was asked for in one session may still go into the pane. A clipboard that asks the person and a
 * picture on its way both answer seconds later, and by then the pane may show another session or be off the screen.
 * `asked` is what the pane was connected to then, compared by identity.
 */
export function sameTerminal(asked: object, pane: { session: object | null; shown: boolean }): boolean {
	return asked === pane.session && pane.shown;
}
