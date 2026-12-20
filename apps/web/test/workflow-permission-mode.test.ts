import { describe, expect, it } from "vitest";
import { AI_PROFILES } from "@pdmux/protocol";
import { BUILTIN_PROGRAM_HINTS, agentStartIssues, programCapsOf } from "@pdmux/core";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { permissionChoices, permissionHint } from "../src/lib/workflows/node-form";

/** The permission modes an agent.start offers, as the editor and the run page name them. */

const catalogs = [["en", en, "Ask first"], ["ko", ko, "묻고 나서 하기"]] as const;
const builtin = AI_PROFILES.map((profile) => programCapsOf(profile, { source: "builtin", ...BUILTIN_PROGRAM_HINTS[profile.id] }));

/** Every text of the catalog under `workflows`, by its path. */
function texts(value: unknown, path = ""): Array<[string, string]> {
  if (typeof value === "string") return [[path, value]];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => texts(item, path ? `${path}.${key}` : key));
}

describe("[TC-PDAUTO-290] the default mode is Ask first", () => {
  it.each(catalogs)("[TC-PDAUTO-290] %s names it one way in the picker and on the run page, and says what still runs without a question", (_locale, catalog, word) => {
    const copy = catalog.workflows;
    expect(copy.sheet.permissionDefault).toBe(word);
    expect(copy.values.permissionMode.default).toBe(word);
    const claude = builtin.find((program) => program.id === "claude");
    // What the mode is may stand behind a hint; what it does not ask about stays on the page.
    const about = copy.typeFieldHints["agent.start"].permissionMode;
    const limits = permissionHint("", claude, copy as never);
    expect(limits).toBe(copy.sheet.permissionLimits);
    expect(about.startsWith(word)).toBe(true);
    expect(limits.startsWith(word)).toBe(true);
    // It asks before edits and commands, and what the account already allows runs without a question: never "whatever the settings say".
    expect(about).toMatch(_locale === "en" ? /asks before it edits a file or runs a command\.$/ : /묻는 모드로 프로그램을 시작합니다\.$/);
    expect(limits).toMatch(_locale === "en" ? /does not ask about what the account's settings already allow/ : /계정 설정에서 이미 허용한 것은 묻지 않고 실행합니다/);
    for (const text of [limits, copy.templates.issueEndToEnd.about]) {
      expect(text).toMatch(_locale === "en" ? /Claude Code's allow list.*only read files in Codex/ : /Claude Code의 허용 목록.*Codex에서 파일을 읽기만 하는 명령/);
      expect(text).not.toMatch(/whatever the|설정이 무엇이든/);
    }
    // The templates that start in it say so, and no text still speaks of the program's or the account's own default mode.
    const stale = texts(copy).filter(([, text]) => /own default mode\b|host account[’']s own mode|Program default starts|기본 모드/.test(text));
    expect(stale).toEqual([]);
    for (const template of ["issueEndToEnd", "githubIssues", "jiraIssues"] as const) expect(copy.gallery.how[template].asks.what).toContain(word);
  });
});

describe("[TC-PDAUTO-291] every built-in CLI offers a mode that never asks", () => {
  it("[TC-PDAUTO-291] the picker offers bypass for each, with the flags its own help lists", () => {
    const flags = Object.fromEntries(AI_PROFILES.map((profile) => [profile.id, profile.launch?.permission?.find((entry) => entry.mode === "bypass")?.args]));
    // claude 2.1.351, codex 0.178.0 and opencode 1.19.6 `--help` (2026-12-18); Gemini CLI 0.74.0 screens (2026-12-16).
    expect(flags).toEqual({
      claude: ["--dangerously-skip-permissions"],
      codex: ["--dangerously-bypass-approvals-and-sandbox"],
      opencode: ["--auto"],
      gemini: ["--approval-mode", "yolo"],
    });
    for (const program of builtin) expect(program.permissions).toContain("bypass");
  });

  it.each(catalogs)("[TC-PDAUTO-291] %s labels it and says under the picker that it never asks", (locale, catalog) => {
    const copy = catalog.workflows;
    expect(copy.values.permissionMode.bypass).toBeTruthy();
    for (const program of builtin) {
      const hint = permissionHint("bypass", program, copy as never);
      expect(hint).toBe(copy.sheet.permissionBypass);
      expect(hint).toMatch(locale === "en" ? /^Never asks/ : /^아무것도 묻지 않습니다/);
    }
  });
});

describe("[TC-PDAUTO-292] Follow CLI settings starts the program with no flag", () => {
  const named = [["en", en, "Follow CLI settings"], ["ko", ko, "CLI 설정 따르기"]] as const;

  it.each(named)("[TC-PDAUTO-292] %s offers it for every program, right after Ask first, and says no flag goes with it", (locale, catalog, word) => {
    const copy = catalog.workflows;
    expect(copy.values.permissionMode.cli).toBe(word);
    for (const program of [...builtin, undefined]) {
      expect(permissionChoices(program)[0]).toBe("cli");
      expect(permissionHint("cli", program, copy as never)).toBe(copy.sheet.permissionCli);
    }
    // A program with no mode of its own still offers it.
    expect(permissionChoices({ permissions: [] })).toEqual(["cli"]);
    expect(copy.sheet.permissionCli).toMatch(locale === "en" ? /no permission flag/ : /권한 플래그 없이/);
  });

  it("[TC-PDAUTO-292] a step saved in it is a valid start for every program", () => {
    for (const program of [...builtin, { ...builtin[0]!, id: "custom", permissions: [] }]) {
      const issues = agentStartIssues({ nodes: [{ id: "run", type: "agent.start", config: { program: program.id, permissionMode: "cli" }, position: { x: 0, y: 0 } }] }, [program]);
      expect(issues.filter((issue) => issue.path.endsWith("permissionMode"))).toEqual([]);
    }
  });
});
