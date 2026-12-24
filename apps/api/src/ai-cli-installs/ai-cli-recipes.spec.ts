import { describe, expect, it } from "bun:test";
import { generateKeyPairSync, createHash, sign } from "node:crypto";
import { AI_CLI_IDS, type AiCliId } from "@pdmux/core";
import { agentAiClisSchema } from "@pdmux/protocol";
import { AI_CLI_RECIPES, type AiCliFile } from "./ai-cli-recipes";
import { signedBy } from "./openpgp-signature";
import { AT, npmDocuments, npmKeys, realAnswers, vendorFetch, VERSIONS, type NpmDocument } from "./vendor-answers.fixture";
import { VENDOR_ANSWER_MAX, VENDOR_HOSTS, VendorReader } from "./vendor-fetch";
import { CLAUDE_CODE_KEY, NPM_KEYS } from "./vendor-keys";

type Answers = Map<string, Buffer | (() => Response)>;

/** The files of a version, or the code and reason it is refused with. */
async function resolved(id: AiCliId, change: (answers: Answers) => void = () => {}, version: string = VERSIONS[id]): Promise<AiCliFile[] | string> {
  const answers: Answers = realAnswers();
  change(answers);
  try {
    return await AI_CLI_RECIPES[id].resolve(version, new VendorReader(vendorFetch(answers).fetcher));
  } catch (error) {
    const { code, details } = error as { code?: string; details?: { reason?: string } };
    if (code === undefined) throw error;
    return details?.reason ? `${code} ${details.reason}` : code;
  }
}
const text = (answers: Answers, at: string): string => (answers.get(at) as Buffer).toString("utf8");
const swap = (at: string, from: string | RegExp, to: string) => (answers: Answers): void => {
  const before = text(answers, at);
  const after = before.replace(from, to);
  expect(after).not.toBe(before);
  answers.set(at, Buffer.from(after));
};
const LINUX = "opencode-linux-x64";
const changedPackage = (name: string, change: (one: NpmDocument) => void) => (answers: Answers): void => {
  const one = npmDocuments().find((entry) => entry.name === name)!;
  change(one);
  answers.set(AT.npm(one.name, one.version), Buffer.from(JSON.stringify(one)));
};

describe("the vendors' real files", () => {
  it("[TC-PDHOST-118] every version verifies, and what comes of it fits the frame", async () => {
    for (const id of AI_CLI_IDS) {
      const files = await resolved(id);
      if (typeof files === "string") throw new Error(`${id}: ${files}`);
      const { command, unpack, entry, launcher } = AI_CLI_RECIPES[id];
      const item = { programId: id, version: VERSIONS[id], revision: "5d6e7f80-1a2b-4c3d-8e4f-5a6b7c8d9e0f", command, unpack, entry, launcher, files };
      expect(agentAiClisSchema.parse({ syncId: "7b2f9c10-4d3e-4a5b-9c6d-1e2f3a4b5c6d", items: [item] }).items).toEqual([item]);
      for (const { url } of files) expect([url, VENDOR_HOSTS.has(new URL(url).hostname) && url.startsWith("https://") && url.includes(VERSIONS[id])]).toEqual([url, true]);
      const platforms = files.map(({ platform }) => platform);
      expect(new Set(platforms).size).toBe(platforms.length);
      for (const main of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "linux-x64-musl", "linux-arm64-musl"]) expect([id, platforms.includes(main)]).toEqual([id, true]);
      expect([id, platforms.filter((platform) => platform.includes("baseline")).length]).toEqual([id, id === "opencode" ? 3 : 0]);
    }
  });

  it("[TC-PDHOST-118] the pinned files are the vendor's own", async () => {
    const one = async (id: AiCliId, platform: string): Promise<AiCliFile> => ((await resolved(id)) as AiCliFile[]).find((file) => file.platform === platform)!;
    expect(await one("claude", "linux-x64")).toEqual({
      platform: "linux-x64", url: "https://downloads.claude.ai/claude-code-releases/2.1.357/linux-x64/claude",
      digest: "sha256:13a0a73b1ffac5dd027d6ae91715fe2d23f5c64d6a48ddf70b7012f9ece5dc62", size: 326_443_696, unpackedSize: 326_443_696,
    });
    expect(await one("codex", "linux-x64-musl")).toMatchObject({
      url: "https://releases.openai.com/codex/releases/0.180.0/codex-package-x86_64-unknown-linux-musl.tar.gz",
      digest: "sha256:2cb8bcc392ab7d5a18e767bbd7350fbd88d499ada25d6ba7baaf33dc10b70cb2", size: 199_672_769,
    });
    const opencode = await one("opencode", "darwin-arm64");
    expect(opencode).toMatchObject({ url: "https://registry.npmjs.org/opencode-darwin-arm64/-/opencode-darwin-arm64-1.19.6.tgz", size: 64_025_014 });
    const { dist } = npmDocuments().find(({ name }) => name === "opencode-darwin-arm64")!;
    expect(opencode.digest).toBe(`sha512:${Buffer.from(dist.integrity.slice(7), "base64").toString("hex")}`);
    expect(opencode.unpackedSize).toBeGreaterThan(dist.unpackedSize);
  });

  it("[TC-PDAGENT-572] every launcher turns the CLI's own updates off, opencode's too", () => {
    const launchers = AI_CLI_IDS.map((id) => AI_CLI_RECIPES[id].launcher).map(({ args, env }) => [...args, ...env.map(({ name, value }) => `${name}=${value}`)].join(" "));
    expect(launchers).toEqual(["DISABLE_UPDATES=1", "-c check_for_update_on_startup=false", "OPENCODE_DISABLE_AUTOUPDATE=1"]);
  });

  it("[TC-PDHOST-118] npm's pinned key is one it lists as in use", () => {
    const current = npmKeys().filter(({ expires }) => expires === null);
    expect(Object.entries(NPM_KEYS)).toEqual(current.map(({ keyid, key }) => [keyid, key]));
  });
});

describe("files that do not verify", () => {
  it("[TC-PDHOST-117] a version the vendor does not have is unknown", async () => {
    for (const id of AI_CLI_IDS) expect([id, await resolved(id, () => {}, "9.9.999")]).toEqual([id, "AI_CLI_VERSION_UNKNOWN"]);
    expect(await resolved("opencode", (answers) => void answers.delete(AT.npm(LINUX, "1.19.6")))).toBe("AI_CLI_VERSION_UNKNOWN");
    // Not every version was built for the others.
    const files = await resolved("opencode", (answers) => void answers.delete(AT.npm(`${LINUX}-musl`, "1.19.6")));
    expect((files as AiCliFile[]).some(({ platform }) => platform === "linux-x64-musl")).toBe(false);
  });

  it("[TC-PDHOST-118] Claude Code: any change to the list or its signature is refused", async () => {
    const refused = "AI_CLI_NOT_VERIFIED signature";
    expect(await resolved("claude", swap(AT.manifest, "13a0a73b", "13a0a73c"))).toBe(refused);
    expect(await resolved("claude", (answers) => answers.set(AT.manifest, Buffer.concat([answers.get(AT.manifest) as Buffer, Buffer.from("\n")])))).toBe(refused);
    expect(await resolved("claude", swap(AT.signature, "ys4U6x", "ys4U6y"))).toBe(refused);
    expect(await resolved("claude", (answers) => void answers.delete(AT.signature))).toBe(refused);
    expect(await resolved("claude", (answers) => answers.set(AT.signature, Buffer.from("-----BEGIN PGP SIGNATURE-----\n\n\n-----END PGP SIGNATURE-----\n")))).toBe(refused);
    // The real, signed list of one version under the address of another.
    const other = "https://downloads.claude.ai/claude-code-releases/2.1.358";
    expect(await resolved("claude", (answers) => {
      answers.set(`${other}/manifest.json`, answers.get(AT.manifest)!);
      answers.set(`${other}/manifest.json.sig`, answers.get(AT.signature)!);
    }, "2.1.358")).toBe("AI_CLI_NOT_VERIFIED other-version");
  });

  it("[TC-PDHOST-118] npm: a hash, a name, a version or a key that was not signed is refused", async () => {
    const refused = "AI_CLI_NOT_VERIFIED signature";
    expect(await resolved("opencode", changedPackage(LINUX, ({ dist }) => { dist.integrity = dist.integrity.replace("SUQS", "SUQT"); }))).toBe(refused);
    expect(await resolved("opencode", changedPackage(LINUX, ({ dist }) => { dist.signatures = []; }))).toBe(refused);
    expect(await resolved("opencode", changedPackage(LINUX, ({ dist }) => { for (const one of dist.signatures) one.sig = "AAAA"; }))).toBe(refused);
    // Properly signed by a key that is not npm's.
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const forge = (keyid: string) => changedPackage(LINUX, ({ name, version, dist }) => {
      dist.signatures = [{ keyid, sig: sign("sha256", Buffer.from(`${name}@${version}:${dist.integrity}`), privateKey).toString("base64") }];
    });
    for (const keyid of [Object.keys(NPM_KEYS)[0]!, "SHA256:mine", "toString"]) expect([keyid, await resolved("opencode", forge(keyid))]).toEqual([keyid, refused]);
    // Another package's answer, which is signed too, and another version's.
    expect(await resolved("opencode", (answers) => answers.set(AT.npm(LINUX, "1.19.6"), answers.get(AT.npm(`${LINUX}-musl`, "1.19.6"))!))).toBe(refused);
    expect(await resolved("opencode", (answers) => { for (const { name, version } of npmDocuments()) answers.set(AT.npm(name, "1.19.7"), answers.get(AT.npm(name, version))!); }, "1.19.7")).toBe(refused);
    expect(await resolved("opencode", changedPackage(LINUX, ({ dist }) => { dist.integrity = "sha1-AAAA"; }))).toBe("AI_CLI_NOT_VERIFIED digest-missing");
  });

  it("[TC-PDHOST-118] Codex: two lists that do not agree are refused", async () => {
    const digest = "2cb8bcc392ab7d5a18e767bbd7350fbd88d499ada25d6ba7baaf33dc10b70cb2";
    const other = digest.replace("2cb8", "2cb9");
    const refused = "AI_CLI_NOT_VERIFIED digests-differ";
    expect(await resolved("codex", swap(AT.release, digest, other))).toBe(refused);
    expect(await resolved("codex", swap(AT.sums, digest, other))).toBe(refused);
    // The list of hashes changed, and its own hash in the record with it.
    expect(await resolved("codex", (answers) => {
      swap(AT.sums, digest, other)(answers);
      const sum = createHash("sha256").update(answers.get(AT.sums) as Buffer).digest("hex");
      swap(AT.release, "97feec06039bf98bfc09b38d3ee88e713e1ad1649f3bd5061cc2280100f340fc", sum)(answers);
    })).toBe(refused);
    expect(await resolved("codex", swap(AT.release, "rust-v0.180.0", "rust-v0.179.0"))).toBe("AI_CLI_NOT_VERIFIED other-version");
  });

  it("[TC-PDHOST-118] an address in a vendor's list is never used", async () => {
    const files = await resolved("codex", swap(AT.release, /"browser_download_url": "[^"]+/g, '"browser_download_url": "https://elsewhere.example.com/x'));
    expect((files as AiCliFile[]).every(({ url }) => url.startsWith("https://releases.openai.com/"))).toBe(true);
  });
});

describe("the requests to the vendors", () => {
  const reads = async (answer: () => Response | Promise<Response>, url: string = AT.manifest, timeoutMs?: number): Promise<string> => {
    try {
      const body = await new VendorReader(async (_url, init) => {
        const made = Promise.resolve(answer());
        return Promise.race([made, new Promise<never>((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("late", "TimeoutError"))))]);
      }, timeoutMs).read(url);
      return body === null ? "none" : body.toString("utf8");
    } catch (error) {
      const { code, details } = error as { code: string; details?: { reason?: string } };
      return `${code} ${details?.reason ?? "-"}`;
    }
  };

  it("[TC-PDHOST-118] a redirect is refused, to the same host too, and nothing is asked there", async () => {
    for (const location of ["https://elsewhere.example.com/x", `${AT.manifest}?again`]) {
      for (const status of [301, 302, 307, 308]) expect(await reads(() => new Response(null, { status, headers: { location } }))).toBe("AI_CLI_NOT_VERIFIED redirect");
    }
    // Over a real connection: `fetch` itself would follow it.
    const seen: string[] = [];
    using server = Bun.serve({ port: 0, fetch: (request) => { seen.push(new URL(request.url).pathname); return new Response(null, { status: 302, headers: { location: "/followed" } }); } });
    const reader = new VendorReader((_url, init) => fetch(`http://127.0.0.1:${server.port}/asked`, init));
    await expect(reader.read(AT.manifest)).rejects.toMatchObject({ code: "AI_CLI_NOT_VERIFIED" });
    expect(seen).toEqual(["/asked"]);
  });

  it("[TC-PDHOST-118] only the vendors' hosts are asked, over https", async () => {
    let asked = 0;
    for (const url of ["https://elsewhere.example.com/x", "http://downloads.claude.ai/x", "https://downloads.claude.ai:8443/x", "https://downloads.claude.ai.example.com/x", "https://a@downloads.claude.ai/x"]) {
      expect([url, await reads(() => { asked += 1; return new Response("x"); }, url)]).toEqual([url, "AI_CLI_NOT_VERIFIED address"]);
    }
    expect(asked).toBe(0);
  });

  it("[TC-PDHOST-118] an answer has a size and a time limit", async () => {
    expect((await reads(() => new Response("x".repeat(VENDOR_ANSWER_MAX)))).length).toBe(VENDOR_ANSWER_MAX);
    let given = 0;
    const endless = (): Response => new Response(new ReadableStream({ pull: (control) => { given += 1; control.enqueue(new Uint8Array(64 * 1024)); } }));
    expect(await reads(endless)).toBe("AI_CLI_NOT_VERIFIED answer-too-large");
    expect(given).toBeLessThan(50);
    expect(await reads(() => new Promise<Response>(() => {}), AT.manifest, 20)).toBe("AI_CLI_SOURCE_UNREACHABLE -");
    expect(await reads(() => { throw new TypeError("connect refused"); })).toBe("AI_CLI_SOURCE_UNREACHABLE -");
    expect(await reads(() => new Response("oops", { status: 500 }))).toBe("AI_CLI_SOURCE_UNREACHABLE -");
    expect(await reads(() => new Response("no", { status: 404 }))).toBe("none");
  });
});

describe("the OpenPGP check", () => {
  const manifest = realAnswers().get(AT.manifest)!;
  const armored = realAnswers().get(AT.signature)!.toString("latin1");
  const bytes = (): Buffer => Buffer.from(armored.split("\n\n")[1]!.split("\n").filter((line) => !/^[=-]/.test(line)).join(""), "base64");
  const again = (body: Buffer): string => `-----BEGIN PGP SIGNATURE-----\n\n${body.toString("base64").replace(/.{64}/g, "$&\n").trimEnd()}\n-----END PGP SIGNATURE-----\n`;

  it("[TC-PDHOST-118] takes the real signature, and none with a byte of its signed part changed", () => {
    expect(signedBy(CLAUDE_CODE_KEY, manifest, armored)).toBe(true);
    expect(signedBy(CLAUDE_CODE_KEY, manifest, again(bytes()))).toBe(true);
    // Its head (3 bytes), then version, type, algorithm, hash and the hashed part: 6 bytes and 29.
    for (let at = 3; at < 3 + 6 + 29; at += 1) {
      const changed = bytes();
      changed[at]! ^= 1;
      expect([at, signedBy(CLAUDE_CODE_KEY, manifest, again(changed))]).toEqual([at, false]);
    }
  });

  it("[TC-PDHOST-118] a signature that counts says nothing but when and by whom, and is one of a file", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = publicKey.export({ format: "jwk" });
    const short = (value: number): Buffer => Buffer.from([value >> 8, value & 0xff]);
    const integer = (bytes: Buffer): Buffer => { const bits = bytes.length * 8 - Math.clz32(bytes[0]!) + 24; return Buffer.concat([short(bits), bytes]); };
    const packet = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([0x80 | (tag << 2) | 1]), short(body.length), body]);
    const armor = (what: string, body: Buffer): string => `-----BEGIN PGP ${what}-----\n\n${body.toString("base64")}\n-----END PGP ${what}-----\n`;
    const material = Buffer.concat([Buffer.from([4, 0, 0, 0, 1, 1]), integer(Buffer.from(jwk.n!, "base64url")), integer(Buffer.from(jwk.e!, "base64url"))]);
    const fingerprint = createHash("sha1").update(Buffer.concat([Buffer.from([0x99]), short(material.length), material])).digest("hex");
    const key = { armored: armor("PUBLIC KEY BLOCK", packet(6, material)), fingerprint };
    const content = Buffer.from("a file");
    /** A signature that is right in every number, of a type and with subpackets of one's choice. */
    const signature = (type: number, ...subpackets: number[][]): string => {
      const hashed = Buffer.concat(subpackets.map((one) => Buffer.from([one.length, ...one])));
      const head = Buffer.concat([Buffer.from([4, type, 1, 8]), short(hashed.length), hashed]);
      const tail = Buffer.concat([Buffer.from([4, 0xff, 0, 0]), short(head.length)]);
      const value = sign("sha256", Buffer.concat([content, head, tail]), privateKey);
      const at = value.findIndex((byte) => byte !== 0);
      return armor("SIGNATURE", packet(2, Buffer.concat([head, short(0), short(0), integer(value.subarray(at))])));
    };
    const made = [2, 0, 0, 0, 1];
    expect(signedBy(key, content, signature(0, made))).toBe(true);
    // Of a text, alone, and of a key: not of these bytes, whatever its numbers say.
    for (const type of [1, 2, 0x13, 0x18]) expect([type, signedBy(key, content, signature(type, made))]).toEqual([type, false]);
    // That it runs out, that it may not be passed on, a notation, and one marked as critical.
    for (const other of [[3, 0, 0, 0, 1], [4, 0], [20, 0, 0, 0, 0, 0, 0, 0, 0], [0x83, 0, 0, 0, 1]]) expect([other[0], signedBy(key, content, signature(0, made, other))]).toEqual([other[0], false]);
  });

  it("[TC-PDHOST-118] takes no other key under the pinned fingerprint, and nothing that is cut or doubled", () => {
    expect(signedBy({ ...CLAUDE_CODE_KEY, fingerprint: "00".repeat(20) }, manifest, armored)).toBe(false);
    expect(signedBy({ ...CLAUDE_CODE_KEY, armored: CLAUDE_CODE_KEY.armored.replace("mQINB", "mQINC") }, manifest, armored)).toBe(false);
    for (const length of [0, 1, 3, 20, 100, bytes().length - 1]) expect([length, signedBy(CLAUDE_CODE_KEY, manifest, again(bytes().subarray(0, length)))]).toEqual([length, false]);
    expect(signedBy(CLAUDE_CODE_KEY, manifest, again(Buffer.concat([bytes(), bytes()])))).toBe(false);
    expect(signedBy(CLAUDE_CODE_KEY, manifest, `${armored}${armored}`)).toBe(false);
    expect(signedBy(CLAUDE_CODE_KEY, manifest, "")).toBe(false);
  });
});
