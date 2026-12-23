import { describe, expect, it } from 'vitest';
import { HOST_CREDENTIAL_LIMITS, hostCredentialProblems, type HostCredentialInput } from '../src/index.js';

const HOST = '11111111-1111-4111-8111-111111111111';
const base: HostCredentialInput = { name: 'gh-token', kind: 'env', target: 'GH_TOKEN', value: 'gh_🔑_0123456789', targets: [{ tag: 'build' }] };
const codes = (input: Partial<HostCredentialInput>, stored = false): string[] => hostCredentialProblems({ ...base, ...input }, stored).map(({ field, code }) => `${field} ${code}`);
const file = (target: string): string[] => codes({ kind: 'file', target });

describe('host credentials: what may be stored', () => {
	it('[TC-PDHOST-089] refuses a bad name, variable or sign-in, and the variables that steer programs', () => {
		expect(codes({})).toEqual([]);
		for (const name of ['', 'Upper', '../x', 'a/b', 'clé', 'a'.repeat(49)]) expect([name, codes({ name })]).toEqual([name, ['name CREDENTIAL_NAME_INVALID']]);
		for (const target of ['', 'lower', '1A', 'A-B', 'A B', 'A=B', 'A'.repeat(65)]) expect([target, codes({ target })]).toEqual([target, ['target CREDENTIAL_ENV_INVALID']]);
		for (const target of ['PATH', 'HOME', 'SHELL', 'BASH_ENV', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PDMUX_TOKEN', 'GIT_SSH_COMMAND']) {
			expect([target, codes({ target })]).toEqual([target, ['target CREDENTIAL_NAME_REFUSED']]);
		}
		expect(codes({ target: 'A'.repeat(64) })).toEqual([]);
		expect(codes({ target: 'PATHS' })).toEqual([]);
		expect(codes({ kind: 'login', target: 'gh-token' })).toEqual([]);
		for (const target of ['gh auth login', 'constructor', '']) expect(codes({ kind: 'login', target })).toEqual(['target CREDENTIAL_LOGIN_INVALID']);
		expect(codes({ kind: 'other' as 'env' })).toEqual(['kind CREDENTIAL_KIND_INVALID']);
		expect(codes({ replaceExisting: true })).toEqual(['replaceExisting CREDENTIAL_SETTING_UNUSED']);
	});

	it('[TC-PDHOST-089] keeps a file below the home folder and out of the agent\'s own folders', () => {
		for (const target of ['', '.netrc', '~/.netrc', '.config/gh/hosts.yml', '.config/pdmuxed', 'ключ/clé']) expect([target, file(target)]).toEqual([target, []]);
		for (const target of ['/etc/passwd', '../x', '~/../x', 'a/../../x', 'a//b', 'a/', './a', '~root/x', '~', '.config/pdmux/agent.json', '.Config/PDMUX/agent.json', '.config/pdmux', '.local/state/pdmux/x']) {
			expect([target, file(target)]).toEqual([target, ['target CREDENTIAL_PATH_REFUSED']]);
		}
		for (const target of ['a\0b', 'a\nb', 'a\\b', 'a\u202eb', 'a\u200bb', '\ud800', '🔑'.repeat(256)]) expect(file(target)).toEqual(['target CREDENTIAL_PATH_INVALID']);
		expect(file('🔑'.repeat(255))).toEqual([]);
		expect(codes({ kind: 'file', target: '.netrc', replaceExisting: true })).toEqual([]);
	});

	it('[TC-PDHOST-089] counts a value in bytes at the top and characters at the bottom, and needs one unless one is stored', () => {
		const max = HOST_CREDENTIAL_LIMITS.valueBytes;
		expect(codes({ value: '🔑'.repeat(max / 4) })).toEqual([]);
		expect(codes({ value: `${'🔑'.repeat(max / 4)}x` })).toEqual(['value CREDENTIAL_VALUE_TOO_LONG']);
		expect(codes({ value: '🔑'.repeat(8) })).toEqual([]);
		// Fourteen UTF-16 units, seven characters.
		for (const value of ['', '🔑'.repeat(7), '1234567\n\n\n']) expect(codes({ value })).toEqual(['value CREDENTIAL_VALUE_TOO_SHORT']);
		for (const value of ['abcdefgh\0', 'abcdefgh\ud83d']) expect(codes({ value })).toEqual(['value CREDENTIAL_VALUE_INVALID']);
		expect(codes({ value: undefined })).toEqual(['value CREDENTIAL_VALUE_REQUIRED']);
		expect(codes({ value: undefined }, true)).toEqual([]);
		expect(codes({ value: '' }, true)).toEqual(['value CREDENTIAL_VALUE_TOO_SHORT']);
	});

	it('[TC-PDHOST-089] takes at most sixteen different targets', () => {
		const tags = (count: number) => Array.from({ length: count }, (_, index) => ({ tag: `t${index}` }));
		expect(codes({ targets: tags(16) })).toEqual([]);
		expect(codes({ targets: tags(17) })).toEqual(['targets CREDENTIAL_TARGETS_TOO_MANY']);
		expect(codes({ targets: [] })).toEqual([]);
		expect(codes({ targets: [{ tag: '🔑'.repeat(32) }] })).toEqual([]);
		for (const targets of [[{ tag: 'a' }, { tag: 'a' }], [{ hostId: HOST }, { hostId: HOST }], [{ tag: ' ' }], [{ tag: '🔑'.repeat(33) }]]) expect(codes({ targets })).toEqual(['targets CREDENTIAL_TARGETS_INVALID']);
	});
});
