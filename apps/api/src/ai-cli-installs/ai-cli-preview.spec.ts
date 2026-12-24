import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AiProgram } from "../ai-programs/ai-program.entity";
import { specOf } from "../ai-programs/ai-programs.service";
import { ORG, OTHER_ORG, refusal } from "../host-credentials/host-credentials.fixture";
import { AiCliInstall } from "./ai-cli-install.entity";
import { aiCliHarness, type AiCliHarness } from "./ai-cli-installs.fixture";
import { AI_CLI_VERIFIED_MS, AiCliInstallsService } from "./ai-cli-installs.service";
import { AT, realAnswers, vendorFetch, VERSIONS } from "./vendor-answers.fixture";
import { VendorReader } from "./vendor-fetch";

/** What a person is shown before a version is saved: the same answer the save would come to, and nothing done. */

let h: AiCliHarness;
beforeEach(async () => { h = await aiCliHarness(); });
afterEach(async () => { await h.close(); });
const stored = (): Promise<AiCliInstall[]> => h.db.getRepository(AiCliInstall).find();

describe("a preview of an install", () => {
  it("[TC-PDWEB-593] says how it was checked, what is fetched and unpacked, and which hosts get it, and stores nothing", async () => {
    const [tagged, named] = [await h.host(["build"]), await h.host()];
    await h.host();
    await h.host(["build"], OTHER_ORG);
    const agent = await h.up(tagged);
    const lists = agent.lists.length;
    const shown = await h.service.preview(ORG, "codex", { version: VERSIONS.codex, targets: [{ tag: "build" }, { hostId: named.toUpperCase() }] }, "u1");
    expect(shown).toMatchObject({ version: VERSIONS.codex, checkedBy: "digest", hosts: [{ hostId: tagged, label: "host-1", by: "tag" }, { hostId: named, label: "host-2", by: "host" }] });
    expect(shown.files.find(({ platform }) => platform === "linux-x64")).toEqual({ platform: "linux-x64", size: 199_672_769, unpackedSize: 4 * 199_672_769 });
    await h.settle();
    expect([await stored(), await h.rows(), agent.lists.length, h.audits]).toEqual([[], [], lists, []]);
    // The save comes to the same.
    await h.set("codex", VERSIONS.codex, { tag: "build" }, { hostId: named });
    const [install] = (await h.service.list(ORG)).installs;
    expect(install!.hosts.map(({ hostId, label, by }) => ({ hostId, label, by }))).toEqual(shown.hosts as never);
    expect(install!.files).toEqual(shown.files.map(({ platform, size }) => ({ platform, size })));
    expect(install!.checkedBy).toBe(shown.checkedBy);
  });

  it("[TC-PDWEB-593] a version that is set already is not looked up again: what is shown is what is pinned", async () => {
    await h.set("claude", VERSIONS.claude, { tag: "build" });
    const host = await h.host(["gpu"]);
    const asked = h.vendor.asked.length;
    expect(await h.service.preview(ORG, "claude", { version: VERSIONS.claude, targets: [{ tag: "gpu" }] }, "u1")).toMatchObject({ checkedBy: "signature", hosts: [{ hostId: host, by: "tag" }] });
    expect(h.vendor.asked.length).toBe(asked);
    expect((await h.service.list(ORG)).installs[0]!.targets).toEqual([{ tag: "build" }]);
  });

  it("[TC-PDWEB-593] refuses what the save refuses, and asks the vendor nothing before the input is right", async () => {
    const [theirs, desktop] = [await h.host([], OTHER_ORG), await h.host()];
    h.shared.add(desktop);
    const programs = h.db.getRepository(AiProgram);
    await programs.save(programs.create({ organizationId: ORG, programId: "codex", spec: specOf({ id: "codex", label: "Codex", command: "my-codex" } as never) }));
    const cases: [string, string, { tag?: string; hostId?: string }[], string][] = [
      ["agy", "1.0.0", [], "AI_CLI_UNKNOWN"], ["claude", "latest", [], "AI_CLI_INVALID"], ["claude", "2.1.117", [], "AI_CLI_INVALID"],
      ["claude", VERSIONS.claude, [{}], "AI_CLI_INVALID"], ["claude", VERSIONS.claude, Array.from({ length: 17 }, (_, at) => ({ tag: `t${at}` })), "AI_CLI_INVALID"],
      ["claude", VERSIONS.claude, [{ hostId: theirs }], "HOST_NOT_FOUND"], ["claude", VERSIONS.claude, [{ hostId: desktop }], "AI_CLI_INVALID"],
      ["codex", VERSIONS.codex, [], "AI_CLI_COMMAND_REPLACED"],
    ];
    for (const [id, version, targets, code] of cases) {
      const input = { version, targets };
      expect([id, version, (await refusal(h.service.preview(ORG, id, input, "u1"))).code]).toEqual([id, version, code]);
      expect([id, version, (await refusal(h.service.set(ORG, id, input, null))).code]).toEqual([id, version, code]);
    }
    expect(h.vendor.asked).toEqual([]);
    expect((await refusal(h.service.preview(ORG, "claude", { version: "9.9.999", targets: [] }, "u1"))).code).toBe("AI_CLI_VERSION_UNKNOWN");
  });

  it("[TC-PDHOST-120] pressed again and again, and saved then, the vendor is asked once for a version", async () => {
    const input = { version: VERSIONS.opencode, targets: [] };
    const [first] = await Promise.all(["u1", "u1", "u2", "u1"].map((by) => h.service.preview(ORG, "opencode", input, by)));
    const once = h.vendor.asked.length;
    expect(new Set(h.vendor.asked).size).toBe(once);
    await h.set("opencode", VERSIONS.opencode);
    expect([h.vendor.asked.length, (await stored())[0]!.files.map(({ size }) => size)]).toEqual([once, first!.files.map(({ size }) => size)]);
    // Another version is another question, and so is the same one later: an answer is not kept for good.
    await h.service.remove(ORG, "opencode");
    h.clock.time += AI_CLI_VERIFIED_MS;
    await h.service.preview(ORG, "opencode", input, "u1");
    expect(h.vendor.asked.length).toBe(2 * once);
  });

  it("[TC-PDHOST-120] a version that did not verify is asked for anew, one question of a person after another", async () => {
    let [under, most, asked] = [0, 0, 0];
    const service = new AiCliInstallsService(h.db, { desktopShared: async () => new Set() }, new VendorReader(async (url) => {
      asked += url.endsWith(".sig") ? 0 : 1;
      under += 1;
      most = Math.max(most, under);
      await Bun.sleep(2);
      under -= 1;
      return new Response("no", { status: 404 });
    }));
    const versions = ["2.1.301", "2.1.302", "2.1.303", "2.1.301"];
    const ask = (by: (at: number) => string) => Promise.all(versions.map(async (version, at) => (await refusal(service.preview(ORG, "claude", { version, targets: [] }, by(at)))).code));
    expect(await ask(() => "u1")).toEqual(Array.from({ length: 4 }, () => "AI_CLI_VERSION_UNKNOWN"));
    // Two requests make one check: the list and its signature.
    expect([asked, most]).toEqual([4, 2]);
    await ask((at) => `u${at}`);
    expect(most).toBeGreaterThan(2);
  });

  it("[TC-PDWEB-593] shows nothing of files that do not verify", async () => {
    const answers = realAnswers();
    const other = AT.manifest.replace(VERSIONS.claude, "2.1.358");
    answers.set(other, answers.get(AT.manifest)!);
    answers.set(`${other}.sig`, answers.get(AT.signature)!);
    const service = new AiCliInstallsService(h.db, { desktopShared: async () => new Set() }, new VendorReader(vendorFetch(answers).fetcher));
    expect(await refusal(service.preview(ORG, "claude", { version: "2.1.358", targets: [] }, "u1"))).toMatchObject({ code: "AI_CLI_NOT_VERIFIED", status: 502 });
  });
});
