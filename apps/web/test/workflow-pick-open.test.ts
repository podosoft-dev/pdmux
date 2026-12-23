/** `open` of a `session.pick`: its switch in the editor, and what a run's page says of a session the run opened. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { configWith, fieldMessages, nodeFields } from "../src/lib/workflows/node-form";
import { pickFacts, pickHosts } from "../src/lib/workflows/pick-view";
import { formatFlowDateTime } from "../src/lib/workflows/time";
import { workflowError } from "../src/lib/workflows/wording";

const position = { x: 0, y: 0 };
const names = (config: Record<string, unknown>) => nodeFields("session.pick", config).map(({ name }) => name);
const messages = (config: Record<string, unknown>, field: string) => {
  const node = { id: "pick", type: "session.pick", config, position };
  const result = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Pick", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position }, node], edges: [{ id: "e", from: "start", to: "pick", when: "success" }] });
  return fieldMessages(result.ok ? [] : result.issues, node, field, english.workflows);
};

describe("[TC-PDAUTO-764] the switch in the editor", () => {
  it("[TC-PDAUTO-764] is there for an empty shell, right after the number it needs", () => {
    const shell = names({ want: "shell" });
    expect(shell.indexOf("open")).toBe(shell.indexOf("maxPerHost") + 1);
    expect(nodeFields("session.pick", { want: "shell" }).find(({ name }) => name === "open")?.widget).toBe("switch");
    expect(names({ want: "idle" })).not.toContain("open");
  });

  it("[TC-PDAUTO-764] goes with the empty shell, and stays in sight where a definition from elsewhere has it", () => {
    const on = configWith("session.pick", { want: "shell", maxPerHost: 1 }, "open", true);
    expect(on).toEqual({ want: "shell", maxPerHost: 1, open: true });
    expect(configWith("session.pick", on, "want", "idle")).toEqual({ want: "idle", maxPerHost: 1 });
    expect(names({ want: "idle", open: true })).toContain("open");
    expect(messages({ want: "idle", program: "claude", maxPerHost: 1, open: true }, "open")).toEqual([english.workflows.issues.PICK_OPEN_SHELL_ONLY]);
  });

  it("[TC-PDAUTO-764] says what is missing at the field to fill in", () => {
    expect(messages({ want: "shell", open: true }, "maxPerHost")).toEqual([english.workflows.issues.PICK_OPEN_NEEDS_LIMIT]);
    expect(messages({ want: "shell", open: true, maxPerHost: 1 }, "maxPerHost")).toEqual([]);
    expect(messages({ want: "shell", open: true, maxPerHost: 1, offered: "chosen" }, "open")).toEqual([english.workflows.issues.PICK_OPEN_CONTRADICTS]);
  });
});

describe("[TC-PDAUTO-764] the run's page", () => {
  const step = (output: Record<string, unknown>, status = "succeeded") => ({ nodeType: "session.pick", status, code: null, output, createdAt: "2026-12-16T00:01:30.000Z", firstStartedAt: null, startedAt: "2026-12-16T00:01:30.000Z" }) as never;
  const taken = { hostId: "h1", hostLabel: "build-1", sessionName: "flow-1", opened: true };
  it.each([["en", english], ["ko", korean]] as const)("[TC-PDAUTO-764] says that the run opened the session, and what became of it (%s)", (lang, words) => {
    const copy = words.workflows.runView.pick;
    const note = (output: Record<string, unknown>) => pickFacts(step(output), words as never, lang).facts.find(({ key }) => key === "session")?.note;
    expect(note({ ...taken, opened: undefined })).toBeUndefined();
    expect(note(taken)).toBe(copy.opened);
    expect(note({ ...taken, sessionEnd: "ended" })).toBe(copy.sessionEnd.ended);
    expect(note({ ...taken, sessionEnd: "kept: typed" })).toBe(copy.sessionEnd.typed);
    expect(note({ ...taken, sessionEnd: "kept: something new" })).toBe(copy.opened);
    const carried = { ...(step({ ...taken, sessionEnd: "kept: in-use" }) as object), carriedFromRunId: "r0" } as never;
    expect(pickFacts(carried, words as never, lang).facts[0]?.note).toBe(copy.openedEarlier);
    expect([...pickFacts(step({ ...taken, sessionEnd: "ended" }), words as never, lang).said]).toEqual(expect.arrayContaining(["opened", "sessionEnd"]));
  });

  it("[TC-PDAUTO-764] has words for every reason the server keeps a session for", () => {
    const source = readFileSync(fileURLToPath(new URL("../../api/src/workflows/session-close.ts", import.meta.url)), "utf8");
    const why = [...(/type KeptWhy =([^;]+);/u.exec(source)?.[1] ?? "").matchAll(/"([a-z-]+)"/gu)].map((found) => found[1]!);
    expect(why.length).toBeGreaterThan(5);
    for (const words of [english, korean]) for (const one of [...why, "ended", "ended-late", "gone"]) expect(words.workflows.runView.pick.sessionEnd).toHaveProperty(one);
  });

  it("[TC-PDAUTO-764] says where it opens one while it waits, and why a host did not", () => {
    const waits = step({ opening: { hostId: "h1", hostLabel: "build-1", name: "flow-1", at: "" }, openFailed: [{ hostId: "h2", code: "SESSION_LIMIT", at: "" }], openTries: 1, skipped: [{ hostId: "h2", hostLabel: "build-2", reason: "open-failed", sessions: [] }] }, "waiting");
    const { facts, said } = pickFacts(waits, english as never, "en");
    expect(facts).toEqual([{ key: "opening", label: english.workflows.runView.pick.opening, value: "build-1" }]);
    expect([...said]).toEqual(expect.arrayContaining(["opening", "openFailed", "openTries"]));
    expect(pickHosts(waits, english as never)?.hosts[0]?.why).toBe("No session could be opened here a moment ago. The host has as many sessions as it can hold.");
    expect(pickHosts(step({ openFailed: [{ hostId: "h2", code: "SOMETHING_NEW" }], skipped: [{ hostId: "h2", hostLabel: "build-2", reason: "open-failed", sessions: [] }] }, "waiting"), english as never)?.hosts[0]?.why).toBe("No session could be opened here a moment ago (SOMETHING_NEW)");
  });
});

describe("what the server says of sessions that runs left behind", () => {
  it("[TC-PDAUTO-781] has words for every reason a host is not taken, the places that left sessions take among them", () => {
    const source = readFileSync(fileURLToPath(new URL("../../api/src/workflows/pick-look.ts", import.meta.url)), "utf8");
    const why = [...(/type HostSkipReason =([^;]+);/u.exec(source)?.[1] ?? "").matchAll(/"([a-z-]+)"/gu)].map((found) => found[1]!);
    expect(why).toContain("sessions-left");
    const waits = { nodeType: "session.pick", status: "waiting", code: null, createdAt: "2026-12-16T00:01:30.000Z", output: { skipped: [{ hostId: "h1", hostLabel: "build-1", reason: "sessions-left", sessions: [] }] } } as never;
    for (const words of [english, korean]) {
      for (const one of why) expect(words.workflows.runView.pick.hosts).toHaveProperty(one);
      expect(pickHosts(waits, words as never)?.hosts[0]?.why).toBe(words.workflows.runView.pick.hosts["sessions-left"]);
    }
  });

  it("[TC-PDAUTO-785] says why a run whose session was closed is not tried again", () => {
    for (const words of [english, korean]) expect(workflowError(new ApiError("SESSION_CLOSED", "raw", 409), words.workflows as never)).toBe(words.workflows.errors.SESSION_CLOSED);
  });
});

describe("[TC-PDAUTO-790] how long a session that a failed run left is kept", () => {
  const on = { want: "shell", maxPerHost: 1, open: true };
  it("[TC-PDAUTO-790] is asked right under the switch, and only while that is on", () => {
    const shown = names(on);
    expect(shown.indexOf("closeLeftAfterHours")).toBe(shown.indexOf("open") + 1);
    expect(nodeFields("session.pick", on).find(({ name }) => name === "closeLeftAfterHours")?.widget).toBe("number");
    for (const config of [{ want: "shell" }, { want: "shell", open: false }, { want: "idle" }]) expect(names(config)).not.toContain("closeLeftAfterHours");
  });

  it("[TC-PDAUTO-790] is written only when a person sets it, and goes with the switch and with the empty shell", () => {
    expect(configWith("session.pick", { want: "shell", maxPerHost: 1 }, "open", true)).toEqual(on);
    for (const hours of [0, 48]) expect(configWith("session.pick", on, "closeLeftAfterHours", hours)).toEqual({ ...on, closeLeftAfterHours: hours });
    expect(configWith("session.pick", { closeLeftAfterHours: 48, ...on }, "open", undefined)).toEqual({ want: "shell", maxPerHost: 1 });
    expect(configWith("session.pick", { closeLeftAfterHours: 48, ...on }, "want", "idle")).toEqual({ want: "idle", maxPerHost: 1 });
  });

  it("[TC-PDAUTO-790] stays in sight where a definition from elsewhere has it without the switch, with what to do", () => {
    const config = { want: "shell", closeLeftAfterHours: 24 };
    expect(names(config)).toContain("closeLeftAfterHours");
    expect(messages(config, "closeLeftAfterHours")).toEqual([english.workflows.issues.PICK_CLOSE_LEFT_NEEDS_OPEN]);
  });

  it.each([["en", english], ["ko", korean]] as const)("[TC-PDAUTO-788] the run's page says from when on it is ended (%s)", (lang, words) => {
    const copy = words.workflows.runView.pick;
    const step = { nodeType: "session.pick", status: "succeeded", code: null, createdAt: "2026-12-16T00:01:30.000Z", output: { sessionName: "flow-1", opened: true, sessionEnd: "kept: in-use", sessionEndsAt: "2026-12-17T00:01:30.000Z" } } as never;
    const { facts, said } = pickFacts(step, words as never, lang);
    expect(facts[0]?.note).toBe(copy.sessionEndsAt.replace("{end}", copy.sessionEnd["in-use"]).replace("{time}", formatFlowDateTime("2026-12-17T00:01:30.000Z", lang)));
    expect(said.has("sessionEndsAt")).toBe(true);
  });
});
