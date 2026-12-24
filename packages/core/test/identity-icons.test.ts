import { describe, expect, it } from 'vitest';
import { HOST_ICON_KEYS, hostIconKey, iconLabel, sessionIconKey } from '../src/identity-icons.js';

describe('[TC-PDHOST-133] local icon selection', () => {
	it('uses a known preset or the last reported system and only offers named presets', () => {
		for (const key of HOST_ICON_KEYS) {
			expect(iconLabel(key)).not.toBe('');
			expect(hostIconKey({ os: 'linux', iconMode: 'preset', iconKey: key })).toBe(key);
		}
		expect(hostIconKey({ os: 'linux', distributionId: 'debian', iconMode: 'upload', iconKey: 'desktop' })).toBe('debian');
		expect(hostIconKey({ os: 'linux', distributionId: 'opensuse-leap' })).toBe('opensuse');
		expect(hostIconKey({ os: 'linux', distributionId: 'constructor' })).toBe('linux');
		expect(hostIconKey({ os: 'darwin', iconKey: 'server', iconMode: 'auto' })).toBe('macos');
		expect(hostIconKey({ os: 'windows', iconMode: 'preset', iconKey: '../../' })).toBe('windows');
		expect(hostIconKey({})).toBe('server');
	});

	it('uses a matched profile before the wrapper name, then the foreground or shell', () => {
		const base = { shell: 'Zsh', foregroundProgram: 'node' };
		for (const profile of ['claude', 'codex', 'opencode', 'gemini']) {
			expect(sessionIconKey({ ...base, activity: { profile } })).toBe(profile);
		}
		expect(sessionIconKey(base)).toBe('node');
		expect(sessionIconKey({ ...base, foregroundProgram: 'sleep' })).toBe('zsh');
		expect(sessionIconKey({ shell: 'pwsh.exe', foregroundProgram: 'VIM.EXE' })).toBe('vim');
		expect(sessionIconKey({ activity: { program: 'python3.14' } })).toBe('python');
		expect(sessionIconKey({ activity: { profile: 'constructor' } })).toBe('ai');
		expect(sessionIconKey({ shell: '__proto__' })).toBe('terminal');
		expect(sessionIconKey(base, false)).toBe('terminal');
		expect(sessionIconKey(null)).toBe('terminal');
	});
});
