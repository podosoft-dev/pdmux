import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import type { QueryRunner } from "typeorm";
import { AppException } from "../common/app-exception";
import type { ServiceRegistry } from "../core/services";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { TARGET_CHANNELS, type TargetChannel } from "../notify/notify-channels";
import { setNotifyChannel, webhookChannel } from "../notify/notifier";
import { NotifyService } from "../notify/notify-service";
import { keepSecretsAtTheirAddress, registerTargetAddressRule } from "./target-address";
import { sendOnlyOutside } from "./target-egress";

/** Over PodoKit's own service, table and channels: a changed one fails here. */

/** Addresses inside a network. The channels' own check lets all but the first two through. */
const INSIDE = [
  "127.0.0.1", "[fd00::1]", "[::ffff:127.0.0.1]", "[::ffff:a9fe:a9fe]", "[::7f00:1]", "[::10.0.0.7]", "[64:ff9b::a9fe:a9fe]",
  "[2002:7f00:1::1]", "[fec0::1]", "192.0.0.8", "198.18.0.1", "198.19.255.254",
];
const REFUSED = { ok: false, error: "private address not allowed; add the host to NOTIFY_PRIVATE_HOSTS" };

let sql: SQL;
beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET ??= "target-egress-test-secret-of-32-characters";
  sql = new SQL(":memory:", { adapter: "sqlite" });
  const runner = { connection: { options: { type: "better-sqlite3" } }, query: (text: string) => sql.unsafe(text) } as unknown as QueryRunner;
  await new InitNotifyTargets1792200000000().up(runner);
});
// The registration below also replaces the operator webhook, which the whole process shares.
afterEach(async () => { setNotifyChannel("webhook", webhookChannel); await sql.close(); });

const serviceOf = (channels?: Record<string, TargetChannel>): NotifyService =>
  new NotifyService({ sql, provider: "sqlite", jobs: () => null, env: {}, logger: { warn: () => {} }, audit: () => {}, channels });

/** The channels with an address, sending nothing: what they were asked to send to. */
function recorded(): { channels: Record<string, TargetChannel>; sent: string[] } {
  const sent: string[] = [];
  const keep = (channel: TargetChannel, key: string): TargetChannel => ({ ...channel, send: async (_outgoing, settings) => { sent.push(settings[key] ?? ""); } });
  const { slack, discord, teams, ntfy, webhook } = TARGET_CHANNELS;
  return { sent, channels: { ...TARGET_CHANNELS, slack: keep(slack, "webhookUrl"), discord: keep(discord, "webhookUrl"), teams: keep(teams, "webhookUrl"), ntfy: keep(ntfy, "server"), webhook: keep(webhook, "url") } };
}
const ADDRESSED = { slack: "webhookUrl", discord: "webhookUrl", teams: "webhookUrl", ntfy: "server", webhook: "url" };
const settingsOf = (channel: string, address: string): Record<string, string> =>
  ({ [ADDRESSED[channel as keyof typeof ADDRESSED]]: address, ...(channel === "ntfy" ? { topic: "ops" } : {}) });

async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  if (error === null) return "ok";
  if (error instanceof AppException) return `${error.statusCode} ${error.message}`;
  throw error;
}

describe("the address of a notification target", () => {
  it("[TC-PDMCP-534] written as a number inside a network is refused when it is saved, whichever channel and form", async () => {
    const service = serviceOf();
    keepSecretsAtTheirAddress(service, sql, {});
    for (const [channel, key] of Object.entries(ADDRESSED)) {
      const { id } = await service.createTarget({ name: channel, channel, settings: settingsOf(channel, "https://hooks.example.com/in") }, null);
      for (const host of INSIDE) {
        const settings = settingsOf(channel, `http://${host}:8095/in`);
        const message = `400 ${key}: ${REFUSED.error}`;
        expect([channel, host, await refusal(service.createTarget({ name: "other", channel, settings }, null))]).toEqual([channel, host, message]);
        expect([channel, host, await refusal(service.updateTarget(id, { settings }, null))]).toEqual([channel, host, message]);
      }
      expect(await refusal(service.updateTarget(id, { settings: settingsOf(channel, "https://[2606:4700:4700::1111]/in") }, null))).toBe("ok");
    }
  });

  it("[TC-PDMCP-534] saved before the rule gets nothing, and the target can still be changed", async () => {
    let heard = 0;
    const inside = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { heard += 1; return new Response("ok"); } });
    try {
      const service = serviceOf();
      const server = `http://[::ffff:127.0.0.1]:${inside.port}`;
      const { id } = await service.createTarget({ name: "phone", channel: "ntfy", settings: { server, topic: "ops" } }, null);
      registerTargetAddressRule({ tryResolve: () => service, resolve: () => ({ sql }) } as unknown as ServiceRegistry);
      expect(await service.testTarget(id)).toEqual(REFUSED);
      expect(heard).toBe(0);
      const changed = await service.updateTarget(id, { enabled: false, settings: { server, topic: "alerts" } }, null);
      expect([changed.enabled, changed.settings.topic]).toEqual([false, "alerts"]);
    } finally {
      await inside.stop(true);
    }
  });

  it("[TC-PDMCP-534] given as a name is looked up before each send, by the rule of a workflow's request", async () => {
    const { channels, sent } = recorded();
    const service = serviceOf(channels);
    let answers: string[] = [];
    sendOnlyOutside(service, {}, async () => answers.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
    for (const channel of Object.keys(ADDRESSED)) {
      const address = `https://${channel}.example.com/in`;
      const { id } = await service.createTarget({ name: channel, channel, settings: settingsOf(channel, address) }, null);
      for (const host of INSIDE) {
        answers = ["93.184.216.34", host.replace(/[[\]]/g, "")];
        expect([channel, host, await service.testTarget(id)]).toEqual([channel, host, REFUSED]);
      }
      answers = [];
      expect(await service.testTarget(id)).toEqual({ ok: false, error: "host not found" });
      expect(sent).toEqual([]);
      answers = ["93.184.216.34", "2606:4700:4700::1111"];
      expect(await service.testTarget(id)).toEqual({ ok: true });
      expect(sent.splice(0)).toEqual([address]);
    }
  });

  it("[TC-PDMCP-534] in NOTIFY_PRIVATE_HOSTS is saved and sent to, and no other one", async () => {
    const { channels, sent } = recorded();
    const service = serviceOf(channels);
    const env = { NOTIFY_PRIVATE_HOSTS: "ntfy.lan, 10.0.0.7,::ffff:a00:7" };
    keepSecretsAtTheirAddress(service, sql, env);
    sendOnlyOutside(service, env, async () => [{ address: "10.0.0.7", family: 4 }]);
    for (const address of ["http://NTFY.lan:8080/in", "http://10.0.0.7/in", "http://[::ffff:10.0.0.7]/in"]) {
      const { id } = await service.createTarget({ name: address, channel: "webhook", settings: { url: address } }, null);
      expect([address, await service.testTarget(id)]).toEqual([address, { ok: true }]);
      expect(sent.splice(0)).toEqual([address]);
    }
    expect(await refusal(service.createTarget({ name: "next", channel: "webhook", settings: { url: "http://10.0.0.8/in" } }, null))).toContain("NOTIFY_PRIVATE_HOSTS");
    const other = await service.createTarget({ name: "other", channel: "webhook", settings: { url: "http://hooks.lan/in" } }, null);
    expect(await service.testTarget(other.id)).toEqual(REFUSED);
    // A channel without an address of its own is not looked at.
    const mail = await service.createTarget({ name: "mail", channel: "email", settings: { recipients: "a@example.test" } }, null);
    expect(await refusal(service.updateTarget(mail.id, { settings: { recipients: "b@example.test" } }, null))).toBe("ok");
  });
});
