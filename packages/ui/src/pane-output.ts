/**
 * Whether a pane's output window (`TerminalHistory`) is open. The window is drawn inside its pane and yet
 * lies over the whole page, so a consumer that asks what is on screen cannot find it by watching the body,
 * and watching the panes would run for every change of a terminal. The window says so itself.
 */
let open = 0;
const watchers = new Set<() => void>();

function changed(by: 1 | -1): void {
	open += by;
	for (const watcher of [...watchers]) watcher();
}

export function paneOutputOpen(): boolean {
	return open > 0;
}

/** Calls `watcher` whenever an output window opened or closed. Returns the end of it. */
export function watchPaneOutput(watcher: () => void): () => void {
	watchers.add(watcher);
	return () => void watchers.delete(watcher);
}

/** One output window is open until the returned function is called. */
export function holdPaneOutput(): () => void {
	let held = true;
	changed(1);
	return () => {
		if (!held) return;
		held = false;
		changed(-1);
	};
}
