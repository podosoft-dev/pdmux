import { readdirSync, readFileSync } from "node:fs";
import { ApiError } from "@podosoft/podokit-api-client";
import { HOST_CREDENTIAL_KINDS, HOST_CREDENTIAL_LIMITS, HOST_CREDENTIAL_LOGINS, type HostCredentialView } from "@pdmux/core";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import type { HostView } from "../src/lib/dashboard/types";
import type { Messages } from "../src/lib/i18n/messages";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: {} } } }));
vi.mock("$app/env", () => ({ browser: false, dev: false }));
vi.mock("#lib/dashboard/api.js", () => ({ errorCode: (cause: unknown) => (cause instanceof ApiError ? cause.code : "NETWORK_ERROR") }));
vi.mock("#lib/api.js", () => ({ api: {} }));
const { DEVICE_SIGN_IN_PROGRAMS, signInLink } = await import("../src/lib/host-credentials/delivery");
const { byStanding, grantedBy, sendable, standingOf, standings, standingTone, unsettled, withdrawal } = await import("../src/lib/host-credentials/standing");
const { credentialFailure, credentialWords, hostWords, refusedFields } = await import("../src/lib/host-credentials/words");
const { hostsOfScope } = await import("../src/lib/host-credentials/scope-hosts.svelte");

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const host = (over: Record<string, unknown> = {}) => ({ hostId: "h1", label: "one", state: "applied", code: null, applied: "current" as const, changedAt: null, ...over });
const credential = (name: string, target: string, targets: HostCredentialView["targets"]): HostCredentialView =>
  ({ id: name, name, kind: "env", target, targets, replaceExisting: false, revision: "r", code: null, hosts: [], createdAt: "", updatedAt: "" });

describe("how a credential stands on a host", () => {
  it.each([
    [{}, "applied"], [{ applied: "old" }, "old"], [{ state: "waiting", applied: "none" }, "waiting"], [{ state: "waiting", applied: "old" }, "old"],
    [{ state: "failed", code: "CREDENTIAL_WRITE_FAILED" }, "failed"], [{ state: "failed", code: "AGENT_UPDATE_REQUIRED" }, "agentUpdate"],
    [{ state: "failed", code: "CREDENTIAL_UNREADABLE" }, "reenter"], [{ state: "conflict", code: "CREDENTIAL_CONFLICT" }, "conflict"],
    [{ state: "overridden" }, "overridden"], [{ state: "withdrawing" }, "withdrawing"], [{ state: "withdrawing", code: "CREDENTIAL_FILE_CHANGED" }, "byHand"],
    [{ state: "failed", code: "CREDENTIAL_HELD_UNKNOWN" }, "stopped"], [{ state: "withdrawing", code: "CREDENTIAL_HELD_UNKNOWN" }, "stopped"],
    [{ state: "removed" }, "withdrawn"], [{ state: "of-a-later-agent" }, "unknown"],
  ])("[TC-PDWEB-586] %j is %s", (over, standing) => {
    expect(standingOf(host(over))).toBe(standing);
  });

  it("[TC-PDWEB-586] a value that cannot be read has to be entered again wherever it goes, except where it is being taken away", () => {
    expect(standingOf(host(), true)).toBe("reenter");
    expect(standingOf(host({ state: "withdrawing" }), true)).toBe("withdrawing");
  });

  it("[TC-PDWEB-586] problems come first, and only what a person has to act on is red", () => {
    const hosts = [host(), host({ hostId: "h2", state: "waiting", applied: "none" }), host({ hostId: "h3", state: "failed", code: "X" }), host({ hostId: "h4" })];
    expect(standings(hosts)).toEqual([{ standing: "failed", count: 1 }, { standing: "waiting", count: 1 }, { standing: "applied", count: 2 }]);
    expect(byStanding(hosts).map(({ hostId }) => hostId)).toEqual(["h3", "h2", "h1", "h4"]);
    const words = Object.keys(en.hostCredentials.states) as Parameters<typeof standingTone>[0][];
    expect(words.filter((word) => standingTone(word) === "text-status-danger").sort()).toEqual(["byHand", "conflict", "failed", "reenter", "stopped"]);
  });

  it("[TC-PDWEB-586] only something still under way is worth asking about again", () => {
    expect(unsettled({ credentials: [{ ...credential("a", "A", []), hosts: [host({ state: "failed" }), host({ state: "conflict" })] }], withdrawing: [] })).toBe(false);
    expect(unsettled({ credentials: [], withdrawing: [{ id: "a", name: "a", kind: null, hosts: [host({ state: "withdrawing" })] }] })).toBe(true);
  });
});

describe("sending again", () => {
  it.each([
    [{ state: "failed", code: "CREDENTIAL_HELD_UNKNOWN" }, true], [{ state: "withdrawing", code: "CREDENTIAL_HELD_UNKNOWN" }, true],
    [{ state: "withdrawing", code: "CREDENTIAL_LOGOUT_FAILED" }, true], [{ state: "withdrawing", code: "CREDENTIAL_FILE_CHANGED" }, true], [{ state: "withdrawing" }, false],
    [{ state: "failed", code: "CREDENTIAL_WRITE_FAILED" }, true], [{ state: "waiting" }, true], [{ applied: "old" }, true], [{}, false],
    [{ state: "conflict", code: "CREDENTIAL_CONFLICT" }, false], [{ state: "failed", code: "CREDENTIAL_UNREADABLE" }, false], [{ state: "failed", code: "AGENT_UPDATE_REQUIRED" }, false],
  ])("[TC-PDWEB-586] is offered for %j: %s", (over, offered) => {
    expect(sendable(host(over))).toBe(offered);
  });
});

describe("what withdrawing does", () => {
  it("[TC-PDWEB-589] counts connected hosts now, the others later, and leaves out a host that was never sent anything", () => {
    const hosts = [
      host({ hostId: "on", sessions: { old: 1, current: 2 } }), host({ hostId: "on-its-way", state: "waiting", applied: "none" }),
      host({ hostId: "away", applied: "old", sessions: { old: 4, current: 0 } }), host({ hostId: "away-never", state: "waiting", applied: "none" }),
      host({ hostId: "failed", state: "failed", applied: "none" }), host({ hostId: "clash", state: "conflict", applied: "none" }),
    ];
    expect(withdrawal(hosts, new Set(["on", "on-its-way", "clash"]))).toEqual({ now: 2, later: 2, sessions: 7 });
    expect(withdrawal([], new Set())).toEqual({ now: 0, later: 0, sessions: 0 });
  });
});

describe("what tags hand out", () => {
  const all = [credential("gh", "GH_TOKEN", [{ tag: "build" }]), credential("a", "NPM", [{ tag: "build" }]), credential("b", "NPM", [{ tag: "deploy" }]), credential("direct", "D", [{ hostId: "h1" }])];
  it("[TC-PDWEB-590] names what is new to the host, not what it has", () => {
    expect(grantedBy(all, "h1", [], ["build"])).toEqual({ given: ["gh", "a"], clashing: [] });
    expect(grantedBy(all, "h1", ["build"], ["build", "plain"])).toEqual({ given: [], clashing: [] });
    expect(grantedBy(all, null, [], ["plain"])).toEqual({ given: [], clashing: [] });
  });
  it("[TC-PDWEB-590] two that take one place are not promised, and one that gets its place back is", () => {
    expect(grantedBy(all, null, ["build"], ["build", "deploy"])).toEqual({ given: [], clashing: ["a", "b"] });
    expect(grantedBy(all, null, ["build", "deploy"], ["build"])).toEqual({ given: ["a"], clashing: [] });
  });
});

describe("the words for error codes", () => {
  const SERVER = "apps/api/src/host-credentials";
  /** Every file that makes a code which this page can be given, and the contract that names them. */
  const sources = [
    ...readdirSync(new URL(`../../../${SERVER}`, import.meta.url)).filter((name) => /^[a-z-]+(\.(service|entity))?\.ts$/.test(name)).map((name) => `${SERVER}/${name}`),
    "apps/api/src/fleet/credential-grant.ts", "packages/core/src/host-credentials.ts", "agent/internal/credential/keeper.go", "agent/internal/jobs/jobs.go",
  ];
  const codes = new Set([
    ...sources.flatMap((path) => [...read(path).matchAll(/["']([A-Z]+(?:_[A-Z]+)+)["']/g)].map(([, code]) => code!)),
    ...[...(/^## C8\.[\s\S]*?(?=^## |(?![\s\S]))/m.exec(read("docs/CONTRACTS.md"))![0]).matchAll(/`([A-Z]+(?:_[A-Z]+)+)`/g)].map(([, code]) => code!),
  ]);
  /** Found there, and never on this page. */
  const NOT_SHOWN: Record<string, string> = {
    AGENT_SILENT: "the server says CREDENTIAL_NO_ANSWER", EXEC_BUSY: "the credential stays waiting", HOST_EXEC_UNSUPPORTED: "the server says AGENT_UPDATE_REQUIRED",
    VM_PROVIDER_UNCONFIRMED: "said where a machine is made", VM_PROVIDER_CHANGED: "said where a provider is saved",
    BASH_ENV: "a variable", NODE_OPTIONS: "a variable", GH_TOKEN: "a variable", GITHUB_TOKEN: "a variable",
    CODEX_API_KEY: "a variable", OPENAI_API_KEY: "a variable", AI_CLI_PERSON_REQUIRED: "said where AI programs are installed", SIGN_IN_NOT_OWN: "said to API keys only", CREDENTIAL_VALUE_PERSON_REQUIRED: "the same",
    KEY_PERMISSION_GONE: "the end of a key's sign-in, which this page does not follow", KEY_GONE: "the same",
  };

  it.each([["en", en], ["ko", ko]] as const)("[TC-PDWEB-586] every code has its own sentence (%s)", (_, catalogue) => {
    const errors = catalogue.hostCredentials.errors as Record<string, string>;
    expect(codes.size).toBeGreaterThan(50);
    expect(Object.keys(NOT_SHOWN).filter((code) => !codes.has(code) || errors[code])).toEqual([]);
    const shown = [...codes].filter((code) => !(code in NOT_SHOWN));
    expect(shown.filter((code) => !errors[code])).toEqual([]);
    expect(shown.filter((code) => credentialWords(code, catalogue as unknown as Messages) === errors.other)).toEqual([]);
    expect(credentialWords("SOMETHING_LATER", catalogue as unknown as Messages)).toBe(errors.other);
  });

  it.each([["en", en], ["ko", ko]] as const)("[TC-PDWEB-586] every way and sign-in the core knows has a name, and the limits said are the limits kept (%s)", (_, { hostCredentials: copy }) => {
    expect(Object.keys(copy.kinds)).toEqual([...HOST_CREDENTIAL_KINDS]);
    expect(Object.keys(copy.logins)).toEqual(Object.keys(HOST_CREDENTIAL_LOGINS));
    expect(copy.errors.CREDENTIAL_LIMIT).toContain(String(HOST_CREDENTIAL_LIMITS.credentials));
    expect(copy.errors.CREDENTIAL_VALUE_TOO_SHORT).toContain(String(HOST_CREDENTIAL_LIMITS.valueChars));
    expect(copy.errors.CREDENTIAL_TARGETS_TOO_MANY).toContain(String(HOST_CREDENTIAL_LIMITS.targets));
    expect(copy.errors.CREDENTIAL_PATH_INVALID).toContain(String(HOST_CREDENTIAL_LIMITS.path));
    expect(copy.hostsFull).toContain(String(HOST_CREDENTIAL_LIMITS.perHost));
  });

  it.each([["en", en], ["ko", ko]] as const)("[TC-PDWEB-586] a code of a host's own answer does not send the reader to a form, or to send again what is to go (%s)", (_, catalogue) => {
    const { row, errors } = catalogue.hostCredentials;
    const say = (code: string, state: string): string => hostWords({ code, state }, catalogue as unknown as Messages);
    expect(say("CREDENTIAL_INVALID", "failed")).toBe(row.refused);
    expect([say("CREDENTIAL_NO_ANSWER", "withdrawing"), say("CREDENTIAL_NO_ANSWER", "failed")]).toEqual([row.notRemoved, errors.CREDENTIAL_NO_ANSWER]);
    // The reason names the button to press.
    expect(say("CREDENTIAL_HELD_UNKNOWN", "failed")).toContain(row.apply);
  });

  it("[TC-PDWEB-590] the answer's hosts, tags and fields are named, never the server's text", () => {
    const refused = (code: string, details: unknown): ApiError => new ApiError(code, "server text", 409, details);
    const t = en as unknown as Messages;
    expect(credentialFailure(refused("TAG_GRANTS_CREDENTIALS", { tags: ["build"] }), t)).toContain("build");
    expect(credentialFailure(refused("CREDENTIAL_LIMIT", { hosts: [{ id: "x", label: "build-01" }] }), t)).toContain("build-01");
    expect(credentialFailure(refused("CREDENTIAL_LIMIT", undefined), t)).toBe(en.hostCredentials.errors.CREDENTIAL_LIMIT);
    expect(credentialFailure(refused("BRAND_NEW", null), t)).toBe(en.hostCredentials.errors.other);
    expect(refusedFields(refused("CREDENTIAL_INVALID", { problems: [{ field: "target", code: "CREDENTIAL_NAME_REFUSED" }] }))).toEqual({ target: "CREDENTIAL_NAME_REFUSED" });
    expect(refusedFields(refused("CREDENTIAL_LIMIT", { problems: "?" }))).toEqual({});
  });
});

describe("the hosts and the address offered", () => {
  it("[TC-PDWEB-587] hosts of another scope and shared desktops are not offered", () => {
    const of = (id: string, over: object): HostView => ({ id, ...over }) as unknown as HostView;
    const hosts = [of("own", {}), of("desktop", { origin: { kind: "desktop" } }), of("team", { sharing: { origin: "team", share: { teamId: "t1", teamName: "Platform", level: "operate" } } }), of("mine", { sharing: { origin: "personal" } }), of("org", { sharing: { origin: "organization" } })];
    const ids = (personal: boolean | null): string[] => hostsOfScope(hosts, personal).map(({ id }) => id);
    expect(ids(false)).toEqual(["own", "org"]);
    expect(ids(true)).toEqual(["own", "mine"]);
    expect(ids(null)).toEqual(["own", "mine", "org"]);
  });

  it("[TC-PDWEB-591] the CLIs offered are those the server can sign in to", () => {
    const programs = /SIGN_IN_PROGRAMS = \[([^\]]*)\]/.exec(read("apps/api/src/host-credentials/cli-commands.ts"))?.[1]?.match(/\w+/g);
    expect([...DEVICE_SIGN_IN_PROGRAMS]).toEqual(programs);
  });

  it("[TC-PDWEB-591] only a plain https address is a link", () => {
    expect(signInLink("https://auth.example.test/device")).toBe("https://auth.example.test/device");
    for (const url of [null, "", "http://auth.example.test", "javascript:alert(1)", "https://user:pw@auth.example.test", "auth.example.test"]) expect(signInLink(url)).toBeNull();
  });
});
