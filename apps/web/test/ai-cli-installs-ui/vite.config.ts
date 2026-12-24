import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  root: here("."),
  // Keep fixture optimization separate from the live application.
  cacheDir: "node_modules/.vite-ai-cli-installs",
  optimizeDeps: { force: true },
  // The account menu of the rail shows the app's version.
  define: { __PDMUX_VERSION__: JSON.stringify("0.0.0") },
  plugins: [
    // The shell's state needs the live fleet stream; the credentials fixture has what these pages read of it.
    { name: "shell-stub", enforce: "pre", resolveId: (id) => (/(^|\/)shell-state\.svelte/.test(id) ? here("../host-credentials-ui/shell.ts") : null) },
    svelte(),
    tailwindcss(),
  ],
  // Linked local packages must stay under node_modules so Vite prebundles their CommonJS exports.
  resolve: { preserveSymlinks: true, alias: {
    "#lib": here("../../src/lib"),
    "$app/state": here("../page-hints-ui/page.ts"),
    "$app/navigation": here("../page-hints-ui/navigation.ts"),
    "$app/env": here("../stubs/app-environment.ts"),
  } },
  server: { host: "127.0.0.1", port: 5247, strictPort: true, fs: { allow: [here("../../../..")] } },
});
