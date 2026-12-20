import { fileURLToPath } from "node:url";

/**
 * The server of a component suite with many tests: its page built once, then only served. The development server hands
 * a page over module by module, again for every test: in page-hints-ui two of the three seconds a test took. The built
 * page is there at once.
 */
export function builtServer(folder: string, port: number) {
  const vite = (command: string): string => `bunx --bun vite ${command} --config test/${folder}/vite.config.ts --outDir node_modules/.built --logLevel warn`;
  return {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    command: `${vite("build")} --emptyOutDir && ${vite("preview")} --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 120_000,
  };
}
