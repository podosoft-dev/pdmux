import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * pdmux's own Korean copy follows the plain-Korean glossary — the rule PodoKit's
 * `scripts/korean-copy.test.mjs` enforces for its templates, applied to what this repository owns.
 *
 * ⚠ WORDS ARE NOT JOINED WITH A MIDDLE DOT. A pair takes the Korean "and" particle, three or more
 * take commas, and "A or B" spells out "or" — three nouns glued with dots read as one coined word to
 * somebody who has not met it. A spaced " · " between values (`vCPU {cores} · …`) is a field
 * separator and stays. A bare "·" is flagged too: as a list joiner it glues weekdays the same way
 * at runtime (`workflows.schedule.listSeparator`).
 *
 * The Korean in this file is data — the glossary's word list and the fixtures that prove the check
 * can fail — which is why the generalization audit exempts it.
 *
 * ⚠ OWNERSHIP DECIDES WHAT IS CHECKED, NOT A LIST HERE. A file PodoKit manages (`.podokit/files.lock`)
 * is fixed upstream and arrives with its next release; failing on it here would ask for an edit the
 * next `podo update` throws away. A catalogue this repository owns is checked the day it is added.
 */
const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = join(WEB, "..", "..");
const CATALOGS = join(WEB, "src/lib/i18n/catalogs");

const JOINED_WITH_DOT = /\S·\S/;
const HARD_WORDS = ["증적", "반영", "대조", "롤백", "폴백", "프로바이더"];
/**
 * Developer words as Korean developers say them (the glossary's developer terms, 2026-12-12): a
 * pull request is "PR", not GitHub's official translation; a merge is the Korean word, not the
 * loanword; a workflow drops the final "u", as GitHub's Korean pages write it; an answer is never
 * the English loanword for skip or hold.
 */
const DEVELOPER_WORDS: Array<[string, RegExp]> = [
  ["끌어오기 요청", /끌어오기 요청/],
  // Not inside "나머지" (the rest), which merely contains the same two syllables.
  ["머지", /(?<!나)머지/],
  ["워크플로우", /워크플로우/],
  ["스킵", /스킵/],
  ["홀드", /홀드/],
  // One word for one state: a session a run is on is "held" (잡고 있다), never the Sino-Korean noun for occupying.
  ["점유", /점유/],
  // Text left for a session is a 쪽지 on every screen. 메모리 (memory) is another word.
  ["메모", /메모(?!리)/],
];

/**
 * Counters: a host is counted with 대, as the home summary and the hosts count do; 개 on the same
 * noun beside them read as two ways of counting one thing (2026-12 review).
 */
const COUNTER_WORDS: Array<[string, RegExp]> = [["호스트 N개", /호스트 ?(\{\w+\}|\d+) ?개/]];

const managed = new Set(
  Object.entries((JSON.parse(readFileSync(join(ROOT, ".podokit/files.lock"), "utf8")) as { files: Record<string, { tier: string }> }).files)
    .filter(([, entry]) => entry.tier === "managed")
    .map(([path]) => path),
);

/** pdmux's own Korean: every owned `ko.json` catalogue, the API's notice copy, the desktop menu, the iOS app. */
function sources(): string[] {
  const catalogues = readdirSync(CATALOGS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(CATALOGS, entry.name, "ko.json"))
    .filter((path) => existsSync(path));
  const ios = join(ROOT, "apps/ios/PDMux/ko.lproj");
  return [
    ...catalogues,
    join(WEB, "src/lib/i18n/locales/ko.json"),
    join(ROOT, "apps/api/src/notifications/notice-copy.ts"),
    join(ROOT, "apps/desktop/src/i18n.ts"),
    ...readdirSync(ios).filter((name) => name.endsWith(".strings")).map((name) => join(ios, name)),
  ].filter((path) => !managed.has(relative(ROOT, path)));
}

function strings(node: unknown, key = "", out: [string, string][] = []): [string, string][] {
  if (typeof node === "string") out.push([key, node]);
  else if (Array.isArray(node)) node.forEach((value, index) => strings(value, `${key}[${index}]`, out));
  else if (node && typeof node === "object") {
    for (const [name, value] of Object.entries(node)) strings(value, key ? `${key}.${name}` : name, out);
  }
  return out;
}

/** Korean string literals in a source file, by line. */
function literals(source: string): [string, string][] {
  return source.split("\n").flatMap((line, index) =>
    [...line.matchAll(/(["`])((?:\\.|(?!\1).)*)\1/g)]
      .map((match): [string, string] => [`line ${index + 1}`, match[2] ?? ""])
      .filter(([, text]) => /[\uAC00-\uD7A3]/.test(text)),
  );
}

function entriesOf(path: string): [string, string][] {
  const source = readFileSync(path, "utf8");
  if (path.endsWith(".json")) return strings(JSON.parse(source));
  if (path.endsWith(".strings")) {
    return [...source.matchAll(/^"([^"]+)"\s*=\s*"((?:\\.|[^"\\])*)";/gm)].map((match): [string, string] => [match[1] ?? "", match[2] ?? ""]);
  }
  return literals(source);
}

function glossaryProblems(entries: [string, string][]): string[] {
  return entries.flatMap(([key, text]) => {
    const words = [...HARD_WORDS.filter((word) => text.includes(word)), ...[...DEVELOPER_WORDS, ...COUNTER_WORDS].filter(([, pattern]) => pattern.test(text)).map(([word]) => word)];
    if (JOINED_WITH_DOT.test(text) || text === "·") words.unshift("·");
    return words.length > 0 ? [`${key}: ${words.join(", ")} in "${text}"`] : [];
  });
}

describe("[TC-PDWEB-071] pdmux's Korean copy follows the plain-Korean glossary", () => {
  it("finds the copy it checks, and leaves out what PodoKit manages", () => {
    const found = sources().map((path) => relative(ROOT, path));
    expect(found).toEqual(
      expect.arrayContaining([
        "apps/web/src/lib/i18n/catalogs/app/ko.json",
        "apps/api/src/notifications/notice-copy.ts",
        "apps/desktop/src/i18n.ts",
        "apps/ios/PDMux/ko.lproj/Localizable.strings",
      ]),
    );
    expect(found).not.toContain("apps/web/src/lib/i18n/catalogs/admin-dashboard/ko.json");
    for (const path of sources()) expect(entriesOf(path).length, relative(ROOT, path)).toBeGreaterThan(0);
  });

  it("flags a dot-joined word and a hard word, and lets a spaced separator through", () => {
    expect(glossaryProblems([["a", "서비스·토큰"], ["b", "바로 반영됩니다"], ["c", "·"], ["d", "vCPU {cores} · 메모리 {memory} GB"], ["e", "끌어오기 요청 만들기"], ["f", "나머지 파일"], ["g", "머지할까요?"], ["h", "연결된 적 없는 호스트 {count}개"], ["i", "호스트당 {max}개까지"]])).toEqual([
      'a: · in "서비스·토큰"',
      'b: 반영 in "바로 반영됩니다"',
      'c: · in "·"',
      'e: 끌어오기 요청 in "끌어오기 요청 만들기"',
      'g: 머지 in "머지할까요?"',
      'h: 호스트 N개 in "연결된 적 없는 호스트 {count}개"',
    ]);
  });

  it("has no dot-joined words and none of the glossary's hard words", () => {
    const problems = sources().flatMap((path) => glossaryProblems(entriesOf(path)).map((problem) => `${relative(ROOT, path)} ${problem}`));
    expect(problems).toEqual([]);
  });
});

describe("[TC-PDCOORD-140] a note left for a session has one Korean name", () => {
  /** The public Korean page is not a catalogue, so its lines are read as they are. */
  const readme = (): string[] => readFileSync(join(ROOT, "README-ko.md"), "utf8").split("\n");

  it("calls it 쪽지 wherever the notes' own copy names it, and nothing on screen 메모", () => {
    const entries = sources().flatMap((path) => entriesOf(path));
    expect(entries.filter(([, text]) => /메모(?!리)/.test(text))).toEqual([]);
    expect(readme().filter((line) => /메모(?!리)/.test(line))).toEqual([]);
    const notes = entries.filter(([key]) => key.startsWith("notes."));
    expect(notes.length).toBeGreaterThan(60);
    for (const key of ["notes.send", "notes.accepting", "notes.find"]) expect(new Map(notes).get(key), key).toContain("쪽지");
  });

  it("flags the old word and lets memory through", () => {
    expect(glossaryProblems([["a", "메모 남기기"], ["b", "CPU와 메모리"], ["c", "새 메모"]])).toEqual(['a: 메모 in "메모 남기기"', 'c: 메모 in "새 메모"']);
  });
});

describe("[TC-PDCOORD-234] the page of chats and notes has no string left with its old name", () => {
  it.each([
    ["en", "Exchanged notes"],
    ["ko", "주고받은 쪽지"],
  ])("no %s catalogue has a string that is only that name", (lang, old) => {
    const entries = readdirSync(CATALOGS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(CATALOGS, entry.name, `${lang}.json`))
      .filter((path) => existsSync(path))
      .flatMap((path) => entriesOf(path));
    expect(entries.length).toBeGreaterThan(1000);
    expect(entries.filter(([, text]) => text === old)).toEqual([]);
  });
});

/**
 * A run's AI cost is read as a bill if its words let it. These are the approved ones: an estimate at API prices with how
 * the CLI was signed in, and a figure a command reported. No word on billing: a login may stand for a subscription, a
 * token or a cloud provider, and only the account that pays knows.
 */
describe("the Korean words on what a run's AI cost", () => {
  const copy = new Map(entriesOf(join(CATALOGS, "app/ko.json")));

  it("[TC-PDAUTO-359] say an estimate and who reported it, and nothing of a bill", () => {
    expect(copy.get("workflows.runView.judgeCost")).toBe("AI 사용량 추정 {cost} (API 단가 환산)");
    expect(copy.get("workflows.runView.cost.noKey")).toBe("API 키 없이 실행, 구독 로그인이면 구독 사용량");
    expect(copy.get("workflows.runView.cost.command")).toBe("명령이 알린 AI 비용 {cost}");
    const said = [...copy].filter(([key]) => key.startsWith("workflows.")).filter(([, text]) => /AI 판단 비용|청구/.test(text));
    expect(said).toEqual([]);
  });

  it("[TC-PDAUTO-370] say that the command's output is trusted where the report is turned on", () => {
    expect(copy.get("workflows.fieldRules.report")).toContain("명령의 출력 그대로 믿습니다");
  });
});
