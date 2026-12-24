import { readdirSync, readFileSync } from "node:fs";
import { ApiError } from "@podosoft/podokit-api-client";
import type { AiCliHostView, AiCliInstallList } from "@pdmux/core";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import type { Messages } from "../src/lib/i18n/messages";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: {} } } }));
vi.mock("$app/env", () => ({ browser: false, dev: false }));
vi.mock("#lib/dashboard/api.js", () => ({ errorCode: (cause: unknown) => (cause instanceof ApiError ? cause.code : "NETWORK_ERROR") }));
vi.mock("#lib/api.js", () => ({ api: {} }));
const { byStanding, removal, standingOf, standingTone, standings, unsettled } = await import("../src/lib/ai-cli-installs/standing");
const { bytesText, freeNeeded, sizeRange, SPARE_BYTES } = await import("../src/lib/ai-cli-installs/sizes");
const { aiCliFailure, aiCliWords, refusedFields, summaryOf } = await import("../src/lib/ai-cli-installs/words");

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, ROOT), "utf8");
const words = (catalogue: unknown): Messages => catalogue as Messages;
const LATER = "2026-12-24T01:05:00Z";
const host = (over: Partial<AiCliHostView> = {}): AiCliHostView =>
  ({ hostId: "h1", label: "one", by: "tag", state: "installed", code: null, version: "1.0.0", inUse: null, tries: 1, nextTryAt: null, changedAt: "2026-12-24T01:00:00Z", signedIn: true, ...over });
const list = (...hosts: AiCliHostView[]): AiCliInstallList =>
  ({ installs: [{ programId: "claude", version: "1.0.0", checkedBy: "signature", revision: "r", files: [], targets: [], hosts, createdAt: "", updatedAt: "" }], removing: [] });

describe("how an AI CLI stands on a host", () => {
  it.each([
    [{}, "installed"], [{ state: "waiting" }, "waiting"], [{ state: "downloading" }, "downloading"], [{ state: "removing" }, "removing"],
    [{ state: "failed", code: "AI_CLI_DISK" }, "failed"], [{ state: "failed", code: "AI_CLI_DISK", nextTryAt: LATER }, "retrying"],
    [{ state: "failed", code: "AGENT_UPDATE_REQUIRED" }, "agentUpdate"], [{ state: "removing", code: "AGENT_UPDATE_REQUIRED" }, "agentUpdate"], [{ state: "of-a-later-agent" }, "unknown"],
  ] as const)("[TC-PDWEB-594] %j is %s", (over, standing) => {
    expect(standingOf(host(over))).toBe(standing);
  });

  it("[TC-PDWEB-594] what a person has to act on comes first, and only that is red", () => {
    const hosts = [host({ hostId: "a" }), host({ hostId: "b", state: "waiting" }), host({ hostId: "c", state: "failed", code: "X" }), host({ hostId: "d", state: "failed", code: "X", nextTryAt: LATER })];
    expect(byStanding(hosts).map(({ hostId }) => hostId)).toEqual(["c", "d", "b", "a"]);
    expect(standings(hosts).map(({ standing, count }) => `${standing} ${count}`)).toEqual(["failed 1", "retrying 1", "waiting 1", "installed 1"]);
    const all = Object.keys(en.aiCliInstalls.states) as Parameters<typeof standingTone>[0][];
    expect(all.filter((one) => standingTone(one) === "text-status-danger")).toEqual(["failed"]);
  });

  it.each([["en", en], ["ko", ko]] as const)("[TC-PDWEB-594] the line of a program says all is there, or what is not (%s)", (locale, catalogue) => {
    const { states, summary } = catalogue.aiCliInstalls;
    const said = (...hosts: AiCliHostView[]): string[] => summaryOf(hosts, words(catalogue)).map(({ text }) => text);
    const mixed = said(host(), host({ state: "failed" }), host({ state: "waiting" }));
    if (locale === "en") expect([said(host(), host()), mixed]).toEqual([["Installed on 2 hosts"], ["Failed: 1 of 3", "Waiting: 1"]]);
    expect(said(host(), host())[0]).toContain("2");
    expect(mixed).toHaveLength(2);
    expect(mixed[0]).toMatch(/3.*1|1.*3/);
    expect(mixed.map((text, index) => text.includes([states.failed, states.waiting][index]!))).toEqual([true, true]);
    expect(said()).toEqual([summary.none]);
  });

  it("[TC-PDWEB-594] the page asks again only while something is under way", () => {
    const now = Date.parse("2026-12-24T01:00:30Z");
    for (const over of [{ state: "waiting" }, { state: "downloading" }, { state: "failed", nextTryAt: LATER }, { signedIn: null }]) expect([over, unsettled(list(host(over)), now)]).toEqual([over, true]);
    for (const over of [{}, { state: "failed" }, { state: "failed", code: "AGENT_UPDATE_REQUIRED" }, { state: "later" }, { signedIn: false }]) expect([over, unsettled(list(host(over)), now)]).toEqual([over, false]);
    // A CLI that cannot say whether it is signed in is not waited for for ever.
    expect(unsettled(list(host({ signedIn: null })), now + 60_000)).toBe(false);
    expect(unsettled({ installs: [], removing: [{ programId: "claude", hosts: [host({ state: "removing", by: null })] }] }, now)).toBe(true);
  });

  it("[TC-PDWEB-594] giving it up counts the hosts that have it now and later, and leaves out one that never got anything", () => {
    const hosts = [host({ hostId: "on" }), host({ hostId: "away" }), host({ hostId: "began", version: null }), host({ hostId: "never", version: null, tries: 0, state: "waiting" })];
    expect(removal(hosts, new Set(["on", "began", "never"]))).toEqual({ now: 2, later: 1 });
  });
});

describe("the sizes", () => {
  it("[TC-PDWEB-593] are one number, or the smallest and the largest where the platforms differ", () => {
    expect([bytesText(326_400_000, "en"), bytesText(999_600_000, "en"), bytesText(1_290_000_000, "ko"), bytesText(10, "en")]).toEqual(["326 MB", "1 GB", "1.3GB", "1 MB"]);
    expect([sizeRange([177_929_905, 201_463_014], "en"), sizeRange([25_074_423, 25_074_423], "en"), sizeRange([], "en")]).toEqual(["178 MB – 201 MB", "25 MB", ""]);
  });

  it("[TC-PDWEB-593] the free space said is what the agent asks for", () => {
    expect(freeNeeded([{ size: 1, unpackedSize: 9 }, { size: 5, unpackedSize: 6 }])).toBe(11 + SPARE_BYTES);
    const keeper = read("agent/internal/aicli/keeper.go");
    expect(keeper).toMatch(/spareBytes = 1 << 30\n/);
    expect(keeper).toContain("need := file.Size + file.UnpackedSize + spareBytes");
  });
});

describe("the words for the codes", () => {
  /** Every code the server's part, the validator and the agent have in quotes, and those the contract names. */
  const server = readdirSync(new URL("apps/api/src/ai-cli-installs/", ROOT)).filter((name) => /^[a-z-]+(\.service)?\.ts$/.test(name)).map((name) => `apps/api/src/ai-cli-installs/${name}`);
  const agent = readdirSync(new URL("agent/internal/aicli/", ROOT)).filter((name) => name.endsWith(".go") && !name.endsWith("_test.go")).map((name) => `agent/internal/aicli/${name}`);
  const quoted = [...server, ...agent, "packages/core/src/ai-cli-installs.ts", "apps/api/src/pdmux/pdmux.http.ts", "apps/api/src/fleet/credential-grant.ts"]
    .flatMap((path) => [...read(path).matchAll(/["'](AI_CLI_[A-Z_]+)["']/g)].map((match) => match[1]!));
  const thrown = server.flatMap((path) => [...read(path).matchAll(/AppException\(\s*["']([A-Z_]+)["']/g)].map((match) => match[1]!));
  const contract = read("docs/CONTRACTS.md");
  const named = ["C6-11", "C10"].flatMap((part) => {
    const from = contract.indexOf(`\n## ${part}. `);
    return [...contract.slice(from, contract.indexOf("\n## ", from + 1)).matchAll(/`((?:AI_CLI|AGENT|HOST)_[A-Z_]+)`/g)].map((match) => match[1]!);
  });
  const codes = new Set([...quoted, ...thrown, ...named, "FLEET_ADMIN_REQUIRED", "VALIDATION_ERROR", "NETWORK_ERROR"]);

  it("[TC-PDWEB-594] are looked for where they come from", () => {
    expect(server.length).toBeGreaterThan(6);
    for (const code of ["AI_CLI_COMMAND_REPLACED", "AI_CLI_NOT_VERIFIED", "AI_CLI_NO_ANSWER", "AI_CLI_VERSION_UNSUPPORTED", "AI_CLI_PERSON_REQUIRED", "AI_CLI_ARCHIVE", "AI_CLI_UNAVAILABLE", "AGENT_UPDATE_REQUIRED", "HOST_NOT_FOUND"]) expect(codes).toContain(code);
  });

  it.each([["en", en], ["ko", ko]] as const)("[TC-PDWEB-594] every code has its own sentence (%s)", (_, catalogue) => {
    const errors = catalogue.aiCliInstalls.errors as Record<string, string>;
    expect([...codes].filter((code) => !errors[code] || errors[code] === errors.other)).toEqual([]);
    expect(Object.keys(errors).filter((code) => code !== "other" && !codes.has(code))).toEqual([]);
    expect(aiCliWords("SOMETHING_LATER", words(catalogue))).toBe(errors.other);
  });

  it.each([["en", en], ["ko", ko]] as const)("[TC-PDWEB-593] every way a version is checked is told apart, and a hash alone is not called a signature (%s)", (locale, catalogue) => {
    const checks = catalogue.aiCliInstalls.checks;
    const union = /export type AiCliCheck = ([^;]+);/.exec(read("packages/core/src/ai-cli-installs.ts"))![1]!;
    expect(Object.keys(checks).sort()).toEqual([...union.matchAll(/'(\w+)'/g)].map((match) => match[1]!).sort());
    expect(new Set(Object.values(checks)).size).toBe(3);
    if (locale === "en") expect(checks.digest).toContain("No signature was checked");
    expect(checks.registry).toContain("npm");
  });

  it("[TC-PDWEB-593] the answer's fields are named, never the server's text", () => {
    const refused = (code: string, details?: unknown): ApiError => new ApiError(code, "server text", 400, details);
    expect(aiCliFailure(refused("BRAND_NEW"), words(en))).toBe(en.aiCliInstalls.errors.other);
    expect(refusedFields(refused("AI_CLI_INVALID", { problems: [{ field: "targets", code: "AI_CLI_HOST_DESKTOP" }] }))).toEqual({ targets: "AI_CLI_HOST_DESKTOP" });
    expect([refusedFields(refused("AI_CLI_CHANGED", { problems: [] })), refusedFields(refused("AI_CLI_INVALID", { problems: "?" }))]).toEqual([{}, {}]);
  });
});
