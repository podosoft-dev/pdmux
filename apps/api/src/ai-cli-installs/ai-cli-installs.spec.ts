import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AiProgram } from "../ai-programs/ai-program.entity";
import { specOf } from "../ai-programs/ai-programs.service";
import { ORG, OTHER_ORG, refusal } from "../host-credentials/host-credentials.fixture";
import { AiCliInstall } from "./ai-cli-install.entity";
import { aiCliHarness, type AiCliHarness } from "./ai-cli-installs.fixture";
import { AT, realAnswers, vendorFetch, VERSIONS } from "./vendor-answers.fixture";
import { VendorReader } from "./vendor-fetch";
import { AiCliInstallsService } from "./ai-cli-installs.service";

let h: AiCliHarness;
beforeEach(async () => { h = await aiCliHarness(); });
afterEach(async () => { await h.close(); });
const stored = (): Promise<AiCliInstall[]> => h.db.getRepository(AiCliInstall).find();
const reached = async (): Promise<string[]> => (await h.service.list(ORG)).installs.flatMap(({ programId, hosts }) => hosts.filter(({ by }) => by !== null).map(({ label, by }) => `${programId} ${label} ${by}`));

describe("what is saved", () => {
  it("[TC-PDHOST-117] refuses a version before anybody is asked, and a program it does not know", async () => {
    for (const [id, version, code] of [["claude", "latest", "AI_CLI_INVALID"], ["claude", "2.1.117", "AI_CLI_INVALID"], ["opencode", "2.6.7", "AI_CLI_INVALID"], ["agy", "1.0.0", "AI_CLI_UNKNOWN"], ["gemini", "0.74.1", "AI_CLI_UNKNOWN"]] as const) {
      expect([id, (await refusal(h.service.set(ORG, id, { version, targets: [] }, null))).code]).toEqual([id, code]);
    }
    expect((await refusal(h.service.set(ORG, "opencode", { version: "2.6.7", targets: [] }, null))).text).toContain("AI_CLI_VERSION_UNSUPPORTED");
    expect(h.vendor.asked).toEqual([]);
    expect((await refusal(h.service.set(ORG, "claude", { version: "9.9.999", targets: [] }, null))).code).toBe("AI_CLI_VERSION_UNKNOWN");
    expect(await stored()).toEqual([]);
  });

  it("[TC-PDHOST-117] a scope's own program with another command stands in the way, and one with the same does not", async () => {
    const programs = h.db.getRepository(AiProgram);
    const spec = (command: string) => specOf({ id: "codex", label: "Codex", command } as never);
    const { id } = await programs.save(programs.create({ organizationId: ORG, programId: "codex", spec: spec("my-codex") }));
    expect((await refusal(h.service.set(ORG, "codex", { version: VERSIONS.codex, targets: [] }, null))).code).toBe("AI_CLI_COMMAND_REPLACED");
    expect([await stored(), h.vendor.asked]).toEqual([[], []]);
    await h.set("claude", VERSIONS.claude);
    await programs.update({ id }, { spec: spec("codex") });
    await h.set("codex", VERSIONS.codex);
    expect((await stored()).map(({ programId }) => programId).sort()).toEqual(["claude", "codex"]);
  });

  it("[TC-PDHOST-118] nothing is stored of a version that does not verify, and the one before stays", async () => {
    await h.set("claude", VERSIONS.claude, { tag: "build" });
    const [before] = await stored();
    const answers = realAnswers();
    const other = AT.manifest.replace(VERSIONS.claude, "2.1.358");
    answers.set(other, answers.get(AT.manifest)!);
    answers.set(`${other}.sig`, answers.get(AT.signature)!);
    const service = new AiCliInstallsService(h.db, { desktopShared: async () => new Set() }, new VendorReader(vendorFetch(answers).fetcher));
    expect(await refusal(service.set(ORG, "claude", { version: "2.1.358", targets: [] }, null))).toMatchObject({ code: "AI_CLI_NOT_VERIFIED", status: 502 });
    expect(await stored()).toEqual([before!]);
    expect(await service.list(ORG)).toMatchObject({ installs: [{ version: VERSIONS.claude, targets: [{ tag: "build" }] }] });
  });

  it("[TC-PDHOST-117] where to is not saved for a version that somebody else replaced meanwhile", async () => {
    await h.set("claude", VERSIONS.claude, { tag: "build" });
    let saving!: Promise<{ code: string }>;
    await h.service.writing(ORG, async () => {
      saving = refusal(h.service.set(ORG, "claude", { version: VERSIONS.claude, targets: [{ tag: "gpu" }] }, null));
      await Bun.sleep(20);
      await h.db.getRepository(AiCliInstall).update({ programId: "claude" }, { version: "2.1.400", revision: crypto.randomUUID() });
    });
    expect(await saving).toMatchObject({ code: "AI_CLI_CHANGED", status: 409 });
    expect((await h.service.list(ORG)).installs).toMatchObject([{ version: "2.1.400", targets: [{ tag: "build" }] }]);
  });

  it("[TC-PDAGENT-572] a version that would change a person's own CLI is neither checked nor saved, and says why", async () => {
    for (const [id, version] of [["claude", "2.1.117"], ["codex", "0.144.6"], ["opencode", "1.18.35"]] as const) {
      const input = { version, targets: [] };
      for (const work of [h.service.set(ORG, id, input, null), h.service.preview(ORG, id, input, "u1")]) {
        const refused = await refusal(work);
        expect([id, refused.code, refused.text.includes("AI_CLI_VERSION_TOO_OLD")]).toEqual([id, "AI_CLI_INVALID", true]);
      }
    }
    expect([await stored(), h.vendor.asked]).toEqual([[], []]);
  });

  it("[TC-PDHOST-118] saving the same version again asks nobody and keeps the pinned hashes", async () => {
    await h.set("claude", VERSIONS.claude, { tag: "build" });
    const [before] = await stored();
    const asked = h.vendor.asked.length;
    expect(asked).toBeGreaterThan(0);
    await h.set("claude", VERSIONS.claude, { tag: "gpu" });
    const [after] = await stored();
    expect(h.vendor.asked.length).toBe(asked);
    expect([after!.files, after!.revision, after!.id]).toEqual([before!.files, before!.revision, before!.id]);
    expect((await h.service.list(ORG)).installs[0]!.targets).toEqual([{ tag: "gpu" }]);
  });
});

describe("where it goes", () => {
  it("[TC-PDHOST-120] a tag reaches the hosts that have it, those tagged later, and none that lost it", async () => {
    const [a, b] = [await h.host(["build"]), await h.host()];
    await h.host(["build"], OTHER_ORG);
    await h.set("claude", VERSIONS.claude, { tag: "build" });
    expect(await reached()).toEqual(["claude host-1 tag"]);
    await h.hosts.update(ORG, b, { tags: ["build", "x"] });
    await h.settle();
    expect(await reached()).toEqual(["claude host-1 tag", "claude host-2 tag"]);
    expect((await h.rows()).map(({ hostId }) => hostId).sort()).toEqual([a, b].sort());
    const made = await h.hosts.create(ORG, { label: "later", tags: ["build"] });
    await h.settle();
    expect(await h.stands(made.id, "claude")).toBe("waiting - - 0");
    await h.hosts.update(ORG, a, { tags: [] });
    await h.settle();
    // Nothing was ever sent there, so there is nothing to remove.
    expect([await h.stands(a, "claude"), await reached()]).toEqual(["-", ["claude host-2 tag", "claude later tag"]]);
  });

  it("[TC-PDHOST-120] a host named itself comes before its tag, has it once, and keeps it without the tag", async () => {
    const a = await h.host(["build"]);
    await h.set("claude", VERSIONS.claude, { tag: "build" }, { hostId: a.toUpperCase() });
    expect(await reached()).toEqual(["claude host-1 host"]);
    expect(await h.rows()).toHaveLength(1);
    await h.hosts.update(ORG, a, { tags: [] });
    await h.settle();
    expect(await reached()).toEqual(["claude host-1 host"]);
  });

  it("[TC-PDHOST-120] another scope's host, one a desktop app shares, and neither or both are refused", async () => {
    const [mine, theirs] = [await h.host(), await h.host([], OTHER_ORG)];
    const set = (...targets: { tag?: string; hostId?: string }[]) => refusal(h.service.set(ORG, "codex", { version: VERSIONS.codex, targets }, null));
    expect(await set({ hostId: theirs })).toMatchObject({ code: "HOST_NOT_FOUND", status: 404 });
    h.shared.add(mine);
    expect((await set({ hostId: mine })).text).toContain("AI_CLI_HOST_DESKTOP");
    for (const target of [{}, { tag: "a", hostId: mine }]) expect((await set(target)).code).toBe("AI_CLI_INVALID");
    expect([await stored(), h.vendor.asked]).toEqual([[], []]);
    await h.hosts.update(ORG, mine, { tags: ["build"] });
    await h.set("codex", VERSIONS.codex, { tag: "build" });
    expect(await reached()).toEqual([]);
  });

  it("[TC-PDHOST-119] another scope sees nothing of it, and for it nothing is there", async () => {
    await h.set("claude", VERSIONS.claude, { hostId: await h.host() });
    expect(await h.service.list(OTHER_ORG)).toEqual({ installs: [], removing: [] });
    expect(await refusal(h.service.remove(OTHER_ORG, "claude"))).toMatchObject({ code: "AI_CLI_NOT_SET", status: 404 });
    expect(await refusal(h.service.apply(OTHER_ORG, "claude"))).toMatchObject({ code: "AI_CLI_NOT_SET", status: 404 });
    // Its own version is a row of its own.
    await h.service.set(OTHER_ORG, "claude", { version: VERSIONS.claude, targets: [] }, null);
    await h.service.remove(OTHER_ORG, "claude");
    expect((await h.service.list(ORG)).installs).toHaveLength(1);
  });
});
