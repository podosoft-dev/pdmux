import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  root: here("."),
  publicDir: here("../../static"),
  cacheDir: "node_modules/.vite-chat-panel",
  optimizeDeps: { force: true },
  plugins: [
    // The frame is what is tested: what is in the panel is stood in for by a view with something to type in and to scroll.
    { name: "chat-view-stand-in", enforce: "pre", resolveId: (id) => (/(^|\/)chat-view\.svelte$/.test(id) ? here("./FakeChatView.svelte") : null) },
    svelte(),
    tailwindcss(),
  ],
  resolve: { preserveSymlinks: true, alias: {
    "#lib": here("../../src/lib"),
    "$app/state": here("./page.svelte.ts"),
    "$app/navigation": here("../session-notes-ui/navigation.ts"),
    "$app/env": here("../stubs/app-environment.ts"),
  } },
  server: { host: "127.0.0.1", port: 5249, strictPort: true, fs: { allow: [here("../../../..")] } },
});
