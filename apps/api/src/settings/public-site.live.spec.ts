import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { IMAGE_POLICY } from "../auth/inherited-routes";
import { type Json, type Key, keyDoors, type KeyDoors } from "../key-permissions/key-doors.fixture";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** What an administrator, or a key of theirs, puts on the pages everybody is served: asked of the running API. */

let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let admin: Key;

beforeAll(async () => {
  api = await startLiveApi();
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await doors.ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
  admin = await doors.makeKey();
}, 60_000);
afterAll(async () => { await api?.stop(); });

const SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\"><style>rect{fill:red}</style><rect width=\"9\" height=\"9\"/><script>1</script></svg>";
function icon(text = SVG): FormData {
  const form = new FormData();
  form.set("file", new File([text], "icon.svg", { type: "image/svg+xml" }));
  return form;
}
const get = (path: string, headers: Record<string, string> = {}): Promise<Response> => fetch(`http://127.0.0.1:${api.port}${path}`, { headers });

describe("the site's icon", () => {
  it("[TC-PDMCP-523] is changed by a signed-in administrator and by no key, and is served so that nothing in it runs", async () => {
    const refused = { status: 403, code: "API_KEY_FORBIDDEN(surface)" };
    for (const key of [admin, await doors.makeKey("write")]) {
      for (const path of ["/site/favicon", "/site/favicon/"]) expect(await doors.rest(key, "POST", path, icon())).toMatchObject(refused);
    }
    expect((await get("/site/favicon")).status).toBe(404);

    const { version } = await doors.ok(owner, "POST", "/site/favicon", icon());
    const safe = ["nosniff", IMAGE_POLICY];
    const kept = (answer: Response): unknown[] => [answer.headers.get("x-content-type-options"), answer.headers.get("content-security-policy")];
    for (const path of ["/site/favicon", `/site/favicon?v=${String(version)}`]) {
      const answer = await get(path, admin.who);
      expect([answer.status, answer.headers.get("content-type"), ...kept(answer)]).toEqual([200, "image/svg+xml", ...safe]);
      expect(await answer.text()).toBe(SVG);
      // An answer without the file renews the headers of the copy a browser has.
      const again = await get(path, { "if-none-match": answer.headers.get("etag") ?? "" });
      expect([again.status, ...kept(again)]).toEqual([304, ...safe]);
    }
  });
});

describe("the links of the public footer", () => {
  const shown = (): Promise<Json> => doors.ok({}, "GET", "/site/settings");
  const good = ["https://example.com/terms?a=b#c", "HTTP://example.com", "/terms", "/terms/../privacy?x=1", ""];
  const bad = [
    "javascript:void(0)", "JavaScript:void(0)", " javascript:void(0)", "java\nscript:void(0)", "\u0001javascript:void(0)", "data:text/html,x", "vbscript:x", "ftp://example.com",
    "//example.com", "/\\example.com", "\\\\example.com", "/\t/example.com", "/terms\r\n", "https://", "https:example.com", "terms", "example.com/terms", "https://example.com/\u0000",
  ];

  it("[TC-PDMCP-524] take a web address or a page of this site, from a person and a key, over REST and MCP, and nothing of another request is saved", async () => {
    for (const value of good) {
      for (const name of ["termsUrl", "privacyUrl"]) {
        await doors.ok(owner, "PUT", "/site/settings", { [name]: value });
        expect((await shown())[name]).toBe(value);
      }
    }
    await doors.ok(owner, "PUT", "/site/settings", { name: "Before", termsUrl: "/terms", privacyUrl: "/privacy" });
    for (const value of bad) {
      for (const name of ["termsUrl", "privacyUrl"]) {
        const asked = { name: "After", [name]: value };
        expect([value, await api.ask(owner, "PUT", "/site/settings", asked)]).toMatchObject([value, { status: 400, code: "SITE_LINK_INVALID" }]);
        expect([value, await doors.rest(admin, "PUT", "/site/settings", asked)]).toMatchObject([value, { status: 400, code: "SITE_LINK_INVALID" }]);
      }
    }
    expect((await doors.tool(admin, "site_settings_set", { settings: { name: "After", termsUrl: "javascript:void(0)" } })).code).toBe("SITE_LINK_INVALID");
    expect(await shown()).toMatchObject({ name: "Before", termsUrl: "/terms", privacyUrl: "/privacy" });
    expect((await doors.tool(admin, "site_settings_set", { settings: { termsUrl: "https://example.com/t" } })).status).toBe(200);
    expect(await shown()).toMatchObject({ termsUrl: "https://example.com/t" });
  });

  it("[TC-PDMCP-524] another value saved before is not set for whoever reads the settings, and the rest of them is", async () => {
    await doors.ok(owner, "PUT", "/site/settings", { name: "Here", termsUrl: "/terms", privacyUrl: "/privacy" });
    const db = new Database(api.databaseFile);
    try {
      db.run("PRAGMA busy_timeout = 5000");
      expect(db.query("UPDATE app_setting SET value = 'javascript:void(0)' WHERE key = 'site.termsUrl'").run().changes).toBe(1);
    } finally { db.close(); }
    // Any write makes the server read its settings again.
    await doors.ok(owner, "PUT", "/site/settings", { description: "again" });
    expect(await shown()).toMatchObject({ name: "Here", termsUrl: null, privacyUrl: "/privacy" });
    const said = await doors.tool(admin, "site_settings_get", {});
    expect([said.status, said.text.includes("javascript:")]).toEqual([200, false]);
  });
});
