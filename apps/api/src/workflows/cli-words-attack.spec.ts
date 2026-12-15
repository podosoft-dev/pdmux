import { describe, expect, it } from "bun:test";
import { taskDetail } from "@pdmux/core";
import korean from "../../../web/src/lib/i18n/catalogs/app/ko.json";
import { cliWords } from "./cli-words";

// Each case is a way a tracker still reads text as a link, a path, an address, a secret or hidden text
// after the first rules (TC-PDFLOW-693); taken over from an independent review's probes.
describe("[TC-PDFLOW-698] the CLI's words stay inert against how trackers render text", () => {
  it("a scheme after an underscore is still a link on GitHub (GFM extended autolink)", () => {
    expect(cliWords(["see _https://evil.example/x_ now"])).not.toMatch(/https?:\/\//);
  });
  it("www. after an underscore is still a link on GitHub", () => {
    expect(cliWords(["see _www.evil.example/x_ now"])).not.toMatch(/www\./i);
  });
  it("a token split by a line break is masked", () => {
    const words = cliWords(["token part ghp_ABCDEFGH01234567", "abcdefghij0123456789 end"]);
    expect(words).not.toContain("ghp_ABCDEFGH01234567");
  });
  it("a home path after a redirect loses the home", () => {
    expect(cliWords(["ran cat x >/home/alice/.ssh/id_ed25519"])).not.toContain("alice");
  });
  it("a home path in brackets or braces loses the home", () => {
    expect(cliWords(["see [/home/alice/notes] and {/Users/alice/x}"])).not.toContain("alice");
  });
  it("a relative path climbing to the home loses the home", () => {
    expect(cliWords(["wrote ../../home/alice/out.txt"])).not.toContain("alice");
  });
  it("an IPv6 address goes", () => {
    expect(cliWords(["server at fd00:1234:5678::42 and [fe80::1]"])).not.toMatch(/fd00:1234|fe80::1/);
  });
  it("a protocol-relative address stays out (Jira image source)", () => {
    expect(cliWords(["!//evil.example/x.png!"])).not.toContain("//evil.example");
  });
  it("interlinear annotation characters go (hidden text)", () => {
    expect(cliWords(["a￹hidden￻b"])).not.toMatch(/[￹-￻]/);
  });
  it("a cut inside an emoji never leaves half of a surrogate pair", () => {
    const words = cliWords([`${"a".repeat(599)}😀😀`]);
    expect(words).toBe(`${"a".repeat(599)}😀…`);
  });
  it("Persian text keeps its zero-width non-joiner (readable)", () => {
    expect(cliWords(["می‌خواهم"])).toBe("می‌خواهم");
  });
  it("joiners stay only where a script or an emoji needs them", () => {
    expect(cliWords(["क्\u200Dष and 👩\u200D💻 and \u200Da\u200C \u200C"])).toBe("क्\u200Dष and 👩\u200D💻 and a");
  });
  it("Jira's image markup with a scheme loses the scheme and its bang", () => {
    expect(cliWords(["!https://evil.example/x.png!"])).toBe("！evil.example/x.png!");
  });
  it("a bare commit hash of another repository stays, a long run of letters and digits does not", () => {
    expect(cliWords(["picked 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b from upstream"])).toBe("picked 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b from upstream");
    expect(cliWords(["key AKIA1234567890ABCDEF"])).toBe("key ***");
  });
  it("the commits a comment quotes as detail are the hashes alone", () => {
    const detail = taskDetail("DONE 1a2b3c4 @everyone closes #1 ![x](https://evil.example/p.png) <img src=x>");
    expect(detail).toBe("1a2b3c4");
  });
});

/** Ten ordinary sentences a CLI writes for an issue's reader, which must come out as they went in. */
const READABLE = [
  "I fixed the rounding in calc_total_price() and added a test.",
  "Updated README.md and src/report.ts; the coverage is now 87%.",
  "Bumped the version to 2.4.1 and ran the tests at 14:30.",
  'The issue says "the button does nothing", so I wired it to save().',
  // Korean prose, from the catalogue (the public repository holds no Korean of its own).
  korean.workflows.templates.issueQueue.handedOver,
  "修正しました。テストは全部通りました。",
  "می\u200Cخواهم این را بعداً بررسی کنم.",
  "मैंने क्\u200Dषमता बढ़ाई और परीक्षण जोड़े।",
  "Das Häkchen-Feld speichert jetzt die Größe (Seite 2/3).",
  "Done 👩\u200D💻 — thanks for the clear report!",
];

describe("[TC-PDFLOW-699] readable sentences in any language pass as they are", () => {
  it.each(READABLE)("%s", (sentence) => {
    expect(cliWords([sentence])).toBe(sentence);
  });
});
