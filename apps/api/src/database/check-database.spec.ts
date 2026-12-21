import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODULE_PROVIDERS } from "../config/module-providers";

const API = join(__dirname, "../..");
const postgresOnly = Object.entries(MODULE_PROVIDERS).find(([, { database }]) => database && !database.includes("sqlite"))?.[0];

// Only an app with such a module, such as blog, has something to refuse.
describe.skipIf(postgresOnly === undefined)("DATABASE_PROVIDER=sqlite with a module for PostgreSQL only", () => {
  it.each([["src/main.ts"], ["scripts/run-migrations.mjs"], ["src/database/migrate.ts"]])(
    "stops %s with one line before anything is written",
    async (entry) => {
      const root = mkdtempSync(join(tmpdir(), "podokit-provider-"));
      try {
        const child = Bun.spawn([process.execPath, entry], {
          cwd: API,
          env: { ...process.env, DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(root, "app.sqlite")}`, PORT: "0" },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 20_000,
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect([code, stdout, stderr.trimEnd().split("\n")]).toEqual([
          1,
          "",
          [expect.stringContaining(`Module "${postgresOnly}" does not work with this project's database provider "sqlite"`)],
        ]);
        expect(readdirSync(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
