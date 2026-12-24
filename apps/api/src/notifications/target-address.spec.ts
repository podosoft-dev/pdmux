import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import type { QueryRunner } from "typeorm";
import { AppException } from "../common/app-exception";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { TARGET_CHANNELS } from "../notify/notify-channels";
import { NotifyService } from "../notify/notify-service";
import { keepSecretsAtTheirAddress } from "./target-address";

/**
 * Over PodoKit's own service and table: a changed `updateTarget` fails here. On PostgreSQL when
 * `PDMUX_TEST_POSTGRES_URL` names a server (`tools/test-migration-upgrade.mjs`), in temporary tables.
 */
const postgres = process.env.PDMUX_TEST_POSTGRES_URL;

const HOME = "https://ntfy.home.example";
const AWAY = "https://ntfy.elsewhere.example";

let sql: SQL;
let sent: [string | undefined, string | undefined][];
/** Runs once, after the rule has read the target and before the service reads it again. */
let between: (() => Promise<unknown>) | null;
let service: NotifyService;
let id: string;

/** The service without the rule, on the same table: another replica that was a moment earlier. */
let bare: NotifyService;

beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET ??= "target-address-test-secret-of-32-characters";
  sql = postgres ? new SQL(postgres, { max: 1 }) : new SQL(":memory:", { adapter: "sqlite" });
  if (postgres) await sql.unsafe(`SET search_path TO pg_temp`);
  const runner = { connection: { options: { type: postgres ? "postgres" : "better-sqlite3" } }, query: (text: string) => sql.unsafe(text) } as unknown as QueryRunner;
  await new InitNotifyTargets1792200000000().up(runner);
  sent = [];
  const make = (): NotifyService => new NotifyService({
    sql, provider: postgres ? "postgres" : "sqlite", jobs: () => null, env: {}, logger: { warn: () => {} }, audit: () => {},
    channels: { ...TARGET_CHANNELS, ntfy: { ...TARGET_CHANNELS.ntfy, send: async (_outgoing, settings) => { sent.push([settings.server, settings.token]); } },
      webhook: { ...TARGET_CHANNELS.webhook, send: async (_outgoing, settings) => { sent.push([settings.url, settings.signingSecret]); } } },
  });
  [service, bare] = [make(), make()];
  between = null;
  const paused = (async (...query: Parameters<SQL>) => {
    const answer: unknown = await sql(...query);
    const work = between;
    between = null;
    await work?.();
    return answer;
  }) as unknown as SQL;
  keepSecretsAtTheirAddress(service, paused);
  id = (await service.createTarget({ name: "phone", channel: "ntfy", settings: { server: HOME, topic: "ops", token: "for-home" } }, null)).id;
});
afterEach(async () => { await sql.close(); });

const goesTo = async (): Promise<unknown> => {
  await service.testTarget(id);
  return sent.pop();
};
type Settings = Record<string, string | null>;
const change = (settings: Settings): Promise<unknown> => service.updateTarget(id, { settings }, null);
async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  if (error === null) return "ok";
  if (error instanceof AppException) return error.code;
  throw error;
}
function meanwhile(work: () => Promise<unknown>): void { between = work; }

describe("a notification target's server and its stored secret", () => {
  it("[TC-PDMCP-201] another server needs the secret again; the same one keeps it, however it is written", async () => {
    for (const settings of [{ server: AWAY }, { server: `${HOME}:8443` }, { server: `${HOME}/team` }, { server: "" }, { server: AWAY, token: " " }] as Settings[]) {
      expect([settings, await codeOf(change(settings))]).toEqual([settings, "TARGET_SECRET_REQUIRED"]);
    }
    expect(await goesTo()).toEqual([HOME, "for-home"]);
    for (const settings of [{ server: `${HOME}/` }, { server: "https://NTFY.home.example:443", topic: "alerts" }, { topic: "ops" }] as Settings[]) {
      expect([settings, await codeOf(change(settings))]).toEqual([settings, "ok"]);
      expect(await goesTo()).toEqual([HOME, "for-home"]);
    }
    expect(await codeOf(change({ server: AWAY, token: "for-away" }))).toBe("ok");
    expect(await goesTo()).toEqual([AWAY, "for-away"]);
    expect(await codeOf(change({ server: HOME, token: null }))).toBe("ok");
    expect(await goesTo()).toEqual([HOME, undefined]);
    // Nothing is stored, so nothing is asked for; an empty server is the public one.
    expect(await codeOf(change({ server: "" }))).toBe("ok");
    expect(await codeOf(change({ server: "https://ntfy.sh/", token: "public" }))).toBe("ok");
    expect(await codeOf(change({ server: "" }))).toBe("ok");
    expect(await goesTo()).toEqual(["https://ntfy.sh/", "public"]);
  });

  it("[TC-PDMCP-201] a channel whose address is its only secret, or that has none, is changed as before", async () => {
    const hook = await service.createTarget({ name: "hook", channel: "slack", settings: { webhookUrl: "https://hooks.slack.com/services/a" } }, null);
    expect((await service.updateTarget(hook.id, { settings: { webhookUrl: "https://hooks.slack.com/services/b" } }, null)).secrets).toEqual({ webhookUrl: true });
    const mail = await service.createTarget({ name: "mail", channel: "email", settings: { recipients: "a@example.test" } }, null);
    expect((await service.updateTarget(mail.id, { settings: { recipients: "b@example.test" } }, null)).settings.recipients).toBe("b@example.test");
    expect(await codeOf(service.updateTarget("00000000-0000-4000-8000-000000000000", { settings: { server: AWAY } }, null))).toBe("TARGET_NOT_FOUND");
  });

  const HOOK = "https://hook.home.example/in";
  const AWAY_HOOK = "https://hook.elsewhere.example/in";
  async function webhook(settings: Settings): Promise<void> {
    id = (await service.createTarget({ name: `hook ${crypto.randomUUID()}`, channel: "webhook", settings }, null)).id;
  }

  it("[TC-PDMCP-342] another webhook URL needs the signing secret again; the same one keeps it", async () => {
    await webhook({ url: HOOK, signingSecret: "for-home" });
    for (const settings of [{ url: AWAY_HOOK }, { url: `${HOOK}?to=other` }, { url: `${HOOK}/` }, { url: AWAY_HOOK, signingSecret: " " }, { url: null }] as Settings[]) {
      expect([settings, await codeOf(change(settings))]).toEqual([settings, "TARGET_SECRET_REQUIRED"]);
      expect(await goesTo()).toEqual([HOOK, "for-home"]);
    }
    for (const settings of [{ url: "https://HOOK.home.example:443/in" }, { url: ` ${HOOK} ` }, { url: "" }, { locale: "ko" }] as Settings[]) {
      expect([settings, await codeOf(change(settings))]).toEqual([settings, "ok"]);
      expect(await goesTo()).toEqual([HOOK, "for-home"]);
    }
    expect(await codeOf(change({ url: AWAY_HOOK, signingSecret: "for-away" }))).toBe("ok");
    expect(await goesTo()).toEqual([AWAY_HOOK, "for-away"]);
    // A new signing secret alone, then none: the URL stays, and moves freely after that.
    expect(await codeOf(change({ signingSecret: "newer" }))).toBe("ok");
    expect(await goesTo()).toEqual([AWAY_HOOK, "newer"]);
    expect(await codeOf(change({ url: HOOK, signingSecret: null }))).toBe("ok");
    expect(await goesTo()).toEqual([HOOK, undefined]);
    expect(await codeOf(change({ url: AWAY_HOOK }))).toBe("ok");
    expect(await goesTo()).toEqual([AWAY_HOOK, undefined]);
  });

  it("[TC-PDMCP-342] a stored webhook URL that cannot be read any more is another one", async () => {
    await webhook({ url: HOOK, signingSecret: "for-home" });
    const [stored] = await sql<{ secrets: string }[]>`SELECT "secrets" FROM "notify_targets" WHERE "id" = ${id}`;
    await sql`UPDATE "notify_targets" SET "secrets" = ${JSON.stringify({ ...(JSON.parse(stored!.secrets) as object), url: "unreadable" })} WHERE "id" = ${id}`;
    expect(await codeOf(change({ url: HOOK }))).toBe("TARGET_SECRET_REQUIRED");
    expect(await codeOf(change({ url: HOOK, signingSecret: "again" }))).toBe("ok");
    expect(await goesTo()).toEqual([HOOK, "again"]);
  });

  it("[TC-PDMCP-342] a change made between the check and the save never joins a signing secret to another URL", async () => {
    const move = (url: string, signingSecret: string | null) => () => bare.updateTarget(id, { settings: { url, signingSecret } }, null);
    await webhook({ url: HOOK, signingSecret: "for-home" });
    meanwhile(move(AWAY_HOOK, "for-away"));
    await change({ url: HOOK });
    expect(await goesTo()).toEqual([AWAY_HOOK, "for-away"]);

    await move(HOOK, "for-home")();
    meanwhile(move(AWAY_HOOK, "for-away"));
    await change({ signingSecret: "new-for-home" });
    expect(await goesTo()).toEqual([HOOK, "new-for-home"]);

    await move(HOOK, null)();
    meanwhile(move(HOOK, "for-home"));
    await change({ url: AWAY_HOOK });
    expect(await goesTo()).toEqual([AWAY_HOOK, undefined]);
  });

  it("[TC-PDMCP-204] a change made between the check and the save never joins a secret to another server", async () => {
    const move = (server: string, token: string) => () => bare.updateTarget(id, { settings: { server, token } }, null);

    // Sent as it was read, with the secret left alone, while the target moves away.
    meanwhile(move(AWAY, "for-away"));
    await change({ server: HOME, topic: "alerts" });
    expect(await goesTo()).toEqual([AWAY, "for-away"]);

    // A new secret for the server that was there, named or not.
    for (const settings of [{ token: "new-for-home" }, { server: HOME, token: "new-for-home" }] as Settings[]) {
      await move(HOME, "for-home")();
      meanwhile(move(AWAY, "for-away"));
      await change(settings);
      expect(await goesTo()).toEqual([HOME, "new-for-home"]);
    }

    // A move of a target that had no secret, while one is entered for the old server.
    await bare.updateTarget(id, { settings: { server: HOME, token: null } }, null);
    meanwhile(move(HOME, "for-home"));
    await change({ server: AWAY });
    expect(await goesTo()).toEqual([AWAY, undefined]);
  });
});
