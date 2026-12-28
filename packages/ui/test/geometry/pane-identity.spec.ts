import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';

/** The pictures of the system and the program in a pane's head, on the real stylesheet. */
test.describe('pane head pictures', () => {
	test.skip(!process.env.PDMUX_BROWSER_TEST, 'set PDMUX_BROWSER_TEST=1 to run browser checks');

	const assets = fileURLToPath(new URL('../../../../apps/web/static/identity/', import.meta.url));

	async function open(page: Page, query: string): Promise<(id: string) => Locator> {
		await page.route('**/identity/*', (route) => route.fulfill({ path: assets + new URL(route.request().url()).pathname.split('/').pop() }));
		// A made-up one-colour square stands for an administrator's upload.
		await page.route('**/api/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#2d6cdf"/></svg>' }));
		await page.setViewportSize({ width: 1280, height: 700 });
		await page.goto(`/?screen=panehead&w=620&tags=0&name=0&identity=1&${query}`);
		return (id) => page.locator(`[data-pdmux-pane="${id}"] .pdmux-pane-head`);
	}

	const drawn = async (icon: Locator, src: string): Promise<void> => {
		await expect(icon.locator('img:visible')).toHaveAttribute('src', src);
		await expect.poll(() => icon.locator('img:visible').evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
	};
	const system = (head: Locator): Locator => head.locator('.pdmux-pane-host-icon:not([data-probe] *):visible').first();
	const session = (head: Locator): Locator => head.locator('.pdmux-pane-title-icon:visible').first();

	test('[TC-PDHOST-138] the head names the system with its own picture', async ({ page }) => {
		const head = await open(page, '');
		await drawn(system(head('p3')), '/identity/rocky.svg');
	});

	test('[TC-PDHOST-139] the head shows the picture of the program in the session', async ({ page }) => {
		const head = await open(page, '');
		// The harness's terminal theme is dark: the owner's file for dark backgrounds.
		await drawn(session(head('p4')), '/identity/opencode-dark.svg');
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/pane-head-shipped-light-1280.png` });
	});

	test('[TC-PDHOST-147] the head shows the pictures an administrator set', async ({ page }) => {
		const pictures = encodeURIComponent(JSON.stringify({ rocky: { light: '/api/rocky' }, claude: { light: '/api/claude' } }));
		const head = await open(page, `pictures=${pictures}`);
		await drawn(system(head('p3')), '/api/rocky');
		await drawn(session(head('p2')), '/api/claude');
		if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/pane-head-set-1280.png` });
	});

	test('[TC-PDHOST-151] the picture follows the surface the head stands on, not the page alone', async ({ page }) => {
		const pictures = encodeURIComponent(JSON.stringify({ rocky: { light: '/api/rocky-light', dark: '/api/rocky-dark' } }));
		for (const scheme of ['light', 'dark']) {
			for (const [theme, surface] of [['light', 'light'], ['pdmux', 'dark']] as const) {
				const head = await open(page, `theme=${theme}&pictures=${pictures}`);
				await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), scheme === 'dark');
				await test.step(`${scheme} page, ${surface} terminal`, async () => {
					await drawn(system(head('p3')), `/api/rocky-${surface}`);
					await drawn(session(head('p4')), surface === 'dark' ? '/identity/opencode-dark.svg' : '/identity/opencode.svg');
				});
				if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/pane-head-${scheme}-page-${surface}-terminal.png` });
			}
		}
	});

	test('[TC-PDHOST-140] a shipped picture that does not read on dark stands on a light patch in a dark head, focused or not', async ({ page }) => {
		for (const scheme of ['light', 'dark']) {
			for (const [theme, patch] of [['light', 'rgba(0, 0, 0, 0)'], ['pdmux', 'rgb(244, 244, 245)']] as const) {
				const head = await open(page, `theme=${theme}&distribution=debian&focus=p3`);
				await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), scheme === 'dark');
				await test.step(`${scheme} page, ${theme} terminal`, async () => {
					for (const pane of ['p3', 'p4']) {
						await drawn(system(head(pane)), '/identity/debian.svg');
						await expect(system(head(pane)).locator('img:visible')).toHaveCSS('background-color', patch);
					}
				});
				if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/debian-head-${scheme}-page-${theme}.png`, clip: { x: 0, y: 0, width: 1280, height: 380 } });
			}
		}
	});
});
