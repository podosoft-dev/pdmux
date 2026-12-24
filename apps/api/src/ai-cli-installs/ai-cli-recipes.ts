import { createHash, createPublicKey, verify } from "node:crypto";
import type { AiCliCheck, AiCliId } from "@pdmux/core";
import { AI_CLI_BYTES_MAX, type AgentAiClis } from "@pdmux/protocol";
import { AppException } from "../common/app-exception";
import { signedBy } from "./openpgp-signature";
import { notVerified, type VendorReader } from "./vendor-fetch";
import { CLAUDE_CODE_KEY, NPM_KEYS } from "./vendor-keys";

type Item = AgentAiClis["items"][number];
/** One platform's file as it is pinned when a version is saved. */
export type AiCliFile = Item["files"][number];

/**
 * How each AI CLI is fetched, checked and started. ⚠ THE WHOLE OF IT IS HERE, IN CODE. A person chooses a version and
 * nothing else: a field for a script, an address or a command would run anything on every host with the tag.
 *
 * `resolve` asks the vendor for one version and answers with its files only when they are verified. The addresses are
 * made here; those in a vendor's list are not read. No script of a vendor or a package is run.
 */
export interface AiCliRecipe extends Pick<Item, "command" | "unpack" | "entry" | "launcher"> {
  checkedBy: AiCliCheck;
  resolve(version: string, vendor: VendorReader): Promise<AiCliFile[]>;
}

const CLAUDE = "https://downloads.claude.ai/claude-code-releases";
const CODEX = "https://releases.openai.com/codex/releases";
const NPM = "https://registry.npmjs.org";
/** Every version of every CLI has these; the others came later or are not built by everyone. */
const MAIN = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] as const;
const MUSL = ["linux-x64-musl", "linux-arm64-musl"] as const;
const BASELINE = ["linux-x64-baseline", "linux-x64-baseline-musl", "darwin-x64-baseline"] as const;

function unknownVersion(): AppException {
  return new AppException("AI_CLI_VERSION_UNKNOWN", "The vendor has no such version", 400);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function json(bytes: Buffer): Record<string, unknown> {
  try { return record(JSON.parse(bytes.toString("utf8"))); } catch { throw notVerified("not-json"); }
}
function bytesOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > AI_CLI_BYTES_MAX) throw notVerified("size-unknown");
  return value;
}
function sha256(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw notVerified("digest-missing");
  return `sha256:${value}`;
}

/** The list of files is signed with the vendor's own key; hashes and sizes come from it. */
async function claude(version: string, vendor: VendorReader): Promise<AiCliFile[]> {
  const at = `${CLAUDE}/${version}`;
  const [manifest, signature] = await Promise.all([vendor.read(`${at}/manifest.json`), vendor.read(`${at}/manifest.json.sig`)]);
  if (!manifest) throw unknownVersion();
  if (!signature || !signedBy(CLAUDE_CODE_KEY, manifest, signature.toString("latin1"))) throw notVerified("signature");
  const list = json(manifest);
  // A signed list of another version is a real one too.
  if (list.version !== version) throw notVerified("other-version");
  const platforms = record(list.platforms);
  return [...MAIN, ...MUSL].map((platform) => {
    const { binary, checksum, size } = record(platforms[platform]);
    if (binary !== "claude") throw notVerified("platform-missing");
    return { platform, url: `${at}/${platform}/claude`, digest: sha256(checksum), size: bytesOf(size), unpackedSize: bytesOf(size) };
  });
}

/** Nothing is signed in a form this checks: the release's own record and its list of hashes have to agree. */
async function codex(version: string, vendor: VendorReader): Promise<AiCliFile[]> {
  const at = `${CODEX}/${version}`;
  const [release, sums] = await Promise.all([vendor.read(`${at}/release.json`), vendor.read(`${at}/codex-package_SHA256SUMS`)]);
  if (!release || !sums) throw unknownVersion();
  const { tag_name: tag, assets } = json(release);
  if (tag !== `rust-v${version}`) throw notVerified("other-version");
  const recorded = new Map((Array.isArray(assets) ? assets : []).map((asset) => [record(asset).name, record(asset).digest]));
  const listed = new Map(sums.toString("utf8").split("\n").map((line) => /^([0-9a-f]{64}) [ *](\S+)$/.exec(line)).flatMap((match) => (match ? [[match[2]!, match[1]!] as const] : [])));
  if (recorded.get("codex-package_SHA256SUMS") !== `sha256:${createHash("sha256").update(sums).digest("hex")}`) throw notVerified("digests-differ");
  const built = { "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl", "darwin-x64": "x86_64-apple-darwin", "darwin-arm64": "aarch64-apple-darwin" };
  const files = await Promise.all(MAIN.map(async (platform) => {
    const name = `codex-package-${built[platform]}.tar.gz`;
    const digest = sha256(listed.get(name));
    if (recorded.get(name) !== digest) throw notVerified("digests-differ");
    const size = bytesOf(await vendor.size(`${at}/${name}`));
    // Not told anywhere. 0.180.0 for linux-x64 takes 2.6 times what is fetched.
    return { platform: platform as string, url: `${at}/${name}`, digest, size, unpackedSize: Math.min(4 * size, AI_CLI_BYTES_MAX) };
  }));
  // The one Linux build is linked statically and runs on both.
  return files.flatMap((file) => (file.platform.startsWith("linux-") ? [file, { ...file, platform: `${file.platform}-musl` }] : [file]));
}

/** The registry signs a package's name, its version and the SHA-512 of its archive. */
async function npmPackage(name: string, version: string, vendor: VendorReader): Promise<Omit<AiCliFile, "platform"> | null> {
  const answer = await vendor.read(`${NPM}/${name}/${version}`);
  if (!answer) return null;
  const dist = record(json(answer).dist);
  const { integrity } = dist;
  if (typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw notVerified("digest-missing");
  // ⚠ THE NAME AND THE VERSION THAT WERE ASKED FOR, not those of the answer: a real answer for another package is signed too.
  const signed = Buffer.from(`${name}@${version}:${integrity}`);
  const valid = (Array.isArray(dist.signatures) ? dist.signatures : []).slice(0, 8).some((entry) => {
    const { keyid, sig } = record(entry);
    if (typeof keyid !== "string" || typeof sig !== "string" || !Object.hasOwn(NPM_KEYS, keyid)) return false;
    const key = createPublicKey({ key: Buffer.from(NPM_KEYS[keyid]!, "base64"), format: "der", type: "spki" });
    return verify("sha256", signed, key, Buffer.from(sig, "base64"));
  });
  if (!valid) throw notVerified("signature");
  const url = `${NPM}/${name}/-/${name}-${version}.tgz`;
  return {
    url, digest: `sha512:${Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex")}`, size: bytesOf(await vendor.size(url)),
    // The registry's own count, which is not signed: a tenth more, for what it leaves out.
    unpackedSize: bytesOf(Math.ceil(bytesOf(dist.unpackedSize) * 1.1)),
  };
}

async function opencode(version: string, vendor: VendorReader): Promise<AiCliFile[]> {
  const files = await Promise.all([...MAIN, ...MUSL, ...BASELINE].map(async (platform) => {
    const file = await npmPackage(`opencode-${platform}`, version, vendor);
    if (!file && (MAIN as readonly string[]).includes(platform)) throw unknownVersion();
    return file ? [{ platform, ...file }] : [];
  }));
  return files.flat();
}

/**
 * Each launcher keeps the CLI at the version that was chosen: none of them may update itself or a person's own install, which
 * the versions before `AI_CLI_OLDEST` do. ⚠ The agent takes these launchers and addresses only (`aicli/table.go`).
 */
export const AI_CLI_RECIPES: Readonly<Record<AiCliId, AiCliRecipe>> = {
  claude: { command: "claude", unpack: "none", entry: "claude", launcher: { args: [], env: [{ name: "DISABLE_UPDATES", value: "1" }] }, checkedBy: "signature", resolve: claude },
  codex: { command: "codex", unpack: "tar.gz", entry: "bin/codex", launcher: { args: ["-c", "check_for_update_on_startup=false"], env: [] }, checkedBy: "digest", resolve: codex },
  opencode: { command: "opencode", unpack: "tar.gz", entry: "package/bin/opencode", launcher: { args: [], env: [{ name: "OPENCODE_DISABLE_AUTOUPDATE", value: "1" }] }, checkedBy: "registry", resolve: opencode },
};
