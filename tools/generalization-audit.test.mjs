// The audit reads what the repository would PUBLISH. A file marked skip-worktree is a
// local copy git will not commit (a machine-local dev URL in `.podokit/dev.json` is the
// case that made this necessary), so for it the audit must read the index copy — and
// for every other tracked file it keeps reading the working tree, so a leak is caught
// before it is staged.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const AUDIT = resolve(import.meta.dirname, 'generalization-audit.mjs');
// Assembled at run time: written out whole, this file would be a hit itself.
const LEAK = `https://lab-box.${['podosoft', 'io'].join('.')}`;

// A clean environment for the child git: a hook (pre-push) exports GIT_DIR and friends,
// and a child that inherited them would act on the calling repository instead.
function cleanEnv() {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
	return env;
}

function git(dir, ...args) {
	const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: cleanEnv() });
	if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout;
}

function repo() {
	const dir = mkdtempSync(join(tmpdir(), 'pdmux-audit-'));
	git(dir, 'init', '-q');
	git(dir, 'config', 'user.name', 'audit test');
	git(dir, 'config', 'user.email', 'audit@test.invalid');
	return dir;
}

// Each test runs the whole audit over this repository (the first one twice), which takes
// about 1.5 s on an idle machine. At load 9 on 8 CPUs, right after preflight's Go suite,
// the first test passed bun's 5 s default and failed with an empty report. 30 s leaves
// room for a busy machine and still ends a hung child.
const AUDIT_TIMEOUT_MS = 30_000;

function hitsIn(dir, file) {
	const r = spawnSync('bun', [AUDIT, '--json', '--extra-root', dir], { encoding: 'utf8', env: cleanEnv() });
	const report = JSON.parse(r.stdout);
	return (report.hits ?? []).filter((hit) => hit.file === file && hit.term.endsWith(LEAK.slice('https://lab-box'.length)));
}

describe('generalization audit and skip-worktree', () => {
	test('a skip-worktree file is read from the index, not the local copy', () => {
		const dir = repo();
		try {
			writeFileSync(join(dir, 'probe-dev.json'), '{"hostname":"app.localhost"}\n');
			git(dir, 'add', 'probe-dev.json');
			git(dir, 'commit', '-qm', 'probe');
			writeFileSync(join(dir, 'probe-dev.json'), `{"hostname":"app.localhost","publicUrl":"${LEAK}"}\n`);

			// Modified but not skip-worktree: about to be committed, so it is a hit.
			expect(hitsIn(dir, 'probe-dev.json')).toHaveLength(1);

			// skip-worktree: git will not commit the local copy, and the index is clean.
			git(dir, 'update-index', '--skip-worktree', 'probe-dev.json');
			expect(hitsIn(dir, 'probe-dev.json')).toHaveLength(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, AUDIT_TIMEOUT_MS);

	test('skip-worktree does not hide what the index would publish', () => {
		const dir = repo();
		try {
			writeFileSync(join(dir, 'probe-dev.json'), `{"publicUrl":"${LEAK}"}\n`);
			git(dir, 'add', 'probe-dev.json');
			git(dir, 'commit', '-qm', 'probe');
			writeFileSync(join(dir, 'probe-dev.json'), '{"hostname":"app.localhost"}\n');
			git(dir, 'update-index', '--skip-worktree', 'probe-dev.json');
			expect(hitsIn(dir, 'probe-dev.json')).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, AUDIT_TIMEOUT_MS);
});
