import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { ServiceRegistry } from "../core/services";
import { createEgressSender } from "../http-connections/http-egress";
import { envNotifierConfig } from "../notify/notifier-config";
import { notifyOperators, setNotifierConfigSource, setNotifierLogger, setNotifyChannel, webhookChannel, type ChannelResult, type OperatorNotification } from "../notify/notifier";
import { operatorWebhook } from "./operator-webhook";
import { registerTargetAddressRule } from "./target-address";

/** Through PodoKit's own `notifyOperators`, with a server that hears what is really sent. */

const REFUSED = "private address not allowed; add the host to NOTIFY_PRIVATE_HOSTS";
const heard: Array<{ method: string; path: string; type: string | null; body: unknown }> = [];
const logged: unknown[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname: path } = new URL(request.url);
      heard.push({ method: request.method, path, type: request.headers.get("content-type"), body: await request.json().catch(() => null) });
      const status = Number(path.slice(1)) || 200;
      return new Response(null, { status, headers: status >= 300 && status < 400 ? { location: "/moved" } : {} });
    },
  });
  setNotifierLogger({ warn: (meta) => { logged.push(meta); } });
});
afterEach(() => { heard.length = 0; logged.length = 0; setNotifyChannel("webhook", webhookChannel); });
afterAll(async () => {
  setNotifierConfigSource(null);
  setNotifierLogger({ warn: (meta, message) => console.warn(message, meta) });
  await server.stop(true);
});

const at = (path = "", host = "127.0.0.1"): string => `http://${host}:${server.port}/${path}`;
async function alert(url: string, notification: OperatorNotification = { title: "Disk", message: "It is full" }): Promise<ChannelResult | undefined> {
  setNotifierConfigSource(async () => ({ ...envNotifierConfig({}), webhook: { enabled: true, url } }));
  return (await notifyOperators(notification)).channels.find(({ channel }) => channel === "webhook");
}
const failed = (error: string): ChannelResult => ({ channel: "webhook", ok: false, skipped: false, error });
const SENT: ChannelResult = { channel: "webhook", ok: true, skipped: false };

describe("the webhook of the operator alerts", () => {
  it("[TC-PDMCP-534] sends nothing inside the network once the server has registered the rule, and the log says why", async () => {
    expect(await alert(at())).toEqual(SENT);
    heard.length = 0;
    const targets = { channels: {}, createTarget: () => undefined, updateTarget: () => undefined };
    registerTargetAddressRule({ tryResolve: () => targets, resolve: () => ({ sql: null }) } as unknown as ServiceRegistry);
    for (const host of ["127.0.0.1", "[::ffff:127.0.0.1]", "localhost"]) expect([host, await alert(at("", host))]).toEqual([host, failed(REFUSED)]);
    expect(heard).toEqual([]);
    expect(logged).toEqual(Array.from({ length: 3 }, () => ({ channel: "webhook", reason: REFUSED })));
  });

  it("[TC-PDMCP-534] looks a name up before each alert, by the rule of a workflow's request", async () => {
    let answers: string[] = [];
    // The server of this file stands for the public one: it hears what goes to the addresses that were checked.
    const local = createEgressSender(async () => [{ address: "127.0.0.1", family: 4 }]);
    const given: string[][] = [];
    setNotifyChannel("webhook", operatorWebhook({}, async () => answers.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })), (addresses) => {
      given.push(addresses.map(({ address }) => address));
      return (request) => local({ ...request, allowPrivate: true });
    }));
    for (const address of ["10.0.0.7", "198.18.0.1", "64:ff9b::a00:7", "2002:7f00:1::1"]) {
      answers = ["93.184.216.34", address];
      expect([address, await alert(at("", "localhost"))]).toEqual([address, failed(REFUSED)]);
    }
    answers = [];
    expect(await alert(at("", "localhost"))).toEqual(failed("host not found"));
    expect(heard).toEqual([]);
    for (const address of ["93.184.216.34", "64:ff9b::5db8:d822"]) {
      answers = [address];
      expect([address, await alert(at("", "localhost"))]).toEqual([address, SENT]);
    }
    expect([given, heard.length]).toEqual([[["93.184.216.34"], ["64:ff9b::5db8:d822"]], 2]);
  });

  it("[TC-PDMCP-534] sends to a host in NOTIFY_PRIVATE_HOSTS what PodoKit's own channel sends", async () => {
    const long = { title: "Long", message: "x".repeat(2_000), url: "https://app.example.com/a", priority: 1 };
    for (const notification of [{ title: "Disk", message: "It is full" }, long]) {
      setNotifyChannel("webhook", webhookChannel);
      expect(await alert(at("in"), notification)).toEqual(SENT);
      setNotifyChannel("webhook", operatorWebhook({ NOTIFY_PRIVATE_HOSTS: "ntfy.lan, 127.0.0.1" }));
      expect(await alert(at("in"), notification)).toEqual(SENT);
      const [theirs, ours, ...more] = heard.splice(0);
      expect(theirs).toBeDefined();
      expect([ours, more]).toEqual([theirs, []]);
    }
    expect(await alert(at("503"))).toEqual(failed("HTTP 503"));
    expect(await alert(at("", "localhost"))).toEqual(failed(REFUSED));
  });

  it("[TC-PDMCP-534] follows no redirect, and says that it does not", async () => {
    setNotifyChannel("webhook", operatorWebhook({ NOTIFY_PRIVATE_HOSTS: "127.0.0.1" }));
    for (const status of [301, 302, 303, 307, 308]) {
      expect(await alert(at(String(status)))).toEqual(failed(`HTTP ${status}: a redirect is not followed; enter the address it leads to`));
    }
    expect(heard.map(({ path }) => path)).toEqual(["/301", "/302", "/303", "/307", "/308"]);
  });
});
