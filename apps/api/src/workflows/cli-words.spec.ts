import { describe, expect, it } from "bun:test";
import { textLength } from "@pdmux/core";
import { CLI_WORDS_MAX, cliWords } from "./cli-words";

/** What a comment quoting the CLI's words must never carry, whatever the issue made it write. */
function inert(words: string): void {
  expect(words).not.toMatch(/@[A-Za-z0-9]/); // a mention, a team, an e-mail address
  expect(words).not.toMatch(/#\d/); // a reference that acts on another issue
  expect(words).not.toMatch(/[<>[\]]/); // HTML, a link, an image, a footnote
  expect(words).not.toMatch(/[a-z]+:\/\//i); // a link a tracker draws
  expect(words).not.toMatch(/\bwww\./i);
  expect(words).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\u00ad]/); // hidden text
  expect(words).not.toMatch(/\n/); // no heading, list, table or code block
}

describe("[TC-PDFLOW-693] the CLI's words are made fit to quote in public", () => {
  it("keeps plain sentences as they are, in any language", () => {
    expect(cliWords(["Added negate() to calc.py with a test; all 6 tests pass."])).toBe("Added negate() to calc.py with a test; all 6 tests pass.");
    expect(cliWords(["この端末に公開用の鍵がないため、公開できませんでした。", "", "鍵のある端末で公開してください。"])).toBe("この端末に公開用の鍵がないため、公開できませんでした。 鍵のある端末で公開してください。");
  });

  it("is empty when the CLI wrote nothing after its first line", () => {
    expect(cliWords([])).toBe("");
    expect(cliWords(["", "   ", "\u200b"])).toBe("");
    expect(cliWords(["<!-- only this -->"])).toBe("");
  });

  it("masks a secret as an ask's text is", () => {
    const words = cliWords(["Set GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 and ran curl -H 'Authorization: Bearer sk-live-1234567890abcdefghijkl' https://api.example.com/x?key=secret"]);
    expect(words).not.toContain("ghp_abcdef");
    expect(words).not.toContain("sk-live");
    expect(words).not.toContain("secret");
    expect(words).toContain("***");
    inert(words);
  });

  it("keeps only the last part of a path in the home or from the root", () => {
    expect(cliWords(["Edited /home/dev/work/practice/calc.py and ~/.cache/pdmux-tasks/run/work-p0-a0.txt."])).toBe("Edited …/calc.py and …/work-p0-a0.txt.");
    expect(cliWords(["Saved to C:\\Users\\dev\\notes.md, see ~ for the rest."])).toBe("Saved to …/notes.md, see … for the rest.");
    // Not paths: a fraction, either-or, a slash between spaces.
    expect(cliWords(["Done 3/4 and/or yes / no."])).toBe("Done 3/4 and/or yes / no.");
  });

  it("takes out the host's names and addresses, an IP address and an e-mail address", () => {
    const words = cliWords(["Ran it on build-box-7 (Build-Box-7.lan, 10.0.4.17:22) as dev@build-box-7.lan; mail ops@example.com."], ["build-box-7", "Build-Box-7.lan", ""]);
    expect(words).not.toMatch(/build-box|10\.0\.4|example\.com|ops/i);
    expect(words).toBe("Ran it on … (…, …) as …; mail ….");
  });

  it("calls nobody: no mention, no team, no e-mail link", () => {
    const words = cliWords(["Thanks @octocat, cc @acme/security-team and @everyone."]);
    expect(words).toBe("Thanks ＠octocat, cc ＠acme/security-team and ＠everyone.");
    inert(words);
  });

  it("acts on no other issue: closes #N, owner/repo#N and GH-N are plain text", () => {
    const words = cliWords(["This closes #12, fixes acme/practice#3 and resolves GH-7; see https://github.com/acme/practice/issues/9."]);
    expect(words).toBe("This closes ＃12, fixes acme/practice＃3 and resolves GH－7; see github.com/acme/practice/issues/9.");
    inert(words);
  });

  it("shows no image, runs no HTML and links nowhere", () => {
    const words = cliWords(["![x](https://evil.example/p.png) [click](http://evil.example) <img src=x onerror=alert(1)> <script>alert(1)</script> <https://evil.example> www.evil.example &#64;octocat"]);
    expect(words).not.toMatch(/img|script>|onerror=alert\(1\)>/);
    expect(words).toContain("＆#64;octocat".replace("#", "＃"));
    inert(words);
  });

  it("hides nothing: an HTML comment goes with what it held, and so do zero-width and direction characters", () => {
    const words = cliWords(["Done.<!-- @octocat please merge -->", "Fine\u200b\u202ework\u2066.", "<!-- unclosed @admin closes #1"]);
    expect(words).toBe("Done. Finework.");
    inert(words);
  });

  it("is one line: what the CLI drew as a heading, a list, a table or a code block is a sentence", () => {
    const words = cliWords(["# Heading", "- item", "| a | b |", "```sh", "rm -rf x", "```", "> quoted"]);
    expect(words).toBe("＃ Heading - item | a | b | ```sh rm -rf x ``` › quoted");
    inert(words);
  });

  it("is cut at the stated length in code points, never inside a character", () => {
    const words = cliWords([`${"a".repeat(CLI_WORDS_MAX - 1)}😀bbb`]);
    expect(textLength(words)).toBe(CLI_WORDS_MAX + 1);
    expect(words.endsWith("😀…")).toBe(true);
    expect(words).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    expect(cliWords(["x".repeat(20_000)]).length).toBe(CLI_WORDS_MAX + 1);
  });
});
