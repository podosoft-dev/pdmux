/**
 * What makes this package installable somewhere else.
 *
 * A UI package rots the moment one component reaches back into the application it
 * came from — an import of an app path, a global store, or a `fetch` of an endpoint
 * only that app serves. None of those show up in a rendering test, so they are
 * checked here against the sources.
 *
 * ⚠ THE BAN IS ON COUPLING, NOT ON DEPENDENCIES, and this file used to conflate the
 * two. The allowlist named four specifiers and refused everything else, which meant
 * an ordinary self-contained library was rejected for a reason that did not apply to
 * it — and the refusal read as principle because the rule was the only thing written
 * down. Measured cost: a syntax highlighter was argued about instead of installed.
 *
 * So the list below is explicit about the two things that ARE forbidden and why:
 *
 *  1. THE CONSUMING APPLICATION — `apps/*`, its stores, its routes. A component that
 *     imports one of those is this product's component, not a package.
 *  2. A DESIGN SYSTEM — shadcn/bits-ui/Tailwind plugins. This package is installed by
 *     projects that already have one; hard-coding ours would force every installer to
 *     adopt it. That is why the controls live in `apps/web` and this draws content.
 *
 * Anything else self-contained is allowed. The cost of a dependency is bundle size,
 * which is a judgement for the person adding it, not a structural violation.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else out.push(full);
	}
	return out;
}

const sources = walk(srcDir).filter((f) => f.endsWith('.svelte') || f.endsWith('.ts'));
const components = sources.filter((f) => f.endsWith('.svelte'));
const read = (file: string): string => readFileSync(file, 'utf8');
const rel = (file: string): string => file.slice(root.length + 1);
/** The stylesheet without comments: they quote old rules as history ("this was a max-width: 640px rule…"). */
const livingCss = (): string => read(join(srcDir, 'styles.css')).replace(/\/\*[\s\S]*?\*\//g, '');
/** Every `@media` prelude in the stylesheet, as written. */
const mediaQueries = (): string[] => [...livingCss().matchAll(/@media ([^{]+?) \{/g)].map((m) => m[1] ?? '');

describe('[TC-PDUI-030] the package never reaches into an application', () => {
	it('imports neither the application nor a design system', () => {
		// The application, by any spelling. A relative path can climb out of the
		// package just as well as an alias can name it.
		const appCoupled = /^(apps\/|\$lib|\$app|@\/)/;
		// Design systems. Installing this package must not decide the installer's.
		const designSystems = /^(bits-ui|shadcn|@shadcn|tailwindcss|tailwind-|@tailwindcss)/;
		const offenders: string[] = [];
		for (const file of sources) {
			for (const match of read(file).matchAll(/from\s+['"]([^'"]+)['"]/g)) {
				const specifier = match[1] as string;
				if (specifier.startsWith('.')) {
					// ⚠ RELATIVE IS NOT AUTOMATICALLY SAFE. `../../../apps/web/...` resolves
					// out of this package entirely, which is the very thing being banned.
					if (specifier.includes('/apps/')) offenders.push(`${rel(file)} -> ${specifier}`);
					continue;
				}
				if (appCoupled.test(specifier)) offenders.push(`${rel(file)} -> ${specifier}`);
				if (designSystems.test(specifier)) offenders.push(`${rel(file)} -> ${specifier}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	it('does not fetch, poll or read a global store', () => {
		const offenders: string[] = [];
		for (const file of sources) {
			const text = read(file);
			// Data arrives as props and actions leave as callbacks. A component that
			// fetched would tie the package to one server's routes.
			if (/\bfetch\s*\(/.test(text)) offenders.push(`${rel(file)}: fetch`);
			if (/\bXMLHttpRequest\b/.test(text)) offenders.push(`${rel(file)}: XMLHttpRequest`);
			if (/\bnew WebSocket\b/.test(text)) offenders.push(`${rel(file)}: WebSocket`);
			if (/from ['"]svelte\/store['"]/.test(text)) offenders.push(`${rel(file)}: svelte/store`);
			if (/\blocalStorage\b|\bsessionStorage\b/.test(text)) offenders.push(`${rel(file)}: web storage`);
		}
		expect(offenders).toEqual([]);
	});

	it('uses runes, never the legacy reactive label', () => {
		for (const file of components) {
			expect(read(file), rel(file)).not.toMatch(/^\s*\$:/m);
		}
	});

	it('exports every component from the entry point', () => {
		const index = read(join(srcDir, 'index.ts'));
		for (const file of components) {
			const name = file.split('/').pop() as string;
			expect(index, `${name} is not exported`).toContain(name);
		}
	});

	it('ships the structural stylesheet the components depend on', () => {
		// A mount host with no rule of its own broke a whole page once: the flex chain
		// stopped there and every box grew to its content height.
		const css = read(join(srcDir, 'styles.css'));
		for (const selector of ['.pdmux-shell', '.pdmux-grid', '.pdmux-graph-list', '.pdmux-detail', '.pdmux-sidebar']) {
			expect(css).toContain(selector);
		}
		expect(css).toMatch(/\.pdmux-graph-list\s*\{[^}]*overflow:\s*auto/s);
		expect(css).toMatch(/scrollbar-gutter:\s*stable/);
		const pkg = JSON.parse(read(join(root, 'package.json'))) as {
			exports: Record<string, unknown>;
			peerDependencies: Record<string, string>;
		};
		expect(pkg.exports['./styles.css']).toBe('./dist/styles.css');
		expect(pkg.peerDependencies.svelte).toBeDefined();
	});
});

describe('[TC-PDUI-171] the stylesheet and the code agree about the stack breakpoint', () => {
	/**
	 * The app decides in TypeScript when it renders a single pane; the stylesheet stacks the
	 * shell and collapses the grid in CSS. One pixel of drift means the CSS shows a 3x3 grid the
	 * code believes is one cell. Since the tablet range (TC-PDUI-280) the rule is not one width
	 * any more, so every width query must be one of the queries `@pdmux/core` exports.
	 */
	it('pins every width query to a shell query from @pdmux/core', async () => {
		const core = await import('@pdmux/core');
		const allowed = new Set([
			core.SHELL_WIDE_QUERY,
			core.SHELL_STACKED_QUERY,
			core.SHELL_OVERLAY_QUERY,
			core.shellStackedQuery('(pointer: coarse)'),
		]);
		const queries = mediaQueries().filter((query) => /width/.test(query));
		expect(queries.length).toBeGreaterThan(0);
		for (const query of queries) expect([...allowed]).toContain(query);
	});

	it('pins the overlay range to SHELL_OVERLAY_MAX_WIDTH', async () => {
		const { SHELL_OVERLAY_MAX_WIDTH, SHELL_OVERLAY_QUERY } = await import('@pdmux/core');
		const overlay = mediaQueries().filter((query) => query.includes('max-width: 1199px'));
		expect(overlay).toEqual([SHELL_OVERLAY_QUERY]);
		for (const clause of SHELL_OVERLAY_QUERY.split(', ')) expect(clause).toContain(`(max-width: ${SHELL_OVERLAY_MAX_WIDTH - 1}px)`);
	});
});

describe('[TC-PDUI-280] the shell queries say exactly what isStackedShell says', () => {
	/**
	 * An upright tablet (744 to 834px) and an unfolded foldable phone (about 890x626) got the phone shell while the
	 * rule was one width (900px). The rule is now two numbers, and the stylesheet spells it as
	 * a comma list nobody should assemble by hand: the queries come from core, and here they are
	 * evaluated against the function at every size that matters.
	 */
	type Size = { width: number; height: number };
	/** A tiny evaluator for the `(min|max-width|height: Npx)` clauses this stylesheet uses. */
	function matches(query: string, size: Size): boolean {
		return query.split(', ').some((clause) =>
			[...clause.matchAll(/\((min|max)-(width|height): (\d+)px\)/g)].every(([, side, axis, px]) => {
				const value = axis === 'width' ? size.width : size.height;
				return side === 'min' ? value >= Number(px) : value <= Number(px);
			}),
		);
	}
	const sizes: Size[] = [];
	for (const width of [320, 390, 430, 599, 600, 626, 673, 720, 744, 768, 820, 834, 884, 890, 899, 900, 932, 1024, 1199, 1200, 1440])
		for (const height of [390, 430, 480, 481, 510, 626, 640, 900, 1194]) sizes.push({ width, height });

	it('stacks below 600px, and below 900px when the window is 480px tall or less', async () => {
		const { isStackedShell } = await import('@pdmux/core');
		expect(isStackedShell(820, 1180)).toBe(false);
		expect(isStackedShell(890, 510)).toBe(false);
		expect(isStackedShell(720, 481)).toBe(false);
		expect(isStackedShell(600, 960)).toBe(false);
		expect(isStackedShell(599, 900)).toBe(true);
		expect(isStackedShell(844, 390)).toBe(true);
		expect(isStackedShell(720, 480)).toBe(true);
		expect(isStackedShell(900, 300)).toBe(false);
	});

	it('the stacked and wide queries are the function and its complement', async () => {
		const { isStackedShell, SHELL_STACKED_QUERY, SHELL_WIDE_QUERY } = await import('@pdmux/core');
		for (const size of sizes) {
			const stacked = isStackedShell(size.width, size.height);
			expect(matches(SHELL_STACKED_QUERY, size), `${size.width}x${size.height}`).toBe(stacked);
			expect(matches(SHELL_WIDE_QUERY, size), `${size.width}x${size.height}`).toBe(!stacked);
		}
	});

	it('the overlay range is the wide shell below SHELL_OVERLAY_MAX_WIDTH', async () => {
		const { isStackedShell, SHELL_OVERLAY_MAX_WIDTH, SHELL_OVERLAY_QUERY } = await import('@pdmux/core');
		for (const size of sizes) {
			const overlay = !isStackedShell(size.width, size.height) && size.width < SHELL_OVERLAY_MAX_WIDTH;
			expect(matches(SHELL_OVERLAY_QUERY, size), `${size.width}x${size.height}`).toBe(overlay);
		}
	});

	it('the stylesheet lays out the shell with these queries', async () => {
		const { SHELL_WIDE_QUERY, SHELL_STACKED_QUERY, SHELL_OVERLAY_QUERY } = await import('@pdmux/core');
		const queries = mediaQueries();
		expect(queries).toContain(SHELL_WIDE_QUERY);
		expect(queries).toContain(SHELL_STACKED_QUERY);
		expect(queries).toContain(SHELL_OVERLAY_QUERY);
		// The one-cell grid is the rule a server guess relies on; it must follow the stacked query.
		const css = livingCss();
		const gridRule = css.indexOf("> [data-pdmux-stack='rest']");
		expect(gridRule).toBeGreaterThan(0);
		expect(css.lastIndexOf('@media ', gridRule)).toBe(css.lastIndexOf(`@media ${SHELL_STACKED_QUERY}`, gridRule));
	});

	it("skips a shell whose markup is the phone's in the desktop and overlay blocks", async () => {
		const { SHELL_WIDE_QUERY, SHELL_OVERLAY_QUERY } = await import('@pdmux/core');
		// Before hydration a phone's markup can arrive on a wide screen; the desktop grid then put the
		// phone's header in the rail's track. Every shell selector in the two wide blocks carries the guard.
		const css = livingCss();
		for (const query of [SHELL_WIDE_QUERY, SHELL_OVERLAY_QUERY]) {
			let from = 0;
			let blocks = 0;
			for (;;) {
				const start = css.indexOf(`@media ${query} {`, from);
				if (start < 0) break;
				blocks += 1;
				const end = css.indexOf('\n}', start);
				const body = css.slice(start, end);
				const bare = body.match(/\.pdmux-shell(?![-\w:])/g) ?? [];
				expect(bare, `bare .pdmux-shell in @media ${query}`).toEqual([]);
				from = end;
			}
			expect(blocks, query).toBeGreaterThan(0);
		}
	});
});
