import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Separate from the live application and from the other fixtures.
  cacheDir: "node_modules/.vite-admin-hints",
  optimizeDeps: { force: true },
  plugins: [svelte(), tailwindcss()],
  // Linked local packages must stay under node_modules so Vite prebundles their CommonJS exports.
  resolve: { preserveSymlinks: true, alias: {
    "#lib": fileURLToPath(new URL("../../src/lib", import.meta.url)),
    "$app/state": fileURLToPath(new URL("./page.ts", import.meta.url)),
    "$app/navigation": fileURLToPath(new URL("../stubs/app-navigation.ts", import.meta.url)),
    "$app/env": fileURLToPath(new URL("../stubs/app-environment.ts", import.meta.url)),
  } },
  server: { host: "127.0.0.1", port: 5244, strictPort: true },
});
