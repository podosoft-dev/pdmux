import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  root: here("."),
  publicDir: here("../../static"),
  // Keep fixture optimization separate from the live application.
  cacheDir: "node_modules/.vite-chat-composer",
  optimizeDeps: { force: true },
  plugins: [svelte(), tailwindcss()],
  // Linked local packages must stay under node_modules so Vite prebundles their CommonJS exports.
  resolve: { preserveSymlinks: true, alias: {
    "#lib": here("../../src/lib"),
    "$app/state": here("../session-notes-ui/page.svelte.ts"),
    "$app/navigation": here("../session-notes-ui/navigation.ts"),
    "$app/env": here("../stubs/app-environment.ts"),
  } },
  server: { host: "127.0.0.1", port: 5250, strictPort: true, fs: { allow: [here("../../../..")] } },
});
