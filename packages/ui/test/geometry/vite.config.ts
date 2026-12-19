import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

/** The run's own port (`test/playwright.config.ts`); 5199 for a person who opens the harness by hand. */
const port = Number(process.env.PDMUX_GEOMETRY_PORT ?? 5199);

/** Dev server for the browser geometry harness only — it ships nothing. */
export default defineConfig({
	root: fileURLToPath(new URL('.', import.meta.url)),
	plugins: [svelte()],
	server: { port, strictPort: true },
});
