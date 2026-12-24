import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  root: here("."),
  publicDir: here("../../static"),
  // Keep fixture optimization separate from the live application.
  cacheDir: "node_modules/.vite-session-notes",
  optimizeDeps: { force: true },
  plugins: [
    // The shell's state needs the live fleet stream; `shell.svelte.ts` has what these parts read of it.
    { name: "shell-stub", enforce: "pre", resolveId: (id) => (/(^|\/)shell-state\.svelte/.test(id) ? here("./shell.svelte.ts") : null) },
    svelte(),
    tailwindcss(),
  ],
  // Linked local packages must stay under node_modules so Vite prebundles their CommonJS exports.
  resolve: { preserveSymlinks: true, alias: {
    "#lib": here("../../src/lib"),
    "$app/state": here("./page.svelte.ts"),
    "$app/navigation": here("./navigation.ts"),
    "$app/env": here("../stubs/app-environment.ts"),
  } },
  server: { host: "127.0.0.1", port: 5241, strictPort: true, fs: { allow: [here("../../../..")] } },
});
