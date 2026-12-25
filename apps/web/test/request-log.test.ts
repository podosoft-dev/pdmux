import { join } from "node:path";
import { createLogger, createServer } from "vite";
import { describe, expect, it } from "vitest";
import { appViteConfig, hideSecretAddresses } from "../vite.extensions";

describe("[TC-PDMCP-566] the request lines of the web dev server", () => {
  it("writes the address of a webhook and of a sign-in link without its secret", async () => {
    const lines: string[] = [];
    const logger = createLogger("info");
    logger.info = (message) => void lines.push(message);
    logger.error = (message) => void lines.push(message);
    const server = await createServer({
      configFile: false,
      root: join(import.meta.dirname, "stubs"),
      customLogger: logger,
      plugins: [hideSecretAddresses],
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      // What SvelteKit's dev server calls for each response.
      server.config.logger.info("202 POST /api/workflows/hooks/pdmxw_secret");
      server.config.logger.error("404 GET /reset-password?token=abc123");
    } finally {
      await server.close();
    }
    expect(lines).toContain("202 POST /api/workflows/hooks/[hidden]");
    expect(lines).toContain("404 GET /reset-password?token=[hidden]");
    expect(lines.join("\n")).not.toContain("pdmxw_secret");
  });

  it("is one of the app's dev plugins", () => {
    expect(typeof appViteConfig === "function" ? [] : appViteConfig.plugins).toContain(hideSecretAddresses);
  });
});
