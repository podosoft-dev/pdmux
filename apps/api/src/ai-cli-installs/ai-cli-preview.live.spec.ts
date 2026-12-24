import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";
import { VERSIONS } from "./vendor-answers.fixture";

/** The preview asked of the running API: who may, what is taken, and that nothing is left behind. */

const AT = "/ai-cli-installs/preview";
const INPUT = { programId: "claude", version: VERSIONS.claude, targets: [{ tag: "build" }] };
let api: LiveApi;
let admin: Who;

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "error" });
  admin = (await api.signIn(LIVE_ADMIN)).who;
}, 30_000);
afterAll(async () => { await api?.stop(); });

describe("the preview over HTTP", () => {
  it("[TC-PDWEB-593] answers a signed-in administrator, and leaves no install and no audit entry", async () => {
    const made = await api.ask(admin, "POST", "/hosts", { label: "one", tags: ["build"] });
    const answer = await api.ask(admin, "POST", AT, INPUT);
    expect([answer.status < 300, answer.body.checkedBy, answer.body.hosts]).toEqual([true, "signature", [{ hostId: made.body.id, label: "one", by: "tag" }]]);
    expect(Object.keys((answer.body.files as object[])[0]!).sort()).toEqual(["platform", "size", "unpackedSize"]);
    expect((await api.ask(admin, "GET", "/ai-cli-installs")).body as unknown).toEqual({ installs: [], removing: [] });
    const entries = Object.values((await api.ask(admin, "GET", "/audit-logs?limit=100")).body) as unknown as { action: string }[];
    expect(entries.some(({ action }) => action === "host.create")).toBe(true);
    expect(entries.filter(({ action }) => action.startsWith("ai-cli"))).toEqual([]);
  });

  it("[TC-PDWEB-594] the list says of each host that nobody knows yet whether the CLI is signed in there", async () => {
    await api.ask(admin, "PUT", "/ai-cli-installs/claude", { version: INPUT.version, targets: INPUT.targets });
    expect((await api.ask(admin, "GET", "/ai-cli-installs")).body).toMatchObject({ installs: [{ programId: "claude", hosts: [{ label: "one", signedIn: null }] }] });
    await api.ask(admin, "DELETE", "/ai-cli-installs/claude");
  });

  it("[TC-PDWEB-593] takes no more than the save takes, and nobody but the person who may save", async () => {
    for (const extra of [{ url: "https://example.com/x" }, { command: "sh" }, { files: [] }]) expect((await api.ask(admin, "POST", AT, { ...INPUT, ...extra })).code).toBe("VALIDATION_ERROR");
    expect((await api.ask(admin, "POST", AT, { ...INPUT, programId: undefined })).code).toBe("VALIDATION_ERROR");
    const org = String((await api.ask(admin, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).body.id);
    const { who: member, id } = await api.signIn("member@example.com");
    await api.ask(admin, "PUT", "/account/settings", { teams: true });
    await api.ask(admin, "POST", "/account/org-member", { organizationId: org, userId: id, role: "admin" });
    await api.ask(member, "POST", "/api/auth/organization/set-active", { organizationId: org });
    expect((await api.ask(member, "POST", AT, INPUT)).code).toBe("FLEET_ADMIN_REQUIRED");
    for (const tier of ["write", "admin"]) {
      const key = { "x-api-key": String((await api.ask(admin, "POST", "/account/api-keys", { name: `${tier} key`, tier, scopes: [] })).body.key) };
      expect([tier, (await api.ask(key, "POST", AT, INPUT)).code]).toEqual([tier, "AI_CLI_PERSON_REQUIRED"]);
    }
    expect((await api.ask({}, "POST", AT, INPUT)).status).toBe(401);
  });
});
