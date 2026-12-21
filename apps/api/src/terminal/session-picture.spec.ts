import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { existsSync, mkdirSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { PICTURE_MAX_BYTES } from "@pdmux/core";
import { MemoryCacheStore, RATE_LIMIT_ROUTES } from "@podosoft/podokit-runtime";
import { Elysia } from "elysia";
import type { ApiKeyVerifier } from "../api-key/api-key-verifier";
import { configureServices } from "../app.extensions";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { REQUEST_GUARDS, RESOLVED_SESSIONS, RequestGuardRegistry, ResolvedSessions, ServiceRegistry, type AppContext } from "../core/services";
import { Host } from "../hosts/host.entity";
import type { HostsService } from "../hosts/hosts.service";
import { ProductLogger } from "../logging/product-logger";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { RateLimitIdentity, SessionUsers } from "../rate-limit/rate-limit.identity";
import { CacheRateLimitStorage, RateLimiter } from "../rate-limit/rate-limit.module";
import { actor, shareWorld, who } from "../shares/share-world";
import { SHARES } from "../shares/shares.http";
import { eventually, FakeAgent, HEIC, hostRow, JPEG, jpegOfEndlessExif, png, pngClaiming, pngOf, readStored, WEBP, WEBP_LOSSLESS } from "./session-picture.fixture";
import { hasRoom, hostPicturePath, inspectPicture, pictureName, pictureTime } from "./session-picture";
import { SessionPictureService } from "./session-picture.service";

/**
 * The picture route over the real access decision and share rows (SQLite), the real files service and an agent's own
 * rules on a real folder (`FakeAgent`).
 */

const S1 = "00000000-0000-4000-8000-0000000000b1";
const S2 = "00000000-0000-4000-8000-0000000000b2";
const FOLDER = ".cache/pdmux-images";
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-20T09:30:11.000Z");
const PICTURE = png(40, 30);

const key = (id: string, tier: "read" | "write", activeOrganizationId?: string): AuthSession => ({
  ...who(id, activeOrganizationId ? { activeOrganizationId } : {}), apiKey: { keyId: `${id}-${tier}`, tier },
}) as unknown as AuthSession;
const SESSIONS: Record<string, AuthSession> = {
  owner: who("owner") as unknown as AuthSession,
  member: who("member") as unknown as AuthSession,
  stranger: who("stranger") as unknown as AuthSession,
  colleague: who("member", { activeOrganizationId: "org-1" }) as unknown as AuthSession,
  "read key": key("owner", "read"),
  "write key": key("owner", "write"),
  "member's write key": key("member", "write"),
};

let world: Awaited<ReturnType<typeof shareWorld>>;
let agent: FakeAgent;
let pictures: SessionPictureService;
let app: Elysia;
let stop: () => void;
let now = NOW;
let host = "";
let audited: { action: string; target: Record<string, unknown> }[] = [];
let logged: string[] = [];

beforeEach(async () => {
  world = await shareWorld();
  agent = new FakeAgent();
  now = NOW;
  audited = [];
  logged = [];
  for (const level of ["log", "warn", "error", "debug"] as const) spyOn(ProductLogger.prototype, level).mockImplementation((line: string) => { logged.push(line); });
  const row = async (where: Record<string, unknown>) => {
    const found = await world.db.getRepository(Host).findOne({ where });
    return found ? hostRow(agent, found) : null;
  };
  const hosts = {
    get: async (organizationId: string, id: string) => {
      const found = await row({ organizationId, id });
      if (!found) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      return found;
    },
    getById: async (id: string) => row({ id }),
  } as unknown as HostsService;
  const files = agent.serve(hosts);
  pictures = new SessionPictureService({ files, hosts, registry: agent.registry(), now: () => now });
  stop = pictures.start();
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    dataSource: world.db,
    database: { assertReady: (): void => undefined },
    auth: { requireSession: async (request: Request) => SESSIONS[request.headers.get("x-who") ?? ""] },
    audit: { recordRequest: mock(async (action: string, _request: Request, _session: AuthSession, target: Record<string, unknown>) => { audited.push({ action, target }); }) },
    access: world.access,
    hosts,
    sessionPictures: pictures,
  } as unknown as PdmuxServices);
  services.register(SHARES, world.shares);
  app = new Elysia()
    .onError(({ error, set }) => {
      if (!(error instanceof AppException)) return undefined;
      set.status = error.statusCode;
      return { error: { code: error.code, message: error.message, details: error.details } };
    })
    .use(pdmuxHttpPlugin({ services } as AppContext)) as unknown as Elysia;
  host = await world.host("personal:owner", "owner-box");
  agent.hostIds = [host];
  await world.db.getRepository(Host).update({ id: host }, { lastHeartbeat: { sessions: [S1, S2].map((sessionId) => ({ name: sessionId, sessionId, backend: "native" })) } as never });
});
afterEach(async () => {
  stop();
  mock.restore();
  agent.close();
  await world.close();
});

interface Sent { session?: string; body?: BodyInit; headers?: Record<string, string>; query?: string; signal?: AbortSignal; to?: string }
type Answer = { status: number; code?: string; json: { path: string; width: number; height: number; bytes: number }; text: string };

async function send(as: string, sent: Sent = {}): Promise<Answer> {
  const query = sent.query ?? `backend=native&sessionId=${sent.session ?? S1}`;
  const response = await app.handle(new Request(`http://localhost/terminal/${sent.to ?? host}/sessions/picture?${query}`, {
    method: "POST", headers: { "x-who": as, ...sent.headers }, body: sent.body ?? new Uint8Array(PICTURE), signal: sent.signal, duplex: "half",
  } as RequestInit));
  const text = await response.text();
  const json = JSON.parse(text) as Answer["json"] & { error?: { code?: string } };
  return { status: response.status, code: json.error?.code, json, text };
}

const share = async (level: "view" | "operate", session?: string): Promise<void> => void (await world.shares.create(SESSIONS.owner!, actor("owner"), {
  ...(session ? { resourceType: "session" as const, hostId: host, sessionKey: session } : { resourceType: "host" as const, hostId: host }), teamId: "t1", level, confirmOperate: true,
}));
const stored = (): string[] => (existsSync(agent.path(FOLDER)) ? readdirSync(agent.path(FOLDER)).sort() : []);
/** A file that is there before the upload, `age` old by its name. */
function put(age: number, options: { random?: string; size?: number; name?: string } = {}): string {
  mkdirSync(agent.path(FOLDER), { recursive: true });
  const name = options.name ?? pictureName("png", now - age, options.random ?? "0000000a");
  writeFileSync(agent.path(FOLDER, name), "old");
  if (options.size !== undefined) truncateSync(agent.path(FOLDER, name), options.size);
  return name;
}

describe("who puts a picture into a session", () => {
  const cases: [string, string, () => Promise<unknown>, Sent, number, string | null][] = [
    ["the host's owner", "owner", async () => undefined, {}, 200, null],
    ["a person the host is shared with to operate", "member", () => share("operate"), {}, 200, null],
    ["a person with that one session to operate", "member", () => share("operate", S1), {}, 200, null],
    ["the owner's key of the write tier", "write key", async () => undefined, {}, 200, null],
    ["the owner, for a tmux session", "owner", async () => undefined, { query: "backend=tmux&tmuxId=%243" }, 200, null],
    ["a person with another session of the host", "member", () => share("operate", S2), {}, 404, "HOST_NOT_FOUND"],
    ["a person with one session, for a tmux session", "member", () => share("operate", S1), { query: "backend=tmux&tmuxId=%243" }, 404, "HOST_NOT_FOUND"],
    ["a person the host is shared with to view", "member", () => share("view"), {}, 403, "SHARE_LEVEL_TOO_LOW"],
    ["a person with that session to view", "member", () => share("view", S1), {}, 403, "SHARE_LEVEL_TOO_LOW"],
    ["a person nothing is shared with", "stranger", () => share("operate"), {}, 404, "HOST_NOT_FOUND"],
    ["a person who acts in an organization the host is not in", "colleague", async () => undefined, {}, 404, "HOST_NOT_FOUND"],
    ["the owner's key of the read tier", "read key", async () => undefined, {}, 403, "API_KEY_FORBIDDEN"],
    ["a key of a person it is shared with", "member's write key", () => share("operate"), {}, 404, "HOST_NOT_FOUND"],
    ["the owner, with no session named", "owner", async () => undefined, { query: "backend=native" }, 400, "VALIDATION_ERROR"],
    ["the owner of a disabled host", "owner", async () => world.db.getRepository(Host).update({ id: host }, { enabled: false }), {}, 409, "HOST_DISABLED"],
    ["the owner of a host that is away", "owner", async () => { agent.online = false; }, {}, 409, "HOST_OFFLINE"],
    ["the owner of a host with an old agent", "owner", async () => { agent.capabilities = ["files"]; }, {}, 409, "PICTURE_AGENT_TOO_OLD"],
  ];
  it.each(cases)("[TC-PDTERM-293] %s", async (_name, as, prepare, sent, status, code) => {
    await prepare();
    let read = 0;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { read += 1; controller.enqueue(new Uint8Array(PICTURE)); controller.close(); } }, { highWaterMark: 0 });
    const answer = await send(as, { ...sent, body });
    expect([answer.status, answer.code ?? null]).toEqual([status, code]);
    if (status === 200) {
      expect(readStored(answer.json.path).bytes.equals(PICTURE)).toBe(true);
      return;
    }
    // Refused before the body is read, and before a frame goes to the host.
    expect({ frames: agent.frames, read, audited }).toEqual({ frames: [], read: 0, audited: [] });
  });

  it("[TC-PDTERM-293] a picture through a share is filed in the owner's scope and its record names the team", async () => {
    await share("operate", S1);
    expect((await send("member")).status).toBe(200);
    expect(audited).toEqual([{
      action: "terminal.picture",
      target: { type: "host", id: host, metadata: { backend: "native", sessionId: S1, tmuxId: undefined, type: "png", bytes: PICTURE.length, via: { teamId: "t1", level: "operate", homeScope: "personal:owner" } } },
    }]);
  });
});

describe("what is taken, and what it is called", () => {
  it("[TC-PDTERM-294] stores a PNG, a JPEG and a WebP byte for byte under a name of the server's, private to the account", async () => {
    const pictures: [Buffer, string, number, number][] = [[PICTURE, "png", 40, 30], [JPEG, "jpg", 640, 480], [WEBP, "webp", 1, 1], [WEBP_LOSSLESS, "webp", 1, 1]];
    for (const [bytes, extension, width, height] of pictures) {
      const { status, json } = await send("owner", { body: new Uint8Array(bytes) });
      expect([status, json]).toEqual([200, { path: json.path, width, height, bytes: bytes.length }]);
      expect(json.path).toMatch(new RegExp(`^${agent.home}/\\.cache/pdmux-images/20261220-093011-[0-9a-f]{8}\\.${extension}$`));
      const file = readStored(json.path);
      expect([file.bytes.equals(bytes), file.mode]).toEqual([true, 0o600]);
    }
    expect(stored()).toHaveLength(4);
  });

  it("[TC-PDTERM-294] a name, a folder and a type in the request change nothing and are written nowhere", async () => {
    const { json, text } = await send("owner", {
      query: `backend=native&sessionId=${S1}&name=..%2Fsecret-plan.heic&path=%2Ftmp%2Fsecret-plan&folder=secret-plan`,
      headers: { "content-type": "image/heic", "content-disposition": 'attachment; filename="secret-plan.heic"', "x-file-name": "secret-plan.heic" },
    });
    expect(json.path).toMatch(/\/\.cache\/pdmux-images\/20261220-093011-[0-9a-f]{8}\.png$/);
    expect(JSON.stringify([text, audited, logged, agent.frames, stored()])).not.toContain("secret-plan");
  });

  const other: [string, Uint8Array][] = [
    ["a HEIC photo, also when it is called .png", HEIC],
    ["an SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')],
    ["HTML", Buffer.from("<!doctype html><script>1</script>")],
    ["nothing", new Uint8Array()],
    ["a PNG cut off in its header", PICTURE.subarray(0, 20)],
    ["a JPEG cut off before its size", JPEG.subarray(0, 100)],
    ["a WebP shorter than it says", WEBP.subarray(0, 36)],
    ["a WebP cut off in its header", WEBP.subarray(0, 14)],
    ["a PNG with no width", pngClaiming(0, 30)],
  ];
  it.each(other)("[TC-PDTERM-294] refuses %s, whatever its type says, and writes nothing", async (_name, body) => {
    const answer = await send("owner", { body: new Uint8Array(body), headers: { "content-type": "image/png" }, query: `backend=native&sessionId=${S1}&name=shot.png` });
    expect([answer.status, answer.code, agent.frames]).toEqual([415, "PICTURE_TYPE_UNSUPPORTED", []]);
  });

  it("[TC-PDTERM-294] takes a header of exactly 100 million pixels and refuses one above it", async () => {
    expect((await send("owner", { body: new Uint8Array(pngClaiming(10_000, 10_000)) })).status).toBe(200);
    agent.frames.length = 0;
    for (const [width, height] of [[10_001, 10_000], [60_000, 60_000]] as const) {
      const answer = await send("owner", { body: new Uint8Array(pngClaiming(width, height)) });
      expect([answer.status, answer.code, agent.frames]).toEqual([422, "PICTURE_TOO_MANY_PIXELS", []]);
    }
  });

  it("[TC-PDTERM-294] takes exactly 10 MiB, in slices of 1 MiB", async () => {
    const bytes = pngOf(PICTURE_MAX_BYTES);
    const { status, json } = await send("owner", { body: new Uint8Array(bytes) });
    expect([status, json.bytes, agent.asked("write").length]).toEqual([200, PICTURE_MAX_BYTES, 10]);
    expect(readStored(json.path).bytes.equals(bytes)).toBe(true);
  });

  it("[TC-PDTERM-294] refuses one byte more by its stated length, and an endless body while it reads it", async () => {
    const declared = await send("owner", { body: new Uint8Array(PICTURE), headers: { "content-length": String(PICTURE_MAX_BYTES + 1) } });
    expect([declared.status, declared.code, agent.frames]).toEqual([413, "PICTURE_TOO_LARGE", []]);
    const exact = await send("owner", { body: new Uint8Array(pngOf(PICTURE_MAX_BYTES + 1)) });
    expect([exact.status, exact.code]).toEqual([413, "PICTURE_TOO_LARGE"]);
    const piece = 256 * 1024;
    let given = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { given += piece; controller.enqueue(new Uint8Array(piece)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const streamed = await send("owner", { body: endless });
    expect([streamed.status, streamed.code, cancelled, agent.frames]).toEqual([413, "PICTURE_TOO_LARGE", true, []]);
    expect(given).toBeLessThanOrEqual(PICTURE_MAX_BYTES + 2 * piece);
  });

  it("[TC-PDTERM-294] a picture made to keep its reader busy does not hold the process up", () => {
    // 1.3 million chunks of no length behind a whole first one.
    const long = Buffer.concat([WEBP, Buffer.alloc(PICTURE_MAX_BYTES - WEBP.length, Buffer.from("JUNK\0\0\0\0", "latin1"))]);
    long.writeUInt32LE(long.length - 8, 4);
    const cases = [[long, { type: "webp", width: 1, height: 1 }], [jpegOfEndlessExif(), { type: "jpeg", width: 640, height: 480 }]] as const;
    for (const [bytes, found] of cases) {
      // The quickest of five: a busy machine makes one of them slow, and the walk through all of it makes each slow.
      const took = Array.from({ length: 5 }, () => {
        const began = performance.now();
        expect(inspectPicture(bytes)).toMatchObject(found);
        return performance.now() - began;
      });
      expect([found.type, Math.min(...took) < 20]).toEqual([found.type, true]);
    }
  });

  it("[TC-PDTERM-294] finds a JPEG's size behind its metadata, fillers and stray bytes, and not behind the picture itself", () => {
    const [start, rest] = [JPEG.subarray(0, 2), JPEG.subarray(2)];
    const segment = (marker: number, length: number): Buffer => {
      const out = Buffer.alloc(length + 2, 0xc0);
      out.writeUInt16BE(0xff00 + marker, 0);
      out.writeUInt16BE(length, 2);
      return out;
    };
    const padded = Buffer.concat([start, segment(0xe1, 60_000), Buffer.from([0xff, 0xff]), segment(0xe2, 2), Buffer.from([0, 7]), segment(0xc4, 30), rest]);
    expect(inspectPicture(padded)).toMatchObject({ type: "jpeg", width: 640, height: 480 });
    expect(() => inspectPicture(Buffer.concat([start, segment(0xda, 8), rest]))).toThrow("Only a PNG, JPEG or WebP");
    expect(() => inspectPicture(Buffer.concat([start, ...Array.from({ length: 20 }, () => segment(0xe1, 60_000)), rest]))).toThrow("Only a PNG, JPEG or WebP");
  });

  const homes: [string, string][] = [
    ["is relative", "home/owner"], ["is empty", ""], ["holds a line feed", "/home/owner\nrm -rf ~"], ["holds an escape", "/home/\u001b[200~owner"],
    ["holds a C1 control", "/home/\u009bowner"], ["holds a line separator", "/home/\u2028owner"], ["names another folder", "/home/owner/../root"], ["holds half a character", "/home/\ud83d"],
  ];
  it.each(homes)("[TC-PDTERM-294] gives no path on and writes no byte when the home the host says %s", async (_name, home) => {
    agent.saidHome = home;
    const answer = await send("owner");
    expect([answer.status, answer.code]).toEqual([502, home === "" ? "PICTURE_WRITE_FAILED" : "PICTURE_PATH_INVALID"]);
    expect([agent.asked("write"), stored()]).toEqual([[], []]);
    if (home !== "") expect(answer.text).not.toContain("owner");
  });

  it("[TC-PDTERM-294] a path is written the way its host writes one", () => {
    expect(hostPicturePath("/", "a.png")).toBe("/.cache/pdmux-images/a.png");
    expect(hostPicturePath("/home/Zoë 山田/", "a.png")).toBe("/home/Zoë 山田/.cache/pdmux-images/a.png");
    expect(hostPicturePath("C:\\Users\\me", "a.png")).toBe("C:\\Users\\me\\.cache\\pdmux-images\\a.png");
    expect(hostPicturePath("C:\\Users\\..\\me", "a.png")).toBeNull();
    expect(hostPicturePath("\\\\server\\share", "a.png")).toBeNull();
    expect(hostPicturePath(`/${"a".repeat(4096)}`, "a.png")).toBeNull();
  });
});

describe("a picture that does not arrive", () => {
  const big = pngOf(2.5 * 1024 * 1024);
  const nothingLeft = (): Promise<void> => eventually(() => agent.asked("discard").length > 0 && stored().length === 0);

  it("[TC-PDTERM-295] an upload the host fails in the middle leaves no file, not even a part, and says so in the server's own words", async () => {
    let slices = 0;
    agent.before = (frame) => (frame.type === "fsTransfer" && frame.transfer.action === "write" && (slices += 1) === 3 ? "FILES_TRANSFER_IO\u001b[2J /home/owner/secret" : undefined);
    const answer = await send("owner", { body: new Uint8Array(big) });
    expect([answer.status, answer.code]).toEqual([502, "PICTURE_WRITE_FAILED"]);
    expect(answer.text).not.toContain("secret");
    await nothingLeft();
    expect([slices, audited]).toEqual([3, []]);
  });

  it("[TC-PDTERM-295] nothing has the final name before every byte is there", async () => {
    const seen: string[][] = [];
    agent.before = (frame) => { if (frame.type === "fsTransfer" && ["write", "commit"].includes(frame.transfer.action)) seen.push(stored().filter((name) => pictureTime(name) !== null)); };
    expect((await send("owner", { body: new Uint8Array(big) })).status).toBe(200);
    expect(seen).toEqual([[], [], [], []]);
  });

  it("[TC-PDTERM-295] a person who leaves in the middle: the slice that was on its way is waited for, then all of it goes", async () => {
    const left = new AbortController();
    let late: () => void = () => undefined;
    agent.before = async (frame) => {
      if (frame.type !== "fsTransfer" || frame.transfer.action !== "write") return;
      left.abort();
      await new Promise<void>((resolve) => { late = resolve; });
    };
    await send("owner", { body: new Uint8Array(PICTURE), signal: left.signal }).catch(() => undefined);
    await Bun.sleep(20);
    expect(agent.asked("discard")).toEqual([]);
    late();
    await nothingLeft();
    expect([agent.asked("commit"), audited]).toEqual([[], []]);
  });

  it("[TC-PDTERM-295] a person who leaves while the file gets its name: the file goes too", async () => {
    const left = new AbortController();
    agent.before = (frame) => { if (frame.type === "fsTransfer" && frame.transfer.action === "commit") left.abort(); };
    await send("owner", { signal: left.signal }).catch(() => undefined);
    await eventually(() => agent.asked("fsDelete").length === 1 && stored().length === 0);
    expect(audited).toEqual([]);
  });

  it("[TC-PDTERM-295] an agent that stored the file and went away before it said so: the file goes when the agent is back", async () => {
    const left = new AbortController();
    agent.before = (frame) => {
      if (frame.type !== "fsTransfer" || frame.transfer.action !== "commit") return;
      agent.online = false;
      setTimeout(() => left.abort(), 5);
      return "lost";
    };
    await send("owner", { signal: left.signal }).catch(() => undefined);
    expect(stored()).toHaveLength(1);
    agent.connect(host);
    await nothingLeft();
  });

  it("[TC-PDTERM-295] a file of somebody else's under that very name is neither replaced nor removed", async () => {
    let theirs = "";
    agent.before = (frame) => {
      if (frame.type !== "fsTransfer" || frame.transfer.action !== "commit" || theirs) return;
      theirs = agent.path(frame.transfer.path);
      writeFileSync(theirs, "theirs");
    };
    expect((await send("owner")).code).toBe("PICTURE_WRITE_FAILED");
    await eventually(() => agent.asked("discard").length === 1);
    await Bun.sleep(20);
    expect([readStored(theirs).bytes.toString(), stored().length, agent.asked("fsDelete")]).toEqual(["theirs", 1, []]);
  });

  it.each([[".cache"], [FOLDER]])("[TC-PDTERM-295] a symbolic link at %s is refused with its own code, and nothing is stored behind it", async (link) => {
    mkdirSync(agent.path("elsewhere"));
    if (link === FOLDER) mkdirSync(agent.path(".cache"));
    symlinkSync(agent.path("elsewhere"), agent.path(link));
    const answer = await send("owner");
    expect([answer.status, answer.code, readdirSync(agent.path("elsewhere")), agent.asked("write")]).toEqual([409, "PICTURE_FOLDER_LINK", [], []]);
  });

  it("[TC-PDTERM-295] the picture's content and its path are in no record, no log line and no error", async () => {
    const secret = png(40, 30, Buffer.from("Comment\0the launch code is 4711"));
    agent.before = (frame) => (frame.type === "fsTransfer" && frame.transfer.action === "commit" && agent.asked("commit").length === 1 ? "FILES_TRANSFER_IO" : undefined);
    const failed = await send("owner", { body: new Uint8Array(secret) });
    const taken = await send("owner", { body: new Uint8Array(secret) });
    expect([failed.status, taken.status, audited.length]).toEqual([502, 200, 1]);
    expect(logged.length).toBeGreaterThan(0);
    const written = JSON.stringify([failed.text, audited, logged]);
    for (const part of ["launch code", secret.toString("base64").slice(0, 40), taken.json.path, "pdmux-images"]) expect(written).not.toContain(part);
  });

  it("[TC-PDTERM-295] a fifth picture at the same time is told to wait, and has its turn when one is done", async () => {
    let open: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { open = resolve; });
    agent.before = () => held;
    const four = [1, 2, 3, 4].map(() => send("owner"));
    await eventually(() => agent.frames.length === 1);
    const fifth = await send("owner");
    expect([fifth.status, fifth.code, agent.frames.length]).toEqual([429, "PICTURE_BUSY", 1]);
    open();
    expect((await Promise.all(four)).map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
    expect((await send("owner", { body: "no picture" })).status).toBe(415);
    expect((await send("owner")).status).toBe(200);
  });

  it("[TC-PDTERM-295] a person has 30 pictures a minute over all their logins and hosts, apart from every other request", async () => {
    const services = new ServiceRegistry();
    services.register(RESOLVED_SESSIONS, new ResolvedSessions());
    services.register(REQUEST_GUARDS, new RequestGuardRegistry());
    const users = new SessionUsers();
    const secret = "session-picture-budget-test-secret-32-characters";
    const limiter = new RateLimiter(
      { keyPrefix: "pdmux:test:picture", ttlSeconds: 60, limit: 300, authTtlSeconds: 60, authLimit: 20, runtimeLimit: 1000, storageTimeoutMs: 1000, unavailableRetryAfterSeconds: 1 },
      new RateLimitIdentity({ isValid: () => false } as unknown as ApiKeyVerifier, services, secret, users),
      new CacheRateLimitStorage(new MemoryCacheStore()),
    );
    services.register(RATE_LIMIT_ROUTES, limiter.routes);
    configureServices(services);
    for (const [token, userId] of [["laptop", "user-1"], ["phone", "user-1"], ["other", "user-2"]] as const) users.remember(token, userId, new Date(Date.now() + 3_600_000));
    const ask = async (token: string, path: string): Promise<string> => {
      const signature = new Bun.CryptoHasher("sha256", secret).update(token).digest("base64");
      const request = new Request(`http://localhost${path}`, { method: "POST", headers: { authorization: `Bearer ${token}.${signature}` } });
      return limiter.enforce({ request, clientAddress: "203.0.113.7", setHeader: () => undefined }).then(() => "taken", (error: unknown) => (error as AppException).code);
    };
    for (let count = 0; count < 30; count += 1) expect(await ask(count % 2 ? "laptop" : "phone", `/terminal/host-${count % 3}/sessions/picture`)).toBe("taken");
    expect(await ask("laptop", "/terminal/host-9/sessions/picture")).toBe("RATE_LIMIT_EXCEEDED");
    expect(await ask("laptop", "/terminal/host-9/sessions/send")).toBe("taken");
    expect(await ask("other", "/terminal/host-9/sessions/picture")).toBe("taken");
  });
});

describe("the pictures that go", () => {
  const strangers = [
    "20261101-000000-0000000a.gif", "20261101-000000-0000000A.png", "20261101-000000-0000000a.png.bak", "x20261101-000000-0000000a.png",
    "20261101-000000-000000a.png", "20261131-000000-0000000a.png", "20261101-250000-0000000a.png", "20261101-0000000a.png", "notes.png", ".pdmux-transfer-a.part",
  ];

  /** Everything old in the folder that is not ours, a link and a folder under our form of name among it. */
  function others(): string[] {
    for (const name of strangers) put(0, { name });
    writeFileSync(agent.path("kept.png"), "kept");
    symlinkSync(agent.path("kept.png"), agent.path(FOLDER, "20261101-000000-0000000b.png"));
    mkdirSync(agent.path(FOLDER, "20261101-000000-0000000c.png"));
    return stored();
  }

  it("[TC-PDTERM-296] an upload removes our pictures of over 7 days; younger ones, other names, links and folders stay", async () => {
    const kept = others();
    const young = put(7 * DAY);
    const old = [put(7 * DAY + 1000), put(40 * DAY)];
    const { json } = await send("owner");
    await eventually(() => !old.some((name) => stored().includes(name)));
    expect(stored()).toEqual([...kept, young, json.path.split("/").at(-1)!].sort());
    expect(existsSync(agent.path("kept.png"))).toBe(true);
    expect(agent.asked("fsDelete").map((frame) => frame.type === "fsDelete" && [frame.path, frame.recursive])).toEqual([[`${FOLDER}/${old[1]}`, false], [`${FOLDER}/${old[0]}`, false]]);
  });

  it("[TC-PDTERM-296] a cleaning that fails, or never answers, does not fail the upload", async () => {
    for (let index = 0; index < 6; index += 1) put(8 * DAY, { random: `0000000${index}` });
    agent.before = (frame) => (frame.type === "fsDelete" ? "unlinkat: permission denied" : undefined);
    expect((await send("owner")).status).toBe(200);
    await eventually(() => agent.asked("fsDelete").length === 3);
    agent.before = (frame) => (frame.type === "fsDelete" ? "lost" : undefined);
    expect((await send("owner")).status).toBe(200);
  });

  it("[TC-PDTERM-296] a connecting host is cleaned once a day, and so is one that stays connected", async () => {
    others();
    const first = put(8 * DAY);
    agent.connect(host);
    agent.connect(host);
    await eventually(() => !stored().includes(first));
    const second = put(8 * DAY, { random: "0000000d" });
    const before = agent.frames.length;
    agent.connect(host);
    await Bun.sleep(20);
    expect([agent.frames.length, stored().includes(second)]).toEqual([before, true]);
    now += DAY;
    // What the hourly timer runs.
    (pictures as unknown as { sweep(): void }).sweep();
    await eventually(() => !stored().includes(second));
    expect(existsSync(agent.path("kept.png"))).toBe(true);
  });

  it("[TC-PDTERM-296] a host whose first cleaning failed is asked again; a disabled one and one with no folder are left alone", async () => {
    agent.before = (frame) => (frame.type === "fsTransfer" ? "FILES_TRANSFER_IO" : undefined);
    const old = put(8 * DAY);
    agent.connect(host);
    await eventually(() => agent.asked("stat").length === 1);
    await Bun.sleep(10);
    agent.before = () => undefined;
    agent.connect(host);
    await eventually(() => !stored().includes(old));

    const later = put(8 * DAY, { random: "0000000d" });
    now += DAY;
    await world.db.getRepository(Host).update({ id: host }, { enabled: false });
    const before = agent.frames.length;
    agent.connect(host);
    await Bun.sleep(20);
    expect([agent.frames.length, stored()]).toEqual([before, [later]]);

    const bare = new FakeAgent();
    const empty = new SessionPictureService({ files: bare.serve({ get: async () => hostRow(bare, { id: host, organizationId: "o", enabled: true }) } as unknown as HostsService), registry: bare.registry(), hosts: { get: async () => null, getById: async () => hostRow(bare, { id: host, organizationId: "o", enabled: true }) } as never });
    const end = empty.start();
    bare.connect(host);
    await eventually(() => bare.asked("stat").length === 1);
    await Bun.sleep(10);
    expect([bare.frames.length, readdirSync(bare.home)]).toEqual([1, []]);
    end();
    bare.close();
  });

  it("[TC-PDTERM-296] a folder that is a link is not cleaned: what stands behind it is not ours", async () => {
    mkdirSync(agent.path("album"));
    mkdirSync(agent.path(".cache"));
    writeFileSync(agent.path("album", "20261101-000000-0000000a.png"), "theirs");
    symlinkSync(agent.path("album"), agent.path(FOLDER));
    agent.connect(host);
    await eventually(() => agent.asked("stat").length === 1);
    await Bun.sleep(20);
    expect([agent.asked("fsList"), agent.asked("fsDelete"), readdirSync(agent.path("album"))]).toEqual([[], [], ["20261101-000000-0000000a.png"]]);
  });

  it("[TC-PDTERM-296] a full folder loses its day-old pictures, the oldest first and no more than it needs", async () => {
    const fresh = Array.from({ length: 197 }, (_unused, index) => put(1000 * index, { random: index.toString(16).padStart(8, "0") }));
    const spare = [put(3 * DAY), put(2 * DAY), put(DAY + 1000)];
    const { status, json } = await send("owner");
    expect(status).toBe(200);
    expect(stored()).toEqual([...fresh, spare[1]!, spare[2]!, json.path.split("/").at(-1)!].sort());
  });

  it("[TC-PDTERM-296] a folder of 200 pictures from the last day refuses the next, and other files do not count", async () => {
    others();
    for (let index = 0; index < 199; index += 1) put(1000 * index, { random: index.toString(16).padStart(8, "0") });
    // One place is left for two pictures that come together.
    const two = await Promise.all([send("owner"), send("owner")]);
    expect(two.map((answer) => [answer.status, answer.code])).toEqual([[200, undefined], [409, "PICTURE_FOLDER_FULL"]]);
    expect([agent.asked("write").length, agent.asked("fsDelete")]).toEqual([1, []]);
  });

  it("[TC-PDTERM-296] 500 MiB fill it as well", async () => {
    const almost = put(0, { size: 500 * 1024 * 1024 - PICTURE.length });
    expect((await send("owner")).status).toBe(200);
    expect((await send("owner")).code).toBe("PICTURE_FOLDER_FULL");
    expect(stored()).toContain(almost);
    expect(hasRoom([{ name: "a", time: 0, bytes: 500 * 1024 * 1024 }], 1)).toBe(false);
  });

  it("[TC-PDTERM-296] a name is read back as the time it was made from, and only a real time is one", () => {
    expect(pictureTime(pictureName("webp", NOW + 999))).toBe(NOW);
    for (const name of strangers) expect([name, pictureTime(name)]).toEqual([name, null]);
  });
});
