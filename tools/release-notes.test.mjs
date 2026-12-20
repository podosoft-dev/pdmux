import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseNotes } from "./release-notes.mjs";

const changelog = `# CHANGELOG

## Unreleased

- not yet

## 0.22.0

- twenty-two
  continued

## 0.2.0

- two

## 0.1.0

- last one
`;

describe("[TC-PDDESKTOP-060] the release body carries the version's changelog section", () => {
  test("returns the section of a version, up to the next heading", () => {
    expect(releaseNotes(changelog, "0.22.0")).toBe("- twenty-two\n  continued");
  });

  test("a version that is a prefix of another gets its own section", () => {
    expect(releaseNotes(changelog, "0.2.0")).toBe("- two");
  });

  test("the last section runs to the end of the file; a leading v is ignored", () => {
    expect(releaseNotes(changelog, "v0.1.0")).toBe("- last one");
  });

  test("a missing section fails", () => {
    expect(() => releaseNotes(changelog, "0.3.0")).toThrow(/no "## 0.3.0" section/);
    expect(() => releaseNotes(changelog, "0.22")).toThrow(/no "## 0.22" section/);
  });

  test("an empty section fails", () => {
    expect(() => releaseNotes("## 1.0.0\n\n\n## 0.9.0\n\n- x\n", "1.0.0")).toThrow(/is empty/);
    expect(() => releaseNotes("## 1.0.0\n", "1.0.0")).toThrow(/is empty/);
  });

  test("the command prints the section and exits non-zero when it cannot", () => {
    const folder = mkdtempSync(join(tmpdir(), "release-notes-"));
    try {
      const file = join(folder, "CHANGELOG.md");
      writeFileSync(file, changelog);
      const script = new URL("./release-notes.mjs", import.meta.url).pathname;
      const ok = spawnSync("bun", [script, "0.2.0", file], { encoding: "utf8" });
      expect([ok.status, ok.stdout]).toEqual([0, "- two\n"]);
      const missing = spawnSync("bun", [script, "9.9.9", file], { encoding: "utf8" });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('no "## 9.9.9" section');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
