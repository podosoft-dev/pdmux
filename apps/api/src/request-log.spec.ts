import { describe, expect, it } from "bun:test";
import { join } from "node:path";

/** The lines a whole API writes for these requests, as production writes them: the real app, in its own process. */
async function linesFor(paths: string[]): Promise<string> {
  const script = `
    import { createApp } from "./src/app";
    const app = createApp();
    for (const path of ${JSON.stringify(paths)}) await app.handle(new Request("http://localhost" + path, { method: "POST" }));
    await Bun.sleep(300);
    process.exit(0);
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: join(__dirname, ".."),
    env: { ...process.env, NODE_ENV: "production", LOG_LEVEL: "info", BETTER_AUTH_SECRET: "request-log-spec-0123456789abcdef0123456789", BETTER_AUTH_URL: "http://localhost:5001" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited, err).toBe(0);
  return out;
}

describe("[TC-PDMCP-566] the request log of the API", () => {
  it("keeps the method, the status and the route, and not the token in the address", async () => {
    const out = await linesFor(["/workflows/hooks/pdmxw_secret1", "/notify/actions/secret2", "/api/auth/reset-password/secret3"]);
    const logged = out.split("\n").filter((line) => line.includes("Complete request")).map((line) => JSON.parse(line) as { method: string; path: string; statusCode: number });
    expect(logged.map((line) => line.path)).toEqual(["/workflows/hooks/[hidden]", "/notify/actions/[hidden]", "/api/auth/reset-password/[hidden]"]);
    expect(logged.every((line) => line.method === "POST" && line.statusCode >= 200)).toBe(true);
    expect(out).not.toContain("secret1");
    expect(out).not.toContain("secret2");
    expect(out).not.toContain("secret3");
  }, 30_000);
});
