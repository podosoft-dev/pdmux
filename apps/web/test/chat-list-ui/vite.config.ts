import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  root: here("."),
  publicDir: here("../../static"),
  // Keep fixture optimization separate from the live application.
  cacheDir: "node_modules/.vite-chat-list",
  optimizeDeps: { force: true },
  plugins: [
    // The shell's state needs the live fleet stream, and showing a terminal needs the grid.
    {
      name: "shell-stub",
      enforce: "pre",
      resolveId: (id) =>
        /(^|\/)shell-state\.svelte/.test(id) ? here("./shell.svelte.ts") : /conversations\/reveal(\.js)?$/.test(id) ? here("./reveal.ts") : null,
    },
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
  server: { host: "127.0.0.1", port: 5254, strictPort: true, fs: { allow: [here("../../../..")] } },
});
