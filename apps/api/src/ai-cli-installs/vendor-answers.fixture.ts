import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VENDOR_HOSTS, type Fetch } from "./vendor-fetch";

/** What the vendors answered on 2026-12-23 (`vendor-answers/README.md`), for tests that ask none of them. */

const file = (name: string): Buffer => readFileSync(join(__dirname, "vendor-answers", name));
export const VERSIONS = { claude: "2.1.357", codex: "0.180.0", opencode: "1.19.6" } as const;
const CLAUDE = `https://downloads.claude.ai/claude-code-releases/${VERSIONS.claude}`;
const CODEX = `https://releases.openai.com/codex/releases/${VERSIONS.codex}`;
export const AT = {
  manifest: `${CLAUDE}/manifest.json`, signature: `${CLAUDE}/manifest.json.sig`,
  release: `${CODEX}/release.json`, sums: `${CODEX}/codex-package_SHA256SUMS`,
  npm: (name: string, version: string): string => `https://registry.npmjs.org/${name}/${version}`,
};
/** Of the archives: as told for one byte of each (`content-range`). */
const SIZES: Record<string, number> = {
  "codex-package-x86_64-unknown-linux-musl.tar.gz": 199_672_769, "codex-package-aarch64-unknown-linux-musl.tar.gz": 201_463_014,
  "codex-package-x86_64-apple-darwin.tar.gz": 192_443_768, "codex-package-aarch64-apple-darwin.tar.gz": 177_929_905,
  "opencode-linux-x64-1.19.6.tgz": 79_341_276, "opencode-linux-x64-baseline-1.19.6.tgz": 79_341_311, "opencode-linux-x64-musl-1.19.6.tgz": 79_375_297,
  "opencode-linux-x64-baseline-musl-1.19.6.tgz": 79_375_261, "opencode-linux-arm64-1.19.6.tgz": 78_132_480, "opencode-linux-arm64-musl-1.19.6.tgz": 77_882_144,
  "opencode-darwin-x64-1.19.6.tgz": 68_832_741, "opencode-darwin-x64-baseline-1.19.6.tgz": 68_832_727, "opencode-darwin-arm64-1.19.6.tgz": 64_025_014,
};

export interface NpmDocument { name: string; version: string; dist: { integrity: string; unpackedSize: number; signatures: { keyid: string; sig: string }[] } }
export const npmDocuments = (): NpmDocument[] => JSON.parse(file("npm-packages.json").toString("utf8")) as NpmDocument[];
export const npmKeys = (): { keyid: string; key: string; expires: string | null }[] => (JSON.parse(file("npm-keys.json").toString("utf8")) as { keys: { keyid: string; key: string; expires: string | null }[] }).keys;

/** Every address the vendors answered, with the answer. Change one to see it refused. */
export function realAnswers(): Map<string, Buffer> {
  return new Map([
    [AT.manifest, file("claude-manifest.json")], [AT.signature, file("claude-manifest.json.sig")],
    [AT.release, file("codex-release.json")], [AT.sums, file("codex-package_SHA256SUMS")],
    ...npmDocuments().map((one) => [AT.npm(one.name, one.version), Buffer.from(JSON.stringify(one))] as const),
  ]);
}

/** Answers as the vendors do: a list whole, an archive one byte and its size, anything else 404. `asked` has every request. */
export function vendorFetch(answers: ReadonlyMap<string, Buffer | (() => Response)> = realAnswers()): { fetcher: Fetch; asked: string[] } {
  const asked: string[] = [];
  const fetcher: Fetch = async (url, init) => {
    asked.push(url);
    const answer = answers.get(url);
    if (typeof answer === "function") return answer();
    if (answer) return new Response(new Uint8Array(answer));
    const size = SIZES[url.split("/").at(-1)!];
    if (size === undefined) return new Response("not found", { status: 404 });
    if (new Headers(init.headers).get("range") !== "bytes=0-0") throw new Error("A test must not fetch an archive");
    return new Response("x", { status: 206, headers: { "content-range": `bytes 0-0/${size}` } });
  };
  return { fetcher, asked };
}

/** For a process of its own: everything else still goes out. */
export function answerForVendors(): void {
  const real = globalThis.fetch;
  const { fetcher } = vendorFetch();
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return VENDOR_HOSTS.has(new URL(url).hostname) ? fetcher(url, init ?? {}) : real(input, init);
  }, { preconnect: real.preconnect });
}
