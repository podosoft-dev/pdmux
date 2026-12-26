import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { patternSites } from './helpers/pattern-sites';

/** Every file under `src`, subfolders too. */
function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return path.endsWith('.ts') ? [path] : [];
	});
}

function dynamicSites(): string[] {
	const root = join(__dirname, '..', 'src');
	return sourceFiles(root)
		.flatMap((path) => patternSites(relative(root, path), readFileSync(path, 'utf8')))
		.sort();
}

/* A tripwire against accident, not against intent: it finds the usual ways a pattern gets run; review is what stops hiding one. */
describe('core builds no regular expression from a pattern it was given', () => {
	it('[TC-PDFLOW-549] every non-literal pattern site is reviewed, and none of them matches an author pattern', () => {
		// Each entry was read and is fine, for the reason beside it. A new site must be added on purpose:
		// the answer for an author's pattern comes from the engine (`PatternAsk`), never from here.
		const reviewed: Record<string, string> = {
			// Compile-only checks: build the expression to see whether it is one, then drop it.
			"session-check.ts:new RegExp(pattern.replace(/\\(\\?[imsU]+\\)/g, '').replace(/\\(\\?[imsU-]+:/g, '(?:').replace(/\\(\\?P</g, '(?<'))": 'compile-only check of a session pattern',
			"workflow-match.ts:new RegExp(pattern)": 'compile-only check at save time',
			"workflow-task.ts:new RegExp(pattern, 'u')": 'compile-only check at save time',
			// Fixed module constants (regular-expression literals in path-candidates.ts) applied to terminal text.
			"path-candidates.ts:body.replace(TRAILING, '')": 'fixed constant',
			"path-candidates.ts:raw.replace(TRAILING, '')": 'fixed constant',
			"path-candidates.ts:raw.search(NON_ASCII)": 'fixed constant',
			"path-candidates.ts:text.matchAll(WORD)": 'fixed constant',
			"path-candidates.ts:word.replace(TRAILING, '')": 'fixed constant',
			'terminal-use.ts:data.matchAll(SGR_MOUSE)': 'fixed constant',
			"terminal-use.ts:data.replace(BY_ITSELF, '')": 'fixed constant',
			"terminal-paste.ts:text.replace(NOT_TEXT, '')": 'fixed constant',
			// A fixed constant (a regular-expression literal in workflow-task.ts) applied to the issue text being cut.
			"workflow-task.ts:kept.replace(LONE_SURROGATE, '\\ufffd')": 'fixed constant',
			// A property of a URL object, not the string method.
			'http-connections.ts:url.search': 'URL.search is the query string',
			// The `match` FIELD of a command outcome's `when` (a pattern string read, never run here): a property, not `String.match`.
			'workflow-definition.ts:when.match': 'reads the outcome field named match; the check compiles nothing',
			'workflow-exec.ts:item.when.match': 'reads the outcome field named match',
			'workflow-exec.ts:when.match': 'reads the outcome field named match',
			'workflow-runtime.ts:when.match': 'reads the outcome field named match, to see whether one is given',
			'workflow-trace.ts:outcome.when.match': 'reads the outcome field named match, to see whether one is given',
			// Split by a fixed part of pdmux's own sentence to the sessions (note-line.ts).
			'note-line.ts:rest.split(AFTER_COMMAND, 1)': 'fixed constant',
			'note-line.ts:text.slice(BEFORE_COUNT.length).split(BEFORE_COMMAND, 2)': 'fixed constant',
			// Built from constants, not from an author.
			'workflow-definition.ts:new RegExp(`^(?:${WORKFLOW_ANSWER_KEYS.join(\'|\')})$`)': 'alternation of fixed key names',
			'workflow-definition.ts:new RegExp(`^(?:${LOOK_UNCLEAR.join(\'|\')})$`)': 'alternation of fixed reasons',
		};
		const sites = dynamicSites();
		const unreviewed = sites.filter((site) => !(site in reviewed));
		expect(unreviewed, 'a site that may match an author pattern: ask the engine instead, or review it here with its reason').toEqual([]);
	});

	it('[TC-PDFLOW-557] the real scan sees each shape it is meant to, and passes the ones that are fine', () => {
		const sites = (text: string): string[] => patternSites('x.ts', text);
		expect(sites('const a = text.match(pattern);')).toEqual(['x.ts:text.match(pattern)']);
		expect(sites('text.search(p); text.split(sep); text.replaceAll(a, b); text.matchAll(p);')).toHaveLength(4);
		expect(sites("text['match'](p)")).toHaveLength(1);
		expect(sites('new RegExp(p)')).toEqual(['x.ts:new RegExp(p)']);
		expect(sites('const make = RegExp; make(p)')).toEqual(['x.ts:RegExp']);
		expect(sites('const r = globalThis.RegExp')).toHaveLength(1);
		// Not called directly: handed on.
		expect(sites('lines.map(text.match, text)')).toHaveLength(1);
		expect(sites('const f = text.replace')).toHaveLength(1);
		// Fine: a literal first argument, a type position, an unrelated name.
		expect(sites("text.split(','); text.replace(/x/g, ''); text.match(/a+/); text['split']('-')")).toEqual([]);
		expect(sites('let r: RegExp | null = null; type T = RegExp;')).toEqual([]);
		expect(sites('items.filter(Boolean); other.matches(p)')).toEqual([]);
	});

	it('[TC-PDFLOW-589] a call through a variable key is a site that needs a review, unless its argument is a literal', () => {
		expect(patternSites('x.ts', 'text[how](p)')).toEqual(['x.ts:text[how](p)']);
		expect(patternSites('x.ts', "text[how]('lit'); text[how](/x/)")).toEqual([]);
		expect(patternSites('x.ts', 'text[how](p, q)')).toHaveLength(1);
	});
});
