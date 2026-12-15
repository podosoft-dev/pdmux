import { describe, expect, it } from "bun:test";
import { maskValues } from "./ask-mask";
import { cliWords } from "./cli-words";
import { LINEAR_LIMIT_MS, quickest, WORST_BYTES } from "./quickest.fixture";

// The key shapes are one list in `ask-mask.ts`: the CLI's public words and an ask's kept text both mask them.
describe("[TC-PDFLOW-708] the CLI's public words mask named secrets and key shapes, not commit hashes", () => {
  it("a value named as a secret goes, with or without spaces around the sign", () => {
    expect(cliWords(["aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"])).toBe("aws_secret_access_key = ***");
    expect(cliWords(["set clientSecret: s3cr3t-value and pw: hunter2"])).toBe("set clientSecret: *** and pw: ***");
    expect(cliWords(['the API_TOKEN : "opensesame" was in .env'])).toBe("the API_TOKEN : *** was in .env");
  });
  it("an AWS secret access key goes by its shape, without a name", () => {
    expect(cliWords(["the key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY was in .env"])).toBe("the key *** was in .env");
  });
  it("an AWS key id goes, also with a single digit", () => {
    expect(cliWords(["aws AKIAIOSFODNN7EXAMPLE and ASIAY34FZKBOKMUTVV7A"])).toBe("aws *** and ***");
  });
  it("a hex key of 32 or more goes, a commit hash of 7 to 12 or 40 stays", () => {
    expect(cliWords(["api key 0123456789abcdef0123456789abcdef used"])).toBe("api key *** used");
    expect(cliWords(["sha256 9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08"])).toBe("sha256 ***");
    expect(cliWords(["fixed in 1a2b3c4, 1a2b3c4d5e6f and 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b"])).toBe("fixed in 1a2b3c4, 1a2b3c4d5e6f and 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b");
    expect(cliWords(["commit 1A2B3C4D5E6F"])).toBe("commit 1A2B3C4D5E6F");
  });
  it("well-known tokens go by their prefix", () => {
    expect(cliWords(["gitlab glpat-abcdefghijklmnopqrst and slack xoxb-abcdefghij-klmnopqrst"])).toBe("gitlab *** and slack ***");
    expect(cliWords(["stripe sk_live_abcdefghijklmnop and gh ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ"])).toBe("stripe *** and gh ***");
  });
  it("a private key block goes whole, its lines folded or not", () => {
    expect(cliWords(["here:", "-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAA", "-----END OPENSSH PRIVATE KEY-----", "done"])).toBe("here: *** done");
  });
  it("the same list masks an ask's kept text", () => {
    expect(maskValues("use AKIAIOSFODNN7EXAMPLE now")).toBe("use *** now");
    expect(maskValues("aws_secret_access_key = abc/def+ghi")).toBe("aws_secret_access_key = ***");
  });
  it("prose that names a key without a value stays", () => {
    expect(cliWords(["Which key: the left one? The token works, the password field is fixed."])).toBe("Which key: the left one? The token works, the password field is fixed.");
  });
});

describe("[TC-PDFLOW-709] a file address and a Windows share are paths: no folder name stays", () => {
  it("file:// keeps only the last part", () => {
    expect(cliWords(["opened file:///home/alice/clients/acme-merger/notes.md"])).toBe("opened …/notes.md");
    expect(cliWords(["see FILE://server/share/q3/plan.xlsx."])).toBe("see …/plan.xlsx.");
    expect(cliWords(["at file:///C:/Users/bob/acme/a.txt"])).toBe("at …/a.txt");
  });
  it("a Windows share keeps only the last part", () => {
    expect(cliWords(["copied \\\\fileserver\\clients\\acme-merger\\x.docx"])).toBe("copied …/x.docx");
    expect(cliWords(["(\\\\fileserver\\finance)"])).toBe("(…/finance)");
  });
});

/**
 * Measured 2026-12-15 alone, median of 7: at most 15 ms (`key:`), the others 0.1 to 12 ms. 100 ms is
 * about 7 times that, the bound `ask-mask.spec.ts` keeps for the other rules.
 */
describe("[TC-PDFLOW-708] the added rules take linear time on their worst input", () => {
  const SIZE = WORST_BYTES;
  const fill = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  for (const [rule, text] of [
    ["a name that holds a secret", fill('pw: "')],
    ["a name and its sign", fill("key:")],
    ["a name of many parts", fill("api_key_")],
    ["a token prefix", fill("ghp_")],
    ["40 base64 characters", fill("A/1")],
    ["a hex run", fill("a1")],
    ["a private key block", fill("-----BEGIN PRIVATE KEY-----")],
  ] as const) {
    it(`${rule}: a long run of its worst input`, () => {
      expect(quickest(() => maskValues(text))).toBeLessThan(LINEAR_LIMIT_MS);
    });
  }
});
