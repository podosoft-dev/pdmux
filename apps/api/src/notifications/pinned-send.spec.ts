import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http, { type RequestOptions } from "node:http";
import { createServer, type AddressInfo, type LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEgressSender, type AddressResolver } from "../http-connections/http-egress";
import { TARGET_CHANNELS, type Outgoing, type TargetChannel, type TargetSettings } from "../notify/notify-channels";
import type { NotifyService } from "../notify/notify-service";
import { operatorWebhook } from "./operator-webhook";
import { fetchOutside, sendOnlyOutside, type Connect } from "./target-egress";

/** What a notification connects to, and what arrives there: PodoKit's own channels against a server that hears them. */

const PUBLIC = "93.184.216.34";
/** A name's answer at the time it was checked. The system says something else about `localhost`. */
const answersPublic: AddressResolver = async () => [{ address: PUBLIC, family: 4 }];

interface Heard { method: string; path: string; headers: Record<string, string>; body: string }
let heard: Heard[] = [];
let inside: ReturnType<typeof Bun.serve>;
let closed = 0;

beforeAll(() => {
  inside = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname: path } = new URL(request.url);
      heard.push({ method: request.method, path, headers: request.headers.toJSON(), body: await request.text() });
      if (path === "/slow") {
        request.signal.addEventListener("abort", () => { closed += 1; });
        await Bun.sleep(5_000);
      }
      if (path === "/moved") return new Response(null, { status: 302, headers: { location: "/elsewhere" } });
      if (path === "/300") return new Response(null, { status: 300 });
      if (path === "/empty") return new Response(null, { status: 204 });
      if (path === "/refused") return Response.json({ error: "topic is reserved" }, { status: 403 });
      return new Response("ok");
    },
  });
});
afterAll(async () => { await inside.stop(true); });

const original = globalThis.fetch;
const privateHosts = process.env.NOTIFY_PRIVATE_HOSTS;
beforeEach(() => { heard = []; closed = 0; });
afterEach(() => {
  globalThis.fetch = original;
  setSystemTime();
  if (privateHosts === undefined) delete process.env.NOTIFY_PRIVATE_HOSTS;
  else process.env.NOTIFY_PRIVATE_HOSTS = privateHosts;
});

/** Keeps the addresses a request was given, and delivers it to the server of this file. */
function watched(): { connect: Connect; given: string[][] } {
  const given: string[][] = [];
  const local = createEgressSender(async () => [{ address: "127.0.0.1", family: 4 }]);
  return {
    given,
    connect: (addresses) => {
      given.push(addresses.map(({ address }) => address));
      return (request) => {
        const url = new URL(request.url);
        url.hostname = "server.invalid";
        return local({ ...request, url, allowPrivate: true });
      };
    },
  };
}

function channelsOf(channels: Record<string, TargetChannel>, resolve?: AddressResolver, connect?: Connect, env: NodeJS.ProcessEnv = {}): Record<string, TargetChannel> {
  const service = { channels } as unknown as NotifyService;
  sendOnlyOutside(service, env, resolve, connect);
  return service["channels"] as Record<string, TargetChannel>;
}

const outgoing: Outgoing = {
  deliveryId: "d-1", event: "workflow.notify", severity: "warning", title: "Build 🚧", message: "It failed 🚧",
  links: [{ label: "Open run", url: "https://app.example.com/runs/1" }], locale: null,
};
const settingsAt = (origin: string): Record<string, TargetSettings> => ({
  slack: { webhookUrl: `${origin}/slack?a=1` },
  discord: { webhookUrl: `${origin}/empty` },
  teams: { webhookUrl: `${origin}/teams` },
  ntfy: { server: `${origin}/ntfy`, topic: "ops", token: "tk_test" },
  webhook: { url: `${origin}/webhook`, signingSecret: "signing-secret" },
});
const NAMES = ["slack", "discord", "teams", "ntfy", "webhook"] as const;
const soon = (): AbortSignal => AbortSignal.timeout(1_500);
const failure = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => "sent", (error: unknown) => error);

/** A channel after its own check: it sends to the URL as it is, so the name is looked up once more. */
const bare: TargetChannel = {
  ...TARGET_CHANNELS.webhook,
  send: async (_outgoing, settings, signal) => { await fetch(settings.url ?? "", { method: "POST", body: "{}", signal, redirect: "error" }); },
};

describe("a notification is sent to the address that was checked", () => {
  it("[TC-PDMCP-587] although the name answers an address inside the network a moment later", async () => {
    const url = `http://localhost:${inside.port}/in`;
    // `localhost` really leads to the server: a send that looks the name up again is heard.
    await bare.send(outgoing, { url }, soon());
    expect(heard.splice(0)).toHaveLength(1);

    const given: string[][] = [];
    const connect: Connect = (addresses) => async () => {
      given.push(addresses.map(({ address }) => address));
      return { status: 200, headers: {}, body: Buffer.from("ok"), truncated: false, address: PUBLIC };
    };
    const { webhook } = channelsOf({ webhook: bare }, answersPublic, connect);
    await webhook?.send(outgoing, { url }, soon());
    const config = { webhook: { enabled: true, url } } as Parameters<ReturnType<typeof operatorWebhook>["send"]>[2];
    await operatorWebhook({}, answersPublic, connect).send({ title: "Disk", message: "Full", priority: 0 } as never, soon(), config);
    expect(given).toEqual([[PUBLIC], [PUBLIC]]);
    expect(heard).toEqual([]);
  });

  it("[TC-PDMCP-587] with the sender the product uses, which gives the socket nothing else", async () => {
    const looked: unknown[] = [];
    const real = http.request.bind(http);
    // Notes what the socket would be given for the name, and leads it to the server of this file.
    const spy = spyOn(http, "request").mockImplementation(((options: RequestOptions, answer: (response: http.IncomingMessage) => void) => {
      (options.lookup as LookupFunction | undefined)?.(String(options.hostname), { all: true }, (_error, addresses) => { looked.push([options.hostname, addresses]); });
      return real({ ...options, hostname: "127.0.0.1", lookup: undefined }, answer);
    }) as typeof http.request);
    try {
      const both: AddressResolver = async () => [{ address: PUBLIC, family: 4 }, { address: "2606:4700:4700::1111", family: 6 }];
      const { webhook } = channelsOf({ webhook: bare }, both);
      await webhook?.send(outgoing, { url: `http://hooks.example.com:${inside.port}/in` }, soon());
      expect(looked).toEqual([["hooks.example.com", [{ address: PUBLIC, family: 4 }, { address: "2606:4700:4700::1111", family: 6 }]]]);
      expect(heard).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("[TC-PDMCP-587] whichever channel it is, and refused when the second answer is the one inside", async () => {
    const { connect, given } = watched();
    const channels = channelsOf({ ...TARGET_CHANNELS }, answersPublic, connect);
    const settings = settingsAt(`http://${PUBLIC}:${inside.port}`);
    for (const name of NAMES) {
      await channels[name]?.send(outgoing, settings[name] ?? {}, soon());
      expect([name, given.splice(0), heard.splice(0).length]).toEqual([name, [[PUBLIC]], 1]);
    }
    let asked = 0;
    const turning: AddressResolver = async () => [{ address: ++asked === 1 ? PUBLIC : "10.0.0.7", family: 4 }];
    const { webhook } = channelsOf({ webhook: bare }, turning, connect);
    expect(await failure(webhook?.send(outgoing, { url: "http://hooks.example.com/in" }, soon()) ?? Promise.resolve())).toMatchObject({ message: expect.stringContaining("NOTIFY_PRIVATE_HOSTS") });
    expect([asked, given, heard]).toEqual([2, [], []]);
  });
});

describe("a notification sent to a checked address", () => {
  it("[TC-PDMCP-588] is what the channel sends by itself, byte for byte", async () => {
    setSystemTime(new Date("2026-12-29T03:00:00Z"));
    const { connect } = watched();
    const channels = channelsOf({ ...TARGET_CHANNELS }, answersPublic, connect);
    const own = settingsAt(`http://127.0.0.1:${inside.port}`);
    const pinned = settingsAt(`http://${PUBLIC}:${inside.port}`);
    // Of the connection, not of the notification.
    const said = ({ headers: { host: _host, connection: _connection, "accept-encoding": _encoding, ...headers }, ...rest }: Heard) => ({ ...rest, headers });
    for (const name of NAMES) {
      process.env.NOTIFY_PRIVATE_HOSTS = "127.0.0.1";
      await TARGET_CHANNELS[name].send(outgoing, own[name] ?? {}, AbortSignal.timeout(1_500));
      delete process.env.NOTIFY_PRIVATE_HOSTS;
      await channels[name]?.send(outgoing, pinned[name] ?? {}, AbortSignal.timeout(1_500));
      const [theirs, ours, ...more] = heard.splice(0).map(said);
      expect(theirs?.headers["user-agent"]).toContain("Bun/");
      expect([name, ours, more]).toEqual([name, theirs, []]);
    }
  });

  it("[TC-PDMCP-588] carries the name and password written in the URL, unless the channel has its own", async () => {
    const { connect } = watched();
    const channels = channelsOf({ ...TARGET_CHANNELS }, answersPublic, connect);
    const at = (host: string): string => `http://us%20er:p%40ss%3A%ED%95%9C@${host}:${inside.port}/in`;
    process.env.NOTIFY_PRIVATE_HOSTS = "127.0.0.1";
    await TARGET_CHANNELS.webhook.send(outgoing, { url: at("127.0.0.1") }, soon());
    await channels.webhook?.send(outgoing, { url: at(PUBLIC) }, soon());
    await channels.ntfy?.send(outgoing, { server: at(PUBLIC), topic: "ops", token: "tk_test" }, soon());
    const [theirs, ours, token] = heard.map(({ headers }) => headers.authorization);
    expect(theirs).toStartWith("Basic ");
    expect([ours, token]).toEqual([theirs, "Bearer tk_test"]);
    heard = [];
    const unreadable = (host: string): string => `http://us%er:50%@${host}:${inside.port}/in`;
    await TARGET_CHANNELS.webhook.send(outgoing, { url: unreadable("127.0.0.1") }, soon());
    await channels.webhook?.send(outgoing, { url: unreadable(PUBLIC) }, soon());
    expect(heard.map(({ headers }) => headers.authorization ?? "none")).toEqual(["none", "none"]);
  });

  it("[TC-PDMCP-588] has arrived once the service says so, although its answer never ends or breaks off", async () => {
    let asked = 0;
    let flooded = 0;
    let floodOver = false;
    // By hand, to stop inside a body: it promises 100 bytes and sends one.
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (data) => {
        asked += 1;
        const path = String(data).split(" ")[1] ?? "";
        socket.write(`HTTP/1.1 ${path.includes("403") ? "403 Forbidden" : "200 OK"}\r\ncontent-type: application/json\r\ncontent-length: ${path.includes("flood") ? 1e12 : 100}\r\n\r\n{`);
        if (path.includes("flood")) {
          const more = (): void => { while (!socket.destroyed && socket.write(Buffer.alloc(16_384, 32))) flooded += 16_384; };
          socket.on("drain", more);
          socket.on("close", () => { floodOver = true; });
          more();
        }
        if (path.includes("broken")) setTimeout(() => socket.destroy(), 30);
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    try {
      const { connect } = watched();
      const { ntfy, webhook } = channelsOf({ ...TARGET_CHANNELS }, answersPublic, connect);
      const at = `http://${PUBLIC}:${(server.address() as AddressInfo).port}`;
      for (const path of ["endless", "broken"]) {
        const started = performance.now();
        expect([path, await failure(webhook?.send(outgoing, { url: `${at}/${path}` }, soon()) ?? Promise.resolve())]).toEqual([path, "sent"]);
        expect(performance.now() - started).toBeLessThan(1_000);
      }
      // A refusal keeps its status, so it is not sent again as a failure of the network would be.
      expect(await failure(ntfy?.send(outgoing, { server: `${at}/broken-403`, topic: "ops" }, soon()) ?? Promise.resolve())).toMatchObject({ message: "HTTP 403", retryable: false });
      // One that never ends is given a moment, for its reason.
      const waited = performance.now();
      expect(await failure(webhook?.send(outgoing, { url: `${at}/endless-403` }, AbortSignal.timeout(4_000)) ?? Promise.resolve())).toMatchObject({ message: "HTTP 403", retryable: false });
      expect(performance.now() - waited).toBeLessThan(3_000);
      expect(await failure(webhook?.send(outgoing, { url: `${at}/flood` }, soon()) ?? Promise.resolve())).toBe("sent");
      for (let turn = 0; turn < 100 && !floodOver; turn += 1) await Bun.sleep(10);
      expect([floodOver, flooded < 50_000_000, asked]).toEqual([true, true, 5]);
    } finally {
      server.close();
    }
  });

  it("[TC-PDMCP-588] follows no redirect, and says what the service answered or the socket said", async () => {
    const { connect } = watched();
    const { ntfy, webhook } = channelsOf({ ...TARGET_CHANNELS }, answersPublic, connect);
    const at = `http://${PUBLIC}:${inside.port}`;
    expect(await failure(webhook?.send(outgoing, { url: `${at}/moved` }, soon()) ?? Promise.resolve())).toMatchObject({ code: "UnexpectedRedirect" });
    expect(await failure(ntfy?.send(outgoing, { server: `${at}/refused`, topic: "ops" }, soon()) ?? Promise.resolve())).toMatchObject({ message: "HTTP 403: topic is reserved", retryable: false });
    expect(await failure(webhook?.send(outgoing, { url: `${at}/300` }, soon()) ?? Promise.resolve())).toMatchObject({ message: "HTTP 300", retryable: false });
    expect(heard.map(({ path }) => path)).toEqual(["/moved", "/refused", "/300"]);
    const odd = channelsOf({ webhook: TARGET_CHANNELS.webhook }, answersPublic, () => async () => ({ status: 600, headers: {}, body: Buffer.alloc(0), truncated: false, address: PUBLIC }));
    expect(await failure(odd.webhook?.send(outgoing, { url: `${at}/in` }, soon()) ?? Promise.resolve())).toMatchObject({ message: "HTTP 600", retryable: true });
    const nobody = channelsOf({ webhook: bare }, answersPublic, () => createEgressSender(async () => [{ address: "127.0.0.1", family: 4 }]));
    // The rule still holds in the sender itself.
    expect(await failure(nobody.webhook?.send(outgoing, { url: "http://hooks.example.com/in" }, soon()) ?? Promise.resolve())).toMatchObject({ code: "HTTP_PRIVATE_ADDRESS" });
    const refused = channelsOf({ webhook: bare }, answersPublic, () => (request) => createEgressSender(async () => [{ address: "127.0.0.1", family: 4 }])({ ...request, allowPrivate: true }));
    expect(await failure(refused.webhook?.send(outgoing, { url: "http://hooks.example.com:1/in" }, soon()) ?? Promise.resolve())).toMatchObject({ code: "ECONNREFUSED" });
  });

  it("[TC-PDMCP-588] closes the connection when its time is over", async () => {
    const { connect } = watched();
    const { webhook } = channelsOf({ webhook: TARGET_CHANNELS.webhook }, answersPublic, connect);
    const started = performance.now();
    expect(await failure(webhook?.send(outgoing, { url: `http://${PUBLIC}:${inside.port}/slow` }, AbortSignal.timeout(300)) ?? Promise.resolve())).toBeInstanceOf(Error);
    expect(performance.now() - started).toBeLessThan(2_500);
    for (let turn = 0; turn < 100 && closed === 0; turn += 1) await Bun.sleep(10);
    expect([heard.length, closed]).toEqual([1, 1]);
    // Over while the name was looked up: nothing is sent.
    const late = channelsOf({ webhook: bare }, async () => { await Bun.sleep(40); return [{ address: PUBLIC, family: 4 }]; }, connect);
    expect(await failure(late.webhook?.send(outgoing, { url: `http://hooks.example.com:${inside.port}/late` }, AbortSignal.timeout(60)) ?? Promise.resolve())).toBeInstanceOf(Error);
    expect(heard).toHaveLength(1);
  });

  it("[TC-PDMCP-588] goes to the next address when one refuses", async () => {
    const pinned = createEgressSender(async () => [{ address: "127.0.0.2", family: 4 }, { address: "127.0.0.1", family: 4 }]);
    const { webhook } = channelsOf({ webhook: bare }, answersPublic, () => (request) => pinned({ ...request, allowPrivate: true }));
    await webhook?.send(outgoing, { url: `http://hooks.example.com:${inside.port}/in` }, soon());
    expect(heard).toHaveLength(1);
  });

  it("[TC-PDMCP-588] checks the certificate against the name", async () => {
    const folder = mkdtempSync(join(tmpdir(), "pinned-send-"));
    try {
      const [key, cert, script] = [join(folder, "key.pem"), join(folder, "cert.pem"), join(folder, "send.ts")];
      const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=hooks.example.com", "-addext", "subjectAltName=DNS:hooks.example.com", "-keyout", key, "-out", cert], { stderr: "pipe" });
      expect([made.exitCode, made.exitCode === 0 ? "" : made.stderr.toString()]).toEqual([0, ""]);
      let requests = 0;
      const secure = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") }, fetch: () => { requests += 1; return new Response("ok"); } });
      // What is trusted is read when a process starts, so the sends are made by one of their own.
      writeFileSync(script, `
        import { createEgressSender } from ${JSON.stringify(join(__dirname, "../http-connections/http-egress.ts"))};
        import { fetchOutside } from ${JSON.stringify(join(__dirname, "target-egress.ts"))};
        const local = createEgressSender(async () => [{ address: "127.0.0.1", family: 4 }]);
        const send = fetchOutside({}, async () => [{ address: "${PUBLIC}", family: 4 }], () => (request) => local({ ...request, allowPrivate: true }));
        for (const host of ["hooks.example.com", "other.example.com"]) {
          console.log(host, await send("https://" + host + ":${secure.port}/in", { method: "POST", body: "{}" }).then((answer) => answer.status, (error) => error.code));
        }
        process.exit(0);
      `);
      const run = async (env: Record<string, string>): Promise<string[]> => {
        const child = Bun.spawn([process.execPath, script], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "inherit" });
        return (await new Response(child.stdout).text()).trim().split("\n");
      };
      try {
        expect(await run({ NODE_EXTRA_CA_CERTS: cert })).toEqual(["hooks.example.com 200", "other.example.com ERR_TLS_CERT_ALTNAME_INVALID"]);
        expect(await run({ NODE_EXTRA_CA_CERTS: "" })).toEqual(["hooks.example.com DEPTH_ZERO_SELF_SIGNED_CERT", "other.example.com DEPTH_ZERO_SELF_SIGNED_CERT"]);
        expect(requests).toBe(1);
      } finally {
        await secure.stop(true);
      }
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it("[TC-PDMCP-588] leaves every other request alone, one made at the same moment too", async () => {
    const { connect, given } = watched();
    let during = (): void => {};
    const started = new Promise<void>((resolve) => { during = resolve; });
    const slow: TargetChannel = { ...bare, send: async (...args) => { during(); await Bun.sleep(50); await bare.send(...args); } };
    const { webhook } = channelsOf({ webhook: slow }, answersPublic, connect);
    const delivery = webhook?.send(outgoing, { url: `http://hooks.example.com:${inside.port}/first` }, soon());
    await started;
    // To an address inside the network, as the server's own requests may go.
    expect(await (await fetch(`http://127.0.0.1:${inside.port}/other`)).text()).toBe("ok");
    expect(given).toEqual([]);
    await delivery;
    expect(given).toEqual([[PUBLIC]]);

    // A `fetch` put in place later is still the one other requests use, and still not the one of a delivery.
    const others: string[] = [];
    globalThis.fetch = Object.assign(async (input: string | URL | Request) => { others.push(String(input)); return new Response("ok"); }, { preconnect: original.preconnect });
    await webhook?.send(outgoing, { url: `http://hooks.example.com:${inside.port}/in` }, soon());
    await fetch("http://other.example.com/");
    expect([others, given.length, heard.map(({ path }) => path)]).toEqual([["http://other.example.com/"], 2, ["/other", "/first", "/in"]]);
  });

  it("[TC-PDMCP-588] sends to a host in NOTIFY_PRIVATE_HOSTS as before, and nothing it cannot send whole", async () => {
    const { connect, given } = watched();
    const env = { NOTIFY_PRIVATE_HOSTS: "localhost" };
    const { webhook } = channelsOf({ webhook: bare }, answersPublic, connect, env);
    await webhook?.send(outgoing, { url: `http://localhost:${inside.port}/in` }, soon());
    expect([heard.length, given]).toEqual([1, []]);
    const send = fetchOutside({}, answersPublic, connect);
    expect(await failure(send("http://hooks.example.com/in", { method: "POST", body: new URLSearchParams({ a: "1" }) }))).toMatchObject({ message: "unsupported request" });
    expect(given).toEqual([]);
  });
});
