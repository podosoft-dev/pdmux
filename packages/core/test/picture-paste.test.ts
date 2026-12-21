import { describe, expect, it } from 'vitest';
import { AI_PROGRAM_IDS } from '../src/ai-programs.js';
import { isPasteChord, picturePathText, runsAiProgram, showsElsewhere } from '../src/picture-paste.js';

describe('[TC-PDTERM-297] the path of a picture as it is pasted', () => {
	it('is the path itself, with nothing before or after it', () => {
		const path = '/home/ann/.cache/pdmux-images/20261220-093011-1a2b3c4d.png';
		expect(picturePathText(path)).toBe(path);
	});

	it('has a backslash before every character that could mean something else', () => {
		expect(picturePathText("/home/a b/it's $HOME;`x`&(y)\\z~#*\"|/p.png")).toBe("/home/a\\ b/it\\'s\\ \\$HOME\\;\\`x\\`\\&\\(y\\)\\\\z\\~\\#\\*\\\"\\|/p.png");
		// One backslash for one character, also where a character is written as two.
		expect(picturePathText('/\ud648/👩/p.png')).toBe('/\\\ud648/\\👩/p.png');
	});

	it.each([
		['a line end', '/home/a\nb/p.png'],
		['a carriage return', '/home/a\rb/p.png'],
		['an escape', '/home/\u001b[201~/p.png'],
		['an eight-bit escape', '/home/\u009b201~/p.png'],
		['a line separator', '/home/\u2028/p.png'],
		['half a character', '/home/\ud83d/p.png'],
		['a relative path', 'home/p.png'],
		['a home that the shell would have to fill in', '~/p.png'],
		['an address', 'https://example.com/p.png'],
		['a drive without a folder', 'C:p.png'],
		['nothing', ''],
	])('is no text at all for %s', (_name, path) => {
		expect(picturePathText(path)).toBeNull();
	});

	it('leaves a Windows path as it is, and refuses a control character in one', () => {
		expect(picturePathText('C:\\Users\\Ann B\\.cache\\pdmux-images\\p.png')).toBe('C:\\Users\\Ann B\\.cache\\pdmux-images\\p.png');
		expect(picturePathText('C:\\Users\\a\rb\\p.png')).toBeNull();
	});
});

describe('[TC-PDTERM-299] where Ctrl+V is a paste', () => {
	it('is where one of the AI CLIs that pdmux knows holds the terminal', () => {
		for (const profile of AI_PROGRAM_IDS) expect(runsAiProgram({ state: 'idle', profile, program: profile })).toBe(true);
		expect(runsAiProgram({ state: 'a state of a newer agent', profile: 'claude' })).toBe(true);
	});

	it('is not in a shell, an editor, a program of the person, or where nobody said', () => {
		expect(runsAiProgram({ state: 'shell' })).toBe(false);
		expect(runsAiProgram({ state: 'program', program: 'vim' })).toBe(false);
		// The name of the program alone is no AI CLI: the agent did not recognise it as one.
		expect(runsAiProgram({ state: 'program', program: 'claude' })).toBe(false);
		expect(runsAiProgram({ state: 'idle', profile: 'my-cli' })).toBe(false);
		expect(runsAiProgram(null)).toBe(false);
		expect(runsAiProgram(undefined)).toBe(false);
	});

	it('is Ctrl+V alone, by its code where a Korean layout gives it another name', () => {
		expect(isPasteChord({ key: 'v', keyCode: 86, ctrlKey: true })).toBe(true);
		expect(isPasteChord({ key: 'V', keyCode: 86, ctrlKey: true })).toBe(true);
		expect(isPasteChord({ key: 'ㅍ', keyCode: 86, ctrlKey: true })).toBe(true);
		expect(isPasteChord({ key: 'v', keyCode: 86 })).toBe(false);
		for (const also of ['shiftKey', 'altKey', 'metaKey'] as const) expect(isPasteChord({ key: 'v', keyCode: 86, ctrlKey: true, [also]: true })).toBe(false);
		// The key in that place on a Dvorak keyboard is another letter, and the browser pastes with the letter.
		expect(isPasteChord({ key: 'k', code: 'KeyV', keyCode: 75, ctrlKey: true })).toBe(false);
	});
});

describe('[TC-PDTERM-302] where the terminal shows another place', () => {
	it.each(['ssh', 'mosh', 'mosh-client', 'docker', 'podman', 'kubectl', 'sudo', 'su'])('%s does', (program) => {
		expect(showsElsewhere({ state: 'program', program })).toBe(true);
	});

	it('a shell, another program, an AI CLI and an agent that says nothing do not', () => {
		expect(showsElsewhere({ state: 'shell' })).toBe(false);
		expect(showsElsewhere({ state: 'program', program: 'sshd' })).toBe(false);
		expect(showsElsewhere({ state: 'idle', profile: 'claude', program: 'claude' })).toBe(false);
		expect(showsElsewhere(null)).toBe(false);
	});
});
