import { describe, expect, it } from "bun:test";
import { maskKeyShapes, maskNamedSecrets, maskValues } from "./ask-mask";

/** The patterns `maskValues` used to run as they were (quadratic on long runs): what it must still give. */
const SECRET_NAME = "(?:token|secret|password|passwd|pass|pwd|key|apikey|api-key|api_key|auth|credentials?|cookie|session)";
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|(?:\\[\s\S]|[^\s'"\\])+)`;
const REFERENCE: Array<[RegExp, string]> = [
  [/([?&][A-Za-z0-9_.~%[\]-]+)=[^&#\s'"]*/g, "$1=***"],
  [/((?:^|\s)(?:-u|--user)(?:=|\s*)['"]?[^\s:'"]+):[^\s'"]+/g, "$1:***"],
  [new RegExp(String.raw`((?:^|\s)-p)(\s*)(?!-)${VALUE}`, "g"), "$1$2***"],
  [new RegExp(String.raw`("[^"\\]*${SECRET_NAME}[^"\\]*"\s*:\s*)"(?:[^"\\]|\\.)*"`, "gi"), '$1"***"'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, "$1***@"],
  [/\b((?:proxy-)?authorization|x-[a-z-]*(?:token|key|secret)|cookie|set-cookie)(\s*:\s*)[^'"\n]+/gi, "$1$2***"],
  [new RegExp(String.raw`(--?[a-z0-9_-]*${SECRET_NAME}[a-z0-9_-]*)(=|\s+)${VALUE}`, "gi"), "$1$2***"],
  [/(^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|(?:\\[\s\S]|[^\s;&|)'"\\])*)/g, "$1$2=***"],
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g, "***"],
];
/** The old patterns between the two layers added after them: key shapes first, named secrets last ([TC-PDFLOW-708]). */
const reference = (text: string): string => maskNamedSecrets(REFERENCE.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), maskKeyShapes(text)));

const SIZE = 64 * 1024;
const fill = (unit: string, head = ""): string => (head + unit.repeat(Math.ceil(SIZE / unit.length))).slice(0, SIZE);
/**
 * The worst 64 KiB found for each pattern: for the four now scanned by hand, the input their old
 * pattern was slowest on; for the others, the input the new code is slowest on.
 */
const WORST: Array<[string, string]> = [
  ["a URL's query", fill("?a")],
  ["-u user:password", fill(" ", " -u")],
  ["-p value", fill(" ", " -p")],
  ["a JSON key that names a secret", fill("key", '"')],
  ["an address with credentials", fill("a-")],
  ["a secret header", fill("x-")],
  ["a flag that names a secret", fill("-")],
  ["NAME=value", fill("a", " ")],
  ["a random-looking word", fill("-", "a1")],
];
/**
 * Measured 2026-12-15 on the unit test machine, alone, median of 7: at most 4.6 ms for any of these
 * (and for the other inputs tried per pattern). The old patterns took 0.5 s (the JSON key) to 9 s
 * (dashes) on the same 64 KiB, and 1.5 s on 4 KiB of `-key`. 100 ms is 20 times the slowest
 * measured, for a machine running other suites at the same time.
 */
const LIMIT_MS = 100;

describe("[TC-PDFLOW-680] masking an ask's text takes linear time and masks what the patterns masked", () => {
  for (const [pattern, text] of WORST) {
    it(`${pattern}: 64 KiB of its worst input under ${LIMIT_MS} ms`, () => {
      const started = performance.now();
      maskValues(text);
      expect(performance.now() - started).toBeLessThan(LIMIT_MS);
    });
  }

  it("gives what the old patterns gave, on generated texts", () => {
    const pieces = ["a", "k", "1", "-", "--", "_", "=", ":", "/", "://", "@", '"', "'", "\\", "\\\n", "?", "&", " ", "\n", "\t", ".", "+", ";", "|", "(", ")", "#", "%", "x-", "key", "Token", "pass", "-p", " -p", " -u", "--user", "cookie", "set-cookie", "authorization", "proxy-", "Authorization", "http", "u:p", "api-key", "secret", "abcdefghij0123456789xyzw", "Z9", "\u00a0", "é", "🔑"];
    let seed = 7;
    const next = (bound: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % bound;
    };
    const differ: string[] = [];
    for (let round = 0; round < 20_000; round++) {
      let text = "";
      for (let count = 1 + next(14); count > 0; count--) text += pieces[next(pieces.length)];
      if (maskValues(text) !== reference(text)) differ.push(text);
    }
    expect(differ.slice(0, 5)).toEqual([]);
    expect(maskValues('curl -H "X-Api-Key: k1" --data \'{"apiKey": "v", "name": "n"}\' https://u:p@h.example/x?a=1')).toBe(
      'curl -H "X-Api-Key: ***" --data \'{"apiKey": "***", "name": "n"}\' https://***@h.example/x?a=***',
    );
  });
});
