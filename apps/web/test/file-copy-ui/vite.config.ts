import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { FIXTURES, LISTING } from "./fixtures.ts";
const downloads: string[] = [];
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Separate from the live application and from the other fixtures.
  cacheDir: "node_modules/.vite-file-copy",
  optimizeDeps: { force: true },
  plugins: [svelte(), tailwindcss(), {
    name: "file-copy-fixture",
    configureServer(server): void {
      server.middlewares.use((request, response, next): void => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const json = (body: unknown): void => { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(body)); };
        if (/\/files\/content$/.test(url.pathname)) {
          const path = url.searchParams.get("path") ?? "";
          const fixture = FIXTURES[path];
          if (!fixture) { json({ path, lines: [], binary: false, truncated: false, bytes: 0, error: "no such file" }); return; }
          json({ path, lines: fixture.lines, binary: fixture.binary ?? false, truncated: fixture.truncated ?? false, bytes: fixture.bytes, error: fixture.error ?? null });
          return;
        }
        if (/\/files\/download$/.test(url.pathname)) {
          downloads.push(request.url ?? "");
          const path = url.searchParams.get("path") ?? "";
          const fixture = FIXTURES[path];
          if (!fixture) { response.statusCode = 404; json({ error: { code: "NOT_FOUND" } }); return; }
          const body = Buffer.from(fixture.disk);
          if (path === "fail-start.log") { response.statusCode = 502; json({ error: { code: "FILE_READ_FAILED", message: "host not connected" } }); return; }
          response.setHeader("Content-Type", "text/plain");
          response.setHeader("Content-Length", String(body.length));
          if (path === "fail-mid.log") {
            // What the real route does when the host drops after the first chunk: the head is out, then the stream errors and the socket closes.
            response.write(body.subarray(0, Math.floor(body.length / 2)));
            setTimeout(() => response.destroy(), 50);
            return;
          }
          setTimeout(() => response.end(body), path === "slow.log" ? 1500 : 0);
          return;
        }
        if (/\/__downloads$/.test(url.pathname)) { const seen = [...downloads]; if (url.searchParams.has("reset")) downloads.length = 0; json(seen); return; }
        if (/\/__big\/(\d+)$/.test(url.pathname)) {
          // N megabytes of text lines, for timing the copy.
          const megabytes = Number(/(\d+)$/.exec(url.pathname)![1]);
          const line = `${"0123456789abcdef".repeat(4)}\n`;
          const body = Buffer.from(line.repeat(Math.ceil((megabytes * 1024 * 1024) / line.length)).slice(0, megabytes * 1024 * 1024));
          response.setHeader("Content-Type", "text/plain");
          response.setHeader("Content-Length", String(body.length));
          response.end(body);
          return;
        }
        if (/\/hosts\/[^/]+\/files$/.test(url.pathname)) { json(LISTING); return; }
        next();
      });
    },
  }],
  // Linked local packages must stay under node_modules so Vite prebundles their CommonJS exports.
  resolve: { preserveSymlinks: true, alias: {
    "#lib": fileURLToPath(new URL("../../src/lib", import.meta.url)),
    "$app/state": fileURLToPath(new URL("./page.ts", import.meta.url)),
    "$app/env": fileURLToPath(new URL("../stubs/app-environment.ts", import.meta.url)),
  } },
  server: { host: "127.0.0.1", port: 5239, strictPort: true },
});
