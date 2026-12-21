/**
 * Putting a picture into a terminal: what may be pasted, where Ctrl+V is a paste, and when to ask first.
 *
 * A coding CLI attaches a picture when the path of one is pasted into it. `session-picture.ts` says what a
 * picture is; this says what happens at the terminal once it is on the host.
 */
import { AI_PROGRAM_IDS } from './ai-programs.js';
import type { SessionActivity } from './session-activity.js';
import type { TerminalKeyEvent } from './terminal-keys.js';

/** Control characters, line separators, and half of a character written as two. */
const UNPASTABLE = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const WINDOWS = /^[A-Za-z]:[\\/]/;

/**
 * The path of a stored picture as the text that is pasted, or null when it must not be pasted.
 *
 * ⚠ THE PATH IS TEXT FROM THE HOST. A line end in it would be an Enter and an escape a key press, so a path
 * with one goes nowhere, and neither does anything that is no absolute path.
 *
 * ⚠ NOTHING BEFORE IT, NOTHING AFTER IT, ONE PATH IN A PASTE. Measured with Claude Code 2.1.353 and Codex
 * 0.179.0 (2026-12-20): both attach a path that is the whole paste, and two pastes one after another. Two paths
 * in one paste stay text in Codex, a path with words around it stays text in Claude Code, and an unescaped
 * space makes it text in Codex. A backslash is the one escape that both take.
 *
 * A Windows path is pasted as it is: a backslash there stands between folders and escapes nothing. (Not
 * measured with a CLI on Windows.)
 */
export function picturePathText(path: string): string | null {
	if (UNPASTABLE.test(path)) return null;
	if (WINDOWS.test(path)) return path;
	// Whatever a shell or a CLI's reader of paths could take for more than a letter of the name.
	return path.startsWith('/') ? path.replace(/[^A-Za-z0-9_./-]/gu, '\\$&') : null;
}

/**
 * Does one of the AI CLIs that pdmux ships a profile for (`AI_PROGRAM_IDS`) hold the terminal?
 *
 * ⚠ NOT KNOWN IS NO. A shell, an editor, a program of the person's own and an agent that says nothing all answer
 * no. The agent reports by process group, so an editor that an AI CLI opened inside its own still counts as the CLI.
 */
export function runsAiProgram(activity: SessionActivity | null | undefined): boolean {
	return (AI_PROGRAM_IDS as readonly (string | undefined)[]).includes(activity?.profile);
}

/** Ctrl+V and nothing else held. By its code too: with a Korean layout the key's name is not "v". */
export function isPasteChord(event: TerminalKeyEvent): boolean {
	if (!event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return false;
	return event.keyCode === 86 || event.key === 'v' || event.key === 'V';
}

/**
 * Programs that show another machine, a container or another account in the terminal. A file of this host is
 * not there, or cannot be read there. (`mosh` runs as `mosh-client`.)
 */
const ELSEWHERE: readonly (string | undefined)[] = ['ssh', 'mosh', 'mosh-client', 'docker', 'podman', 'kubectl', 'sudo', 'su'];

/** Whether the program in front may not be able to read a picture on this host. Asked before one is sent. */
export function showsElsewhere(activity: SessionActivity | null | undefined): boolean {
	return !activity?.profile && ELSEWHERE.includes(activity?.program);
}
