/** The AIs a scope names: what a row says, what a refusal shows, and what a step may choose. */
import { ApiError } from "@podosoft/podokit-api-client";
import { AI_KEY_PATTERN, type ProgramCaps } from "@pdmux/core";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import type { Messages } from "../src/lib/i18n/messages";
import { canChoose, keyFrom, loadAis, membersOf, programsOf, refusedFields, restLine, specLine, useLine, useLines, usesOfRefusal, type AiListRow, type AiOneRow, type AiRow } from "../src/lib/ais/ais";

const en = english as unknown as Messages;
const ko = korean as unknown as Messages;
const now = Date.parse("2026-12-18T03:00:00Z");
const caps = (id: string, permissions: string[] = []): ProgramCaps => ({ id, label: id.toUpperCase(), source: "builtin", startable: true, detects: true, model: true, effort: true, efforts: ["high"], permissions, models: [] }) as unknown as ProgramCaps;
const base = { revision: 1, programMissing: false, workflowCount: 0, inUse: 0, resting: null, createdAt: "", updatedAt: "" };
const one = (key: string, program = "claude", more: Partial<AiOneRow> = {}): AiOneRow => ({ ...base, id: key, key, kind: "ai", label: key.toUpperCase(), enabled: true, spec: { program }, ...more }) as AiOneRow;
const list = (key: string, members: string[], more: Partial<AiListRow> = {}): AiListRow => ({ ...base, id: key, key, kind: "list", label: key, enabled: true, spec: { members, minLeftPct: 5, whenBusy: "wait", whenNone: "stop" }, ...more }) as AiListRow;
const failure = (code: string, details?: unknown): ApiError => new ApiError(code, code, 409, details);

describe("[TC-PDAUTO-816] what a row of the AIs says", () => {
  it("[TC-PDAUTO-816] says the program, the model and the effort, and the program's id where nobody defines it", () => {
    expect(specLine({ program: "claude", model: "opus", effort: "high" }, [caps("claude")], en)).toBe("CLAUDE, opus, effort high");
    expect(specLine({ program: "claude", effort: "high" }, [caps("claude")], ko)).toBe(`CLAUDE, ${korean.ais.effort.replace("{effort}", korean.workflows.values.effort.high)}`);
    expect(specLine({ program: "gone" }, [caps("claude")], en)).toBe("gone");
  });

  it("[TC-PDAUTO-816] says how many use it of how many may, and nothing of an AI nobody uses that has no limit", () => {
    expect(useLine(one("a", "claude", { inUse: 2, spec: { program: "claude", maxConcurrent: 3 } }), en)).toBe("2/3 in use");
    expect(useLine(one("a", "claude", { inUse: 0, spec: { program: "claude", maxConcurrent: 3 } }), en)).toBe("0/3 in use");
    expect(useLine(one("a", "claude", { inUse: 4 }), en)).toBe("4 in use");
    expect(useLine(one("a"), en)).toBeNull();
  });

  it("[TC-PDAUTO-816] rests until the last host is over, rounded up, and not after that", () => {
    const host = (until: string) => ({ hostId: until, why: "turn-failed", until, runId: null });
    const resting = (everywhere: boolean, ...untils: string[]) => one("a", "claude", { resting: { everywhere, hosts: untils.map(host) } });
    expect(restLine(resting(true, "2026-12-18T03:06:10Z"), now, en)).toBe("Resting, 7 min left");
    expect(restLine(resting(false, "2026-12-18T03:01:00Z", "2026-12-18T03:04:00Z"), now, en)).toBe("Resting on 2 host(s), 4 min left");
    // The page's last answer may be older than the rest: one that is over is not said.
    expect(restLine(resting(true, "2026-12-18T02:59:00Z"), now, en)).toBeNull();
    expect(restLine(one("a"), now, en)).toBeNull();
  });

  it("[TC-PDAUTO-829] one that failed a judge alone is said to be left alone by judges, and a host with both counts once", () => {
    const host = (hostId: string, why: string, minutes: number) => ({ hostId, why, until: new Date(now + minutes * 60_000).toISOString(), runId: null });
    const resting = (...hosts: ReturnType<typeof host>[]) => one("a", "claude", { resting: { everywhere: false, hosts } });
    expect(restLine(resting(host("h1", "judge-failed", 5), host("h2", "judge-failed", 7)), now, en)).toBe("Judges leave it alone, 7 min left");
    expect(restLine(resting(host("h1", "start-failed", 4), host("h1", "judge-failed", 9)), now, en)).toBe("Resting on 1 host(s), 4 min left");
  });
});

describe("[TC-PDAUTO-816] what a step may choose", () => {
  const rows: AiRow[] = [one("on"), one("off", "codex", { enabled: false }), one("missing", "gone", { programMissing: true }), list("good", ["off", "on"]), list("dead", ["off", "missing", "deleted"]), list("closed", ["on"], { enabled: false })];

  it("[TC-PDAUTO-816] is on, with a program, and a list has one member like that", () => {
    expect(rows.filter((row) => canChoose(row, rows)).map(({ key }) => key)).toEqual(["on", "good"]);
  });

  it("[TC-PDAUTO-816] tells a member that is off from one whose program is missing", () => {
    expect(membersOf(rows[4] as AiListRow, rows)).toEqual([
      { key: "off", label: "OFF", off: true, missing: false },
      { key: "missing", label: "MISSING", off: false, missing: true },
      { key: "deleted", label: "deleted", off: true, missing: false },
    ]);
  });

  it("[TC-PDAUTO-816] stands for the programs of its AIs that are on", () => {
    const programs = [caps("claude"), caps("codex")];
    expect(programsOf("good", rows, programs).map(({ id }) => id)).toEqual(["claude"]);
    expect(programsOf("on", rows, programs).map(({ id }) => id)).toEqual(["claude"]);
    expect(programsOf("nobody", rows, programs)).toEqual([]);
  });
});

describe("[TC-PDAUTO-816] adding and refusing", () => {
  it("[TC-PDAUTO-816] makes a name for steps the server takes, or none", () => {
    expect(keyFrom("Codex Night (2)")).toBe("codex-night-2");
    for (const label of ["Codex Night", "  9 lives", "x".repeat(200), "Émile — Opus"]) {
      const key = keyFrom(label);
      if (key !== "") expect(key, label).toMatch(AI_KEY_PATTERN);
    }
    expect(keyFrom("\uD074\uB85C\uB4DC")).toBe("");
  });

  it("[TC-PDAUTO-816] reads the uses from the refusal that asks for a confirmation, and from no other", () => {
    const uses = { lists: ["hard"], workflows: [] };
    expect(usesOfRefusal(failure("AI_IN_USE", { uses }))).toEqual(uses);
    expect(usesOfRefusal(failure("AI_CHANGED", { uses }))).toBeNull();
    expect(usesOfRefusal(new Error("offline"))).toBeNull();
  });

  it("[TC-PDAUTO-816] puts what the server refused at its field", () => {
    expect(refusedFields(failure("AI_INVALID", { problems: [{ field: "model", code: "AI_VALUE_INVALID" }] }))).toEqual({ model: "AI_VALUE_INVALID" });
    expect(refusedFields(failure("AI_LIMIT"))).toEqual({});
  });

  it("[TC-PDAUTO-816] a page load tells no AIs from AIs that could not be read", async () => {
    const answer = (response: Response | Error) => loadAis((() => (response instanceof Error ? Promise.reject(response) : Promise.resolve(response))) as never);
    expect(await answer(Response.json({ ais: [] }))).toEqual([]);
    // Refused with a JSON body, as the server does: only the status says that it is not a list.
    expect(await answer(Response.json({ error: { code: "FORBIDDEN", message: "" } }, { status: 403 }))).toBeNull();
    expect(await answer(new Error("offline"))).toBeNull();
  });

  it("[TC-PDAUTO-729] says a step once, and each name of it that has no AI left", () => {
    const steps = [{ nodeId: "a", name: "top", othersLeft: false }, { nodeId: "b", name: "top", othersLeft: false }, { nodeId: "b", name: "hard", othersLeft: true }, { nodeId: "b", name: "low", othersLeft: false }, { nodeId: "c", name: "top", othersLeft: true }, { nodeId: "c", name: "hard", othersLeft: true }];
    const lines = useLines(steps, en);
    expect(new Set(lines.map(({ key }) => key)).size).toBe(lines.length);
    expect(lines.map(({ words, left }) => [words, left])).toEqual([
      ["Step a: no AI is left, so it cannot go on", false],
      ["Step b, when it comes to top: no AI is left, so it cannot go on", false],
      ["Step b, when it comes to low: no AI is left, so it cannot go on", false],
      [useLines([steps[4]!], en)[0]!.words, true],
    ]);
  });
});

describe("the words for what is wrong with an AI", () => {
  const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const quoted = (text: string): string[] => [...text.matchAll(/["'`]((?:PICK_|START_|LOOK_)?AI_[A-Z_]+)["'`]/g)].map(([, code]) => code!);
  const missing = (codes: Iterable<string>, words: object): string[] => [...new Set(codes)].filter((code) => !(code in words));
  /** Refused by the server, and never said by this page. */
  const NOT_SHOWN: Record<string, string> = {
    AI_INVALID: "each field says its own", AI_IN_USE: "the page asks for a confirmation", AI_KEY_IMMUTABLE: "the page sends no other name",
    AI_KIND_INVALID: "the page sends one of the two", AI_FIELD_UNKNOWN: "the page sends the fields there are", AI_NOT_ALLOWED: "a step's", AI_STEP_UNSUPPORTED: "a workflow's warning",
  };

  it.each([["en", english], ["ko", korean]] as const)("[TC-PDAUTO-816] every code the server refuses an AI with has its sentence (%s)", (_, catalogue) => {
    const folder = "apps/api/src/ais";
    const sources = readdirSync(new URL(`../../../${folder}`, import.meta.url)).filter((name) => name.endsWith(".ts") && !name.includes(".spec.")).map((name) => `${folder}/${name}`);
    const codes = new Set([...sources, "packages/core/src/workflow-ais.ts"].flatMap((path) => quoted(read(path))));
    for (const code of quoted(/^## C9[\s\S]*?(?=^## |(?![\s\S]))/m.exec(read("docs/CONTRACTS.md"))![0])) codes.add(code);
    expect(codes.size).toBeGreaterThan(18);
    expect(Object.keys(NOT_SHOWN).filter((code) => !codes.has(code) || code in catalogue.ais.errors)).toEqual([]);
    expect(missing([...codes].filter((code) => !(code in NOT_SHOWN)), catalogue.ais.errors)).toEqual([]);
  });

  it.each([["en", english], ["ko", korean]] as const)("[TC-PDAUTO-816] so has every problem of a saved step, every warning and every reason to pass an AI (%s)", (_, { workflows }) => {
    const core = read("packages/core/src/workflow-ais.ts");
    const issues = quoted(read("packages/core/src/workflow-definition.ts").replaceAll("`", ""));
    expect(issues.length).toBeGreaterThan(12);
    expect(missing(issues, workflows.issues)).toEqual([]);
    const warnings = /interface AiWarning[^}]*code: ([^;]+);/.exec(core)![1]!;
    expect(quoted(warnings)).toHaveLength(2);
    expect(missing(quoted(warnings), workflows.editor.warningText)).toEqual([]);
    const reasons = [.../type AiPassReason = ([^;]+);/.exec(core)![1]!.matchAll(/'([a-z-]+)'/g)].map(([, why]) => why!);
    expect(reasons.length).toBeGreaterThan(8);
    expect(missing(reasons, workflows.runView.pick.aiWhy)).toEqual([]);
  });
});
