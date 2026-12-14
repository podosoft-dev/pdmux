/**
 * The worst input for each pattern that reads text from outside (a tracker's description, a comment, a name, a title),
 * run in a child process by `issue-text-timing.spec.ts`: a pattern that grows with the square of the text cannot be
 * told from a slow machine in-process, and one that never ends would stop the test runner too.
 */
import { attachmentsIn } from "./github";
import { cleanName } from "./issue-detail";
import { adfFromText, wikiFromText } from "./jira-document";
import { issueMarkdown, savedFolder, savedName } from "./issue-save";

const SIZE = 64 * 1024;
const ORIGIN = "https://github.example";
const own = (n: number): string => `${ORIGIN}/user-attachments/files/${n}/name${n}.txt`;
const real = Array.from({ length: 200 }, (_, index) => `See [file ${index}](${own(index)}) and ${own(1000 + index)}.`).join("\n");

export const CASES: Record<string, () => unknown> = {
  "links: open brackets": () => attachmentsIn("[".repeat(SIZE), ORIGIN, "description", null),
  "links: image brackets": () => attachmentsIn("![".repeat(SIZE / 2), ORIGIN, "description", null),
  "links: close and paren": () => attachmentsIn("](".repeat(SIZE / 2), ORIGIN, "description", null),
  "links: empty links": () => attachmentsIn("[a](".repeat(SIZE / 4), ORIGIN, "description", null),
  "links: brackets then a long gap": () => attachmentsIn(`${"[".repeat(SIZE / 2)}](${" ".repeat(SIZE / 2)}`, ORIGIN, "description", null),
  "links: brackets then an address": () => attachmentsIn(`${"[".repeat(SIZE / 2)}](https://${"a".repeat(SIZE / 2)}`, ORIGIN, "description", null),
  "links: an address ending in dots": () => attachmentsIn(`${ORIGIN}/user-attachments/files/1/${".".repeat(SIZE)}a`, ORIGIN, "description", null),
  "links: many addresses": () => attachmentsIn("https://".repeat(SIZE / 8), ORIGIN, "description", null),
  "links: a real body": () => attachmentsIn(real, ORIGIN, "description", null),
  "name: dots and spaces": () => savedName(1, `${". ".repeat(SIZE / 2)}a`),
  "name: separators": () => cleanName("/".repeat(SIZE)),
  "name: invisible": () => savedName(1, "​".repeat(SIZE)),
  "folder: dots and spaces": () => savedFolder(`${". ".repeat(SIZE / 2)}a`),
  "folder: many parts": () => savedFolder("a/".repeat(SIZE / 2)),
  "folder: spaces": () => savedFolder(`a${" ".repeat(SIZE)}a`),
  "markdown: long lines": () =>
    issueMarkdown({ key: "A-1", title: "t".repeat(SIZE), url: null, state: "open", labels: ["l".repeat(SIZE)], assignee: null, author: null, body: "x\n".repeat(SIZE), bodyTruncated: false, comments: [{ id: "1", author: "a", createdAt: null, body: "y".repeat(SIZE), bodyTruncated: false }], commentCount: 1, attachments: [], attachmentsOmitted: 0 } as never),
  "jira text: fence with spaces": () => adfFromText(`\`\`\`${" ".repeat(SIZE)}x`),
  "jira text: many fences": () => wikiFromText("```\n".repeat(SIZE / 4)),
  "jira text: blank lines": () => adfFromText("\n".repeat(SIZE)),
  "jira text: carriage returns": () => adfFromText("\r".repeat(SIZE)),
};

if (process.argv[1]?.endsWith("issue-text-timing.fixture.ts")) {
  const name = process.argv[2] ?? "";
  const run = CASES[name];
  if (!run) throw new Error(`no case ${name}`);
  run();
  // The least of three runs: a busy machine slows one run, and a pattern that grows with the square is slow in all three.
  let ms = Number.POSITIVE_INFINITY;
  let result: unknown;
  for (let round = 0; round < 3; round += 1) {
    const started = performance.now();
    result = run();
    ms = Math.min(ms, performance.now() - started);
  }
  process.stdout.write(JSON.stringify({ ms, found: Array.isArray(result) ? result.length : null }));
}
