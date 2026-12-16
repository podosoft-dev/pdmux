import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Keep fixture optimization separate from the live application.
  cacheDir: "node_modules/.vite-workflow-groups",
  optimizeDeps: { force: true },
  plugins: [svelte(), tailwindcss()],
  // Linked local packages must stay under node_modules so Vite prebundles their CommonJS exports.
  resolve: { preserveSymlinks: true, alias: {
    "#lib/dashboard/shell-state.svelte.js": fileURLToPath(new URL("./shell.ts", import.meta.url)),
    "#lib/dashboard/shell-state.svelte.ts": fileURLToPath(new URL("./shell.ts", import.meta.url)),
    "#lib": fileURLToPath(new URL("../../src/lib", import.meta.url)),
    "$app/state": fileURLToPath(new URL("./page.ts", import.meta.url)),
    "$app/navigation": fileURLToPath(new URL("../stubs/app-navigation.ts", import.meta.url)),
    "$app/env": fileURLToPath(new URL("../stubs/app-environment.ts", import.meta.url)),
  } },
  server: { host: "127.0.0.1", port: 5219, strictPort: true },
});
