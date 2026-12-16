import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
/** `bunx playwright test --config test/human-input-ui/playwright.config.ts --workers=1`; `SHOTS=<folder>` also keeps pictures. */
export default defineConfig({
  testDir: fileURLToPath(new URL(".", import.meta.url)),
  testMatch: "*.ui.spec.ts",
  workers: 1,
  timeout: 60_000,
  use: { baseURL: "http://127.0.0.1:5221", locale: "en-US", timezoneId: "UTC" },
  webServer: {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    command: "bunx --bun vite --config test/human-input-ui/vite.config.ts",
    url: "http://127.0.0.1:5221",
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
