import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/**
 * The stored SMTP password goes only to the server it was entered for, asked of the running API. Two mail
 * servers listen: the one the password was entered for, and another one that must never hear it.
 */

const PASSWORD = "entered-for-the-first-server";
interface MailServer { port: number; connections: number; passwords: string[]; stop(): void }
async function listen(): Promise<MailServer> {
  const heard: MailServer = { port: 0, connections: 0, passwords: [], stop: () => { server.close(); } };
  const server = createServer((socket) => {
    heard.connections += 1;
    let body = false;
    let rest = "";
    socket.on("error", () => undefined);
    socket.write("220 test ESMTP\r\n");
    socket.on("data", (data) => {
      const lines = (rest + data.toString()).split("\r\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (body) {
          if (line !== ".") continue;
          body = false;
          socket.write("250 taken\r\n");
        } else if (/^EHLO/i.test(line)) socket.write("250-test\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH PLAIN /i.test(line)) {
          heard.passwords.push(Buffer.from(line.slice("AUTH PLAIN ".length), "base64").toString().split("\0")[2] ?? "");
          socket.write("235 ok\r\n");
        } else if (/^DATA/i.test(line)) {
          body = true;
          socket.write("354 go on\r\n");
        } else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  heard.port = (server.address() as AddressInfo).port;
  return heard;
}

let api: LiveApi;
let admin: Who;
let key: Who;
let first: MailServer;
let other: MailServer;
let mail: string;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code} ${JSON.stringify(answer.body)}`);
  return answer.body;
}
const save = (who: Who, smtp: Record<string, unknown>) => api.ask(who, "PUT", "/account/auth-config", { smtp });
const stored = async (): Promise<unknown> => (await ok(admin, "GET", "/account/auth-config")).smtp;

beforeAll(async () => {
  [first, other] = await Promise.all([listen(), listen()]);
  api = await startLiveApi();
  admin = (await api.signIn(LIVE_ADMIN)).who;
  key = { "x-api-key": String((await ok(admin, "POST", "/account/api-keys", { name: "admin", tier: "admin", scopes: [] })).key) };
  const { id } = await ok(admin, "POST", "/admin/notifier/targets", { name: "mail", channel: "email", settings: { recipients: "ops@example.com" } });
  mail = `/admin/notifier/targets/${String(id)}/test`;
}, 30_000);
afterAll(async () => { first.stop(); other.stop(); await api?.stop(); });

describe("the stored SMTP password", () => {
  it("[TC-PDMCP-203] is refused at another host or port, to a person and to a key, and nothing reaches the other server", async () => {
    await ok(admin, "PUT", "/account/auth-config", { smtp: { enabled: true, host: "127.0.0.1", port: first.port, secure: false, user: "ops", from: "ops@example.com", pass: PASSWORD } });
    const before = await stored();

    for (const who of [admin, key]) {
      for (const change of [{ port: other.port }, { port: other.port, pass: "" }, { host: "localhost" }, { host: "localhost", port: other.port }]) {
        const answer = await save(who, change);
        await api.ask(admin, "POST", mail);
        expect([change, answer.status, answer.code, other.passwords]).toEqual([change, 400, "SMTP_PASSWORD_REQUIRED", []]);
      }
    }
    expect(await stored()).toEqual(before);
    expect(other.connections).toBe(0);
    expect(new Set(first.passwords)).toEqual(new Set([PASSWORD]));

    // A refusal leaves the rest of the same request undone as well.
    expect((await api.ask(key, "PUT", "/account/auth-config", { smtp: { port: other.port }, server: { hibp: true } })).code).toBe("SMTP_PASSWORD_REQUIRED");
    expect((await ok(admin, "GET", "/account/auth-config")).server).toMatchObject({ hibp: false });

    // The same server keeps it, and so does any other change; with the password entered again it moves.
    await ok(key, "PUT", "/account/auth-config", { smtp: { host: "127.0.0.1", port: first.port, from: "pdmux@example.com" } });
    first.passwords.length = 0;
    await ok(admin, "POST", mail);
    expect(first.passwords).toEqual([PASSWORD]);
    await ok(key, "PUT", "/account/auth-config", { smtp: { port: other.port, pass: "for-the-other" } });
    await ok(admin, "POST", mail);
    expect(other.passwords).toEqual(["for-the-other"]);
  });

  it("[TC-PDMCP-341] is not sent in the clear by turning TLS off, for a person or a key, until it is entered again", async () => {
    // The server speaks no TLS and offers no STARTTLS: with TLS on nothing reaches it, with TLS off the password would.
    first.passwords.length = 0;
    const smtp = { enabled: true, host: "127.0.0.1", port: first.port, secure: true, user: "ops", from: "ops@example.com" };
    await ok(admin, "PUT", "/account/auth-config", { smtp: { ...smtp, pass: PASSWORD } });
    const before = await stored();
    for (const who of [admin, key]) {
      for (const change of [{ secure: false }, { ...smtp, secure: false, pass: "" }]) {
        const answer = await save(who, change);
        await api.ask(admin, "POST", mail);
        expect([change, answer.status, answer.code, first.passwords]).toEqual([change, 400, "SMTP_PASSWORD_REQUIRED", []]);
      }
    }
    expect(await stored()).toEqual(before);
    await ok(key, "PUT", "/account/auth-config", { smtp: { secure: false, pass: "again" } });
    await ok(admin, "POST", mail);
    expect(first.passwords).toEqual(["again"]);
  });
});
