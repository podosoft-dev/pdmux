import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import { failureWords } from "../src/lib/workflows/error-words";

const ROOTS = ["src/lib/workflows", "src/routes/(shell)/workflows"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(svelte|ts)$/.test(name) ? [path] : [];
  });
}

describe("[TC-PDWEB-301] a failed step or run is said in a sentence wherever it is drawn, never by the server's message with its code in it", () => {
  it("draws no step's or run's message but through failureWords", () => {
    // The run timeline drew the raw message, so a save that failed read "... (FILES_TRANSFER_DIGEST)" there while the step panel
    // (which uses failureWords) read a sentence. The check covered the function and not the places that draw.
    const drawn = ROOTS.flatMap((root) => files(root)).flatMap((path) =>
      readFileSync(path, "utf8").split("\n").flatMap((line, index) => {
        const inBraces = /\{[^#/:@}][^}]*\b(step|run)\??\.message\b/.test(line);
        return inBraces && !line.includes("failureWords(") ? [`${path}:${index + 1}`] : [];
      }),
    );
    expect(drawn).toEqual([]);
  });

  it("says each code the save and the tracker steps fail with in a sentence, and the sentence never carries a code", () => {
    const codes = en.workflows.runView.codes as Record<string, string>;
    for (const code of ["SAVE_FAILED", "SAVE_CONFLICT", "SAVE_TIMEOUT", "SAVE_LINK", "ISSUE_READ_TIMEOUT"]) {
      const words = failureWords({ message: `The host could not take the files (${code})`, code }, "none", codes);
      expect(words.text).toBe(codes[code]);
      expect(words.text).not.toMatch(/[A-Z]{3,}_[A-Z_]+/);
    }
  });
});
