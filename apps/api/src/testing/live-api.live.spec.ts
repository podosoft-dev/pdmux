import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { join } from "node:path";
import { startLiveApi, type LiveApi } from "./live-api";

setDefaultTimeout(20_000);
let api: LiveApi;

beforeAll(async () => { api = await startLiveApi(); }, 30_000);
afterAll(async () => { await api?.stop(); });

describe("a sign-up the live test API refuses", () => {
  it("[TC-PDADMIN-068] fails with the error the server wrote, not only with its general answer", async () => {
    // The file refuses the new user with words of its own, which no answer of the API holds.
    const other = new Database(api.databaseFile);
    other.run("PRAGMA busy_timeout = 5000");
    other.run(`CREATE TRIGGER refuse BEFORE INSERT ON "user" BEGIN SELECT RAISE(ABORT, 'no room for another user'); END`);
    let refused: unknown;
    try {
      refused = await api.signIn("refused@example.com").then(() => null, (error: unknown) => error);
    } finally {
      other.run("DROP TRIGGER refuse");
      other.close();
    }
    expect(refused).toBeInstanceOf(Error);
    const { message } = refused as Error;
    expect(message).toContain("sign-up refused@example.com: 422");
    expect(message).toContain("no room for another user");
    expect(message).toContain("SQLITE_CONSTRAINT_TRIGGER");
    // The refusal left nothing behind: the same address signs up once the trigger is gone.
    expect((await api.signIn("refused@example.com")).id).not.toBe("");
  });
});

describe("the limit of a spec that starts the live API", () => {
  it("[TC-PDCI-010] is one of its own: Bun's 5 seconds are too few on a busy machine", async () => {
    const src = join(__dirname, "..");
    const without: string[] = [];
    let seen = 0;
    for await (const file of new Bun.Glob("**/*.spec.ts").scan(src)) {
      const text = await Bun.file(join(src, file)).text();
      if (!/\bstartLiveApi\(/.test(text)) continue;
      seen += 1;
      // For the whole file, or for the hook that starts it.
      if (!/^setDefaultTimeout\(\d{2,}_000\);$/m.test(text) && !/^\s*\}, \d{2,}_000\);$/m.test(text)) without.push(file);
    }
    expect(seen).toBeGreaterThan(10);
    expect(without).toEqual([]);
  });
});
