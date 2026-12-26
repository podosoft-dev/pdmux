import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { builtServer } from "../built-server.ts";
/** `bunx playwright test --config test/chat-panel-ui/playwright.config.ts --workers=1`; `SHOTS=<folder>` also keeps pictures. */
export default defineConfig({
  testDir: fileURLToPath(new URL(".", import.meta.url)),
  testMatch: "*.ui.spec.ts",
  workers: 1,
  timeout: 60_000,
  use: { baseURL: "http://127.0.0.1:5249", locale: "en-US", timezoneId: "UTC" },
  webServer: builtServer("chat-panel-ui", 5249),
});
