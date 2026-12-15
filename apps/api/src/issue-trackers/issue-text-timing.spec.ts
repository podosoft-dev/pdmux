import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { linkLabels } from "./github";
import { CASES } from "./issue-text-timing.fixture";

const FIXTURE = join(__dirname, "issue-text-timing.fixture.ts");

/**
 * ⚠ THE BOUND TELLS A SQUARE FROM A LINE, NOT A FAST MACHINE FROM A SLOW ONE. Measured alone (2026-12-15, Linux x64,
 * Bun 1.4.4, the median of five children): every case is under 5 ms, the slowest `folder: many parts` at 4.4 ms, and
 * the quadratic pattern the link scan replaced (the reference below) takes 2.5 to 2.9 s on the same 64 KiB of brackets.
 * 250 ms leaves more than fifty times the slowest case for a slower or busy runner (a machine running other suites
 * measured 55 ms for a case that takes 0.3 ms alone) and is still a tenth of the square.
 */
const BOUND_MS = 250;

describe("[TC-PDFLOW-433] text from a tracker is read in time that grows with its length, never with its square", () => {
  for (const name of Object.keys(CASES)) {
    it(`${name}: 64 KiB of the worst input takes under ${BOUND_MS} ms`, () => {
      // A child process with a 2 s kill: a pattern that never ends cannot hold the test runner as it would hold the server.
      const run = spawnSync(process.execPath, [FIXTURE, name], { timeout: 2_000, encoding: "utf8" });
      expect(run.error, "the child did not finish in 2 s").toBeUndefined();
      expect(run.status).toBe(0);
      const { ms } = JSON.parse(run.stdout) as { ms: number };
      expect(ms).toBeLessThan(BOUND_MS);
    });
  }

  it("a real body with 200 links finds the same 400 attachments as the pattern it replaces", () => {
    const { attachmentsIn } = require("./github") as typeof import("./github");
    const found = CASES["links: a real body"]!() as ReturnType<typeof attachmentsIn>;
    expect(found).toHaveLength(400);
    expect(found[0]?.name).toBe("file 0");
    expect(found[1]?.name).toBe("name1000.txt");
  });

  it("finds the labels the quadratic pattern found, over random link-like text", () => {
    const reference = (text: string): string => {
      const labels = new Map<string, string>();
      for (const match of text.matchAll(/!?\[([^\]\n]*)\]\(\s*<?(https?:\/\/[^\s)>]+)/g)) {
        const [, label = "", url = ""] = match;
        if (label.trim() !== "" && !labels.has(url)) labels.set(url, label.trim());
      }
      return JSON.stringify([...labels]);
    };
    const pieces = ["[", "]", "(", ")", "!", " ", "\n", "\t", "<", ">", "https://a/b", "http://x", "http:/", "a", "  "];
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let round = 0; round < 5000; round += 1) {
      let text = "";
      for (let piece = next() % 16; piece > 0; piece -= 1) text += pieces[next() % pieces.length];
      expect(JSON.stringify([...linkLabels(text)]), JSON.stringify(text)).toBe(reference(text));
    }
  });
  it("[TC-PDFLOW-472] reads the three cases a random text rarely makes: a newline in a label, a link inside a link's address, any white space before the address", () => {
    const map = (text: string): Array<[string, string]> => [...linkLabels(text)];
    // A newline ends the label's chance: no link.
    expect(map("[a\nb](https://x/y)")).toEqual([]);
    // The address runs to a space, `)` or `>`: a link written inside it is part of it and is not read again.
    expect(map("[a](https://x/[b](https://y/z)")).toEqual([["https://x/[b](https://y/z", "a"]]);
    // Any white space (a tab, a no-break space) may sit between `(` and the address, not only a space.
    expect(map("[a](\thttps://x/f) [b](\u00a0https://x/g) [c]( <https://x/h)")).toEqual([["https://x/f", "a"], ["https://x/g", "b"], ["https://x/h", "c"]]);
  });
});
