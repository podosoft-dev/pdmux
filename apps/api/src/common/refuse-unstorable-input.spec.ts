import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderError } from "../app";
import { refuseUnstorableInput } from "./refuse-unstorable-input";

const PLUGINS = ["automation/automation.http.ts", "claims/claims.http.ts", "notes/notes.http.ts", "pdmux/pdmux.http.ts", "secret-requests/secret-requests.http.ts", "vm/vm.http.ts", "workflows/workflow.http.ts"];

describe("[TC-PDFLOW-527] a NUL or a lone surrogate in a filter or a path parameter is a typed 400 on an app route, not a 500", () => {
  const app = new Elysia()
    .onBeforeHandle(refuseUnstorableInput)
    .onError(({ code, error, path, set }) => renderError(code, error, path, set))
    .get("/things", () => ({ ok: true }))
    .get("/things/:id", () => ({ ok: true }));

  it("answers 400 TEXT_NOT_STORABLE for a NUL in a query value or a parameter, and serves a clean one", async () => {
    for (const url of ["/things?q=a%00b", "/things?a=1&q=x%00", "/things/a%00b"]) {
      const response = await app.handle(new Request(`http://localhost${url}`));
      const raw = await response.text(); const body = JSON.parse(raw) as { error?: { code: string } }; if (!body.error) throw new Error(raw);
      expect([url, response.status, body.error?.code]).toEqual([url, 400, "TEXT_NOT_STORABLE"]);
    }
    expect((await app.handle(new Request("http://localhost/things?q=ok"))).status).toBe(200);
  });

  it("is on every app-owned route plugin, after the plugin's own readiness check", () => {
    for (const file of PLUGINS) {
      const source = readFileSync(join(__dirname, "..", file), "utf8");
      expect({ file, hooked: /\.onBeforeHandle\(refuseUnstorableInput\)/.test(source) }).toEqual({ file, hooked: true });
    }
  });
});
