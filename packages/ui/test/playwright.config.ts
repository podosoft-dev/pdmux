import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/**
 * Browser geometry checks — OPT-IN.
 *
 * They need a browser binary, so they are gated behind `PDMUX_BROWSER_TEST=1`
 * (`bun run --cwd packages/ui test:geometry` sets it). Without the flag no dev server is
 * started and every spec skips, so a plain `playwright test` in CI cannot fail on a
 * missing download.
 */
const enabled = Boolean(process.env.PDMUX_BROWSER_TEST);
/**
 * Escape hatch for a machine that already has a browser: `PDMUX_BROWSER_CHANNEL=chrome`
 * runs against the installed Google Chrome instead of downloading Playwright's own
 * build (`bunx playwright install chromium`).
 */
const channel = process.env.PDMUX_BROWSER_CHANNEL;

/**
 * A port of this run's own. On one fixed port a second run on the machine used the first run's
 * server, and lost it when the first one ended (169 failures that were none, 2026-12-16).
 * Playwright reads this file again in each worker, so the main process's choice is handed on in
 * the environment. The system names a free port; it is asked in a process of its own because
 * this file cannot wait for an answer.
 */
const FREE_PORT = "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { process.stdout.write(String(s.address().port)); s.close(); })";
if (enabled) process.env.PDMUX_GEOMETRY_PORT ??= execFileSync(process.execPath, ['-e', FREE_PORT], { encoding: 'utf8' });
const origin = `http://127.0.0.1:${process.env.PDMUX_GEOMETRY_PORT ?? 0}`;

export default defineConfig({
	testDir: './geometry',
	testMatch: /.*\.spec\.ts/,
	fullyParallel: false,
	workers: 1,
	reporter: [['list']],
	use: {
		baseURL: origin,
		...devices['Desktop Chrome'],
		viewport: { width: 1280, height: 800 },
		...(channel ? { channel } : {}),
	},
	...(enabled
		? {
				webServer: {
					// Playwright defaults to this config's directory, not Bun's working
					// directory. Pin the package root for the command's relative paths.
					cwd: fileURLToPath(new URL('../', import.meta.url)),
					//
					// ⚠ `--host 127.0.0.1` IS NOT OPTIONAL, AND ITS ABSENCE FAILED AS A
					// TIMEOUT RATHER THAN AS AN ERROR. On this Mac vite's default bind
					// resolves to IPv6 only — `lsof` shows `TCP [::1]:<port>` and nothing on
					// 127.0.0.1 — so the `url` below could never be reached and the run died
					// with "Timed out waiting 60000ms from config.webServer", which reads as
					// a slow machine. Naming the address makes the server bind where this
					// config already says to look, on either stack.
					command: 'bunx vite --config test/geometry/vite.config.ts --host 127.0.0.1',
					url: origin,
					// Never somebody else's server: it serves another tree, and ends with its own run.
					reuseExistingServer: false,
					timeout: 60_000,
				},
			}
		: {}),
});
