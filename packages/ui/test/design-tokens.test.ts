import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The package paints with the app's design tokens, through `--pdmux-*` aliases declared in ONE
 * place: the `.pdmux` block at the top of `styles.css` and its two dark mirrors. Before the 2026-12
 * redesign the file had about twenty hard-coded colours below those blocks (some with no dark
 * value, one alias read ten times and never defined) and twelve font sizes in px and rem. A
 * literal below the blocks is a colour the theme cannot reach; a size off the scale is a size the
 * app does not have.
 */
const raw = readFileSync(join(import.meta.dirname, '../src/styles.css'), 'utf8');
const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

const PALETTE = [
	/\n\.pdmux\s*\{[^}]*\}/,
	/\.pdmux:where\(\.dark, \.dark \*\)\s*\{[^}]*\}/,
	/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*\.pdmux:where\(:not\(\.light, \.light \*\)\)\s*\{[^}]*\}\s*\}/,
];

function split(): { palette: string[]; rest: string } {
	let rest = css;
	const palette = PALETTE.map((pattern) => {
		const found = pattern.exec(rest)?.[0] ?? '';
		rest = rest.replace(found, '');
		return found;
	});
	return { palette, rest };
}

/** Each rule outside the palette blocks: its selector and its declarations. */
function rules(rest: string): { selector: string; declarations: [string, string][] }[] {
	return [...rest.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
		selector: (match[1] ?? '').trim().replace(/\s+/g, ' '),
		declarations: (match[2] ?? '')
			.split(';')
			.map((line) => line.trim())
			.filter((line) => line.includes(':'))
			.map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]),
	}));
}

const COLOUR_LITERAL =
	/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)\(|(?<![-\w])(?:black|white|red|green|blue|gray|grey|orange|yellow|silver)(?![-\w])/i;
const SCALE: Record<string, string> = { '2xs': '11px', xs: '12px', ui: '13px', sm: '14px', base: '16px', xl: '20px' };

describe('[TC-PDUI-258] the package stylesheet paints only with token aliases and the type scale', () => {
	const { palette, rest } = split();

	it('finds the palette blocks it guards', () => {
		for (const block of palette) expect(block, 'a palette block moved; this test lost its anchor').not.toBe('');
		expect(palette[0]).toContain('--pdmux-success: var(--status-success,');
		expect(palette[0]).toContain('--pdmux-warning: var(--status-warning,');
		expect(palette[0]).toContain('--pdmux-attention: var(--attention,');
	});

	it('has no colour literal outside the palette blocks', () => {
		const found: string[] = [];
		for (const rule of rules(rest)) {
			for (const [property, value] of rule.declarations) {
				// Layout variables (`--pdmux-cols`, paddings) may live with their rule; a colour may not.
				if (COLOUR_LITERAL.test(value)) found.push(`${rule.selector} { ${property}: ${value} }`);
			}
		}
		expect(found, 'add a --pdmux-* alias to the palette block and read it instead').toEqual([]);
	});

	it('paints only with aliases this file declares', () => {
		// `--pdmux-warning` was read ten times and declared nowhere, so every one of them fell
		// back to a literal that had no dark value.
		const declared = new Set([...css.matchAll(/(--pdmux-[\w-]+)\s*:/g)].map((match) => match[1]));
		const missing: string[] = [];
		for (const rule of rules(rest)) {
			for (const [property, value] of rule.declarations) {
				if (!/^(color|background(-color)?|border(-[a-z]+)*-color|border(-[a-z]+)?|outline(-color)?|fill|stroke|box-shadow|scrollbar-color|text-decoration-color|caret-color)$/.test(property)) continue;
				for (const match of value.matchAll(/var\((--pdmux-[\w-]+)/g)) {
					if (!declared.has(match[1])) missing.push(`${rule.selector} { ${property}: ${value} }`);
				}
			}
		}
		expect(missing).toEqual([]);
	});

	it('sizes text only from the six steps of the scale', () => {
		for (const [step, px] of Object.entries(SCALE)) expect(palette[0]).toContain(`--pdmux-text-${step}: ${px};`);
		const found: string[] = [];
		for (const rule of rules(rest)) {
			for (const [property, value] of rule.declarations) {
				if (property === 'font-size') {
					// `max(16px, 1em)` is the iOS rule: a focused field under 16px zooms the page.
					const ok = value === 'inherit' || value === 'max(16px, 1em)' || /^var\(--pdmux-text-(2xs|xs|ui|sm|base|xl)\)$/.test(value);
					if (!ok) found.push(`${rule.selector} { font-size: ${value} }`);
				}
				if (property === 'font' && value !== 'inherit' && !/^var\(--pdmux-text-(2xs|xs|ui|sm|base|xl)\)\//.test(value)) {
					found.push(`${rule.selector} { font: ${value} }`);
				}
			}
		}
		expect(found, 'use var(--pdmux-text-…): 2xs 11, xs 12, ui 13, sm 14, base 16, xl 20').toEqual([]);
	});

	it('weighs text 400 or 500, and 600 only for a title', () => {
		const found: string[] = [];
		for (const rule of rules(rest)) {
			for (const [property, value] of rule.declarations) {
				if (property !== 'font-weight') continue;
				const title = /title|strong|\bh[1-3]\b/.test(rule.selector);
				if (!(value === '400' || value === '500' || value === 'normal' || value === 'inherit' || (value === '600' && title))) {
					found.push(`${rule.selector} { font-weight: ${value} }`);
				}
			}
		}
		expect(found).toEqual([]);
	});
});

/**
 * Glyph characters drawn as icons. They follow the font, so each sat at its own size and weight
 * beside the Lucide icons around it, and some fonts do not have them at all. Text that uses an
 * arrow as punctuation (`old → new`, `↑2` ahead of upstream, the minus of `−3`) is not an icon,
 * and neither is `×` as a multiplication (`wheel×3`, directly before a number).
 */
const GLYPHS = /[✕✓✔▸▾▴◂⇞⇟⧉↦＋⌘⏎⌫⇥⋯⌃]|×(?![\d$])/;

describe('[TC-PDUI-259] the package draws icons with Lucide, not glyph characters', () => {
	const dir = join(import.meta.dirname, '../src/components');

	it('has no glyph icon in component markup or strings', () => {
		const found: string[] = [];
		for (const file of readdirSync(dir).filter((name) => name.endsWith('.svelte'))) {
			const source = readFileSync(join(dir, file), 'utf8')
				.replace(/\/\*[\s\S]*?\*\//g, '')
				.replace(/<!--[\s\S]*?-->/g, '')
				.replace(/^\s*\/\/.*$/gm, '');
			source.split('\n').forEach((line, index) => {
				if (GLYPHS.test(line)) found.push(`${file}:${index + 1}: ${line.trim()}`);
			});
		}
		expect(found).toEqual([]);
	});

	it('has no glyph drawn by a stylesheet `content`', () => {
		const contents = [...css.matchAll(/content:\s*(['"])(.*?)\1/g)].map((match) => match[2] ?? '');
		expect(contents.filter((text) => GLYPHS.test(text))).toEqual([]);
	});
});
