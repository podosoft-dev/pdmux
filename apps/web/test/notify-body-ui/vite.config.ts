import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  root: here("."),
  // Keep fixture optimization separate from the live application.
  cacheDir: "node_modules/.vite-notify-body",
  optimizeDeps: { force: true },
  plugins: [
    // The shell's state needs the live fleet stream and the terminal relay; `shell.ts` has what these parts read of it.
    { name: "shell-stub", enforce: "pre", resolveId: (id) => (id.includes("dashboard/shell-state.svelte") ? here("./shell.ts") : null) },
    svelte(),
    tailwindcss(),
  ],
  // Linked local packages must stay under node_modules so Vite prebundles their CommonJS exports.
  resolve: { preserveSymlinks: true, alias: {
    "#lib": here("../../src/lib"),
    "$app/state": here("./page.ts"),
    "$app/navigation": here("./navigation.ts"),
    "$app/env": here("../stubs/app-environment.ts"),
  } },
  server: { host: "127.0.0.1", port: 5222, strictPort: true, fs: { allow: [here("../../../..")] } },
});
