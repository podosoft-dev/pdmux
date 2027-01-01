/**
 * The seam between a terminal pane and whatever carries its bytes.
 *
 * WHY AN INTERFACE: transport is an application concern (a WebSocket to a gateway, a
 * local pty, a recorded session for a demo). A component that dialled a socket
 * itself could not be installed anywhere else, and could not be tested without one.
 */

/** What a pane asks for when it mounts. */
export interface TerminalOpenTarget {
	backend?: 'native' | 'tmux';
	sessionId?: string;
 tmuxId?: string;
	intent?: 'create' | 'attach' | 'ensure';
	/**
	 * Layout slot id. ⚠ Not an id of the terminal: a slot holds one after another, and a closed one may still be
	 * heard from. An adapter that addresses terminals by id gives each `open` one of its own.
	 */
	slotId: string;
	hostId: string;
	kind: 'session' | 'shell';
	/** Session name for `kind: 'session'`; absent for a bare shell. */
	session?: string;
	cols: number;
	rows: number;
	/**
	 * The app shows this pane read only (a team shares it with this person to view). Wording only: what the
	 * adapter writes into the pane must not offer what a viewer cannot do. Never sent to the host; the
	 * server decides the pane's level and refuses a viewer's input whatever this says.
	 */
	readOnly?: boolean;
}

/** A live terminal. Every listener returns its own unsubscribe. */
export interface TerminalViewport { x: number; y: number; cols: number; rows: number; canvasCols: number; canvasRows: number; follow: boolean; alternate?: boolean; history?: number }

/**
 * The session's real size, and whether THIS viewer is the one that sets it (its size owner).
 * A terminal has one size however many screens show it: the owner's box sizes it, and every
 * other viewer shows the session at that size.
 */
export interface TerminalSize { cols: number; rows: number; owner: boolean }

/** What the server says about an open pane's access (`TerminalConnection.onAccess`). */
export type TerminalAccess = 'read-only' | 'ended';

/**
 * One mouse report in the older encoding, for a program that asked for the mouse without SGR.
 * Numbers, because from column 96 on the bytes they become are no text (`parseMouseReport`).
 */
export interface TerminalMouse {
	/** The button with its modifier, motion and wheel bits. */
	button: number;
	/** Column and row, from 1. */
	x: number;
	y: number;
}

export interface TerminalConnection {
	/**
	 * The tmux session this pane is on, as the layout now knows it: its id, and its name
	 * when that changed (a rename made through pdmux). A reconnect sends the pair, and
	 * the host only joins a tmux session whose id and name both match.
	 */
	resolveTmuxSession?(id: string, name?: string): void;
	scrollHistory?(delta: number): void;
	viewport?(x: number, y: number, follow?: boolean): void;
	onViewport?(listener: (viewport: TerminalViewport) => void): () => void;
	onSession?(listener: (sessionId: string) => void): () => void;
	/**
	 * The host reopened this terminal as a NEW shell under its saved identity because
	 * the machine restarted. The programs that were running are gone; the pane says so.
	 */
	onRestored?(listener: (restored: { reason: 'reboot' }) => void): () => void;
	/**
	 * The host has no session behind this pane's saved identity and could not reopen it
	 * (`SESSION_NOT_FOUND`). Fired before `onExit`. A native pane then offers to open a new
	 * session under the same name — only when the person asks, never by itself.
	 */
	onMissing?(listener: () => void): () => void;
	/**
	 * The server changed what this person may do in this open pane. `read-only`: a team share went down
	 * to view, and the pane stays read-only until it is opened again (the server never widens an open
	 * pane). `ended`: the share that let it open is gone; fired before `onExit`, and the session goes on.
	 */
	onAccess?(listener: (access: TerminalAccess) => void): () => void;
	send(data: string, source?: 'wheel'): void;
	/**
	 * Whether what is sent now can leave at all. A key typed into a connection that is away is one
	 * key; pasted text would be gone with nothing on screen to say so, so it is asked first. Absent
	 * where the transport cannot tell.
	 */
	canSend?(): boolean;
	/**
	 * Send one mouse report in the older encoding. Drops it where the host does not take one, and is
	 * absent where the transport has no frame for it: sent as text it would reach the program as
	 * other characters.
	 */
	mouse?(report: TerminalMouse): void;
	/**
	 * This pane's box changed. It states how big this viewer is; it sizes the session only when
	 * this viewer already owns it (typing makes a viewer the owner). Focus, a reattach and coming
	 * back into view are not box changes and send nothing.
	 */
	resize(cols: number, rows: number): void;
	/**
	 * "Fit to this screen": make this viewer the session's size owner, sized to its current box.
	 * Absent where the transport cannot ask for it.
	 */
	take?(): void;
	/**
	 * The session's real size and whether this viewer owns it, from the host. `null` means not
	 * known: none reported yet (an older host never reports it) or the socket dropped since. A
	 * pane shows nothing about the size until it knows.
	 */
	onSize?(listener: (size: TerminalSize | null) => void): () => void;
	onData(listener: (data: string) => void): () => void;
	onExit(listener: (code: number | null) => void): () => void;
	close(): void;
}

export interface TerminalAdapter {
	open(target: TerminalOpenTarget): TerminalConnection | Promise<TerminalConnection>;
}

/**
 * A self-contained adapter that echoes what it is given.
 *
 * It ships with the package so a pane can be demoed and tested with no server at
 * all — the alternative is a component nobody can render outside the app it came
 * from, which is how UI packages rot.
 */
export class EchoTerminalAdapter implements TerminalAdapter {
	private readonly banner: (target: TerminalOpenTarget) => string;

	constructor(options: { banner?: (target: TerminalOpenTarget) => string } = {}) {
		this.banner =
			options.banner ??
			((target) =>
				`pdmux echo terminal — ${target.kind === 'shell' ? 'shell' : (target.session ?? 'session')}\r\n$ `);
	}

	open(target: TerminalOpenTarget): TerminalConnection {
		const data = new Set<(chunk: string) => void>();
		const exit = new Set<(code: number | null) => void>();
		// Output produced before anyone subscribed. A caller can only attach its
		// listener after `open()` returns, so without this buffer the banner (and
		// anything a real transport replayed on connect) would be lost.
		let buffered = '';
		let closed = false;
		const emit = (chunk: string): void => {
			if (!data.size) {
				buffered += chunk;
				return;
			}
			for (const listener of data) listener(chunk);
		};
		queueMicrotask(() => {
			if (!closed) emit(this.banner(target));
		});
		return {
			send(chunk: string): void {
				if (closed) return;
				// A carriage return is echoed as CRLF, the way a pty in cooked mode does —
				// otherwise every "command" overwrites the previous line.
				emit(chunk === '\r' ? '\r\n$ ' : chunk);
			},
			resize(): void {
				/* nothing to resize: the echo has no remote geometry */
			},
			onData(listener): () => void {
				data.add(listener);
				if (buffered) {
					const pending = buffered;
					buffered = '';
					listener(pending);
				}
				return () => data.delete(listener);
			},
			onExit(listener): () => void {
				exit.add(listener);
				return () => exit.delete(listener);
			},
			close(): void {
				if (closed) return;
				closed = true;
				for (const listener of exit) listener(0);
				data.clear();
				exit.clear();
			},
		};
	}
}
