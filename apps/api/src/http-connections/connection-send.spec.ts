/** What a server answers over a connection never has the connection's stored header values in it. */
import { afterEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { attachmentPolicy, fetchAttachment } from "../issue-trackers/issue-save";
import { stageValues } from "../issue-trackers/stage-values";
import { trackerRequester } from "../issue-trackers/tracker";
import { drySender, NotSent } from "../workflows/dry-run";
import { HTTP_RESPONSE_MAX, responseOutput } from "../workflows/workflow-engine";
import { cleanEngineRuns, flow, ORG } from "../workflows/engine-run.fixture";
import { saveFlow } from "../workflows/issue-save.fixture";
import { sendOver } from "./connection-send";
import { HIDDEN_VALUE, HIDDEN_VALUE_MIN, hiderOf } from "./hidden-values";
import type { ResolvedConnection } from "./http-connections.service";
import { createEgressSender, EgressError, type EgressResponse, type EgressSender } from "./http-egress";

// Made up here. The letters + and / make base64 and its other alphabet differ, and % and " are escaped in an address and in JSON.
const TOKEN = 'ghp_0MadeUp+Token/For~Tests"%=';
const PASSWORD = "p@ss:w\u00f6rd \u{1F511}/9";
const PAIR = `robot@example.test:${PASSWORD}`;
const BEARER = { Authorization: `Bearer ${TOKEN}` };
const BASIC = { Authorization: `Basic ${Buffer.from(PAIR).toString("base64")}` };

const hide = async (headers: Record<string, string>, body: string | Buffer, limit = Infinity): Promise<string> => (await hiderOf(headers).bytes(Buffer.from(body), limit)).toString("utf8");
const connection = (headers: Record<string, string>, over: Partial<ResolvedConnection> = {}): ResolvedConnection => ({
  id: "c1", name: "api", target: { origin: "https://api.example.test", basePath: "" }, methods: ["GET", "POST"], headers, internal: false, kind: "http", deployment: null, siteUrl: null, ...over,
});
const answer = (body: string | Buffer, over: Partial<EgressResponse> = {}): EgressResponse =>
  ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(body), truncated: false, address: "203.0.113.1", ...over });
const REQUEST = { url: new URL("https://api.example.test/x"), method: "GET", headers: { accept: "*/*" }, timeoutMs: 1_000, maxBytes: 65_536, allowPrivate: false };

const unicode = (text: string): string => [...Buffer.from(text, "utf16le").toString("hex").matchAll(/(..)(..)/g)].map(([, low, high]) => `\\u${high}${low}`).join("");
const percent = (text: string): string => [...Buffer.from(text)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
const url64 = (text: string): string => Buffer.from(text).toString("base64url");

describe("[TC-PDMCP-558] a stored header value is hidden in whatever form the server repeats it", () => {
  const forms = (text: string): Record<string, string> => ({
    "as it is": text,
    "in JSON": JSON.stringify(text).slice(1, -1),
    "in JSON, every letter escaped": unicode(text),
    "in JSON within JSON": JSON.stringify(JSON.stringify(text)).slice(3, -3),
    "percent-encoded": encodeURIComponent(text),
    "percent-encoded, every byte": percent(text),
    "percent-encoded as a form": new URLSearchParams({ q: text }).toString().slice(2),
    "percent-encoded within JSON": unicode(encodeURIComponent(text)),
    "base64": Buffer.from(text).toString("base64"),
    "base64 without its end": Buffer.from(text).toString("base64").replace(/=+$/, ""),
    "base64url": url64(text),
  });

  for (const [what, headers, texts] of [
    ["a token", BEARER, [TOKEN, `Bearer ${TOKEN}`]],
    ["what a Basic value holds", BASIC, [BASIC.Authorization, BASIC.Authorization.slice(6), PAIR, PASSWORD]],
    ["a value without a scheme", { "X-Api-Key": TOKEN }, [TOKEN]],
    ["a token under another name", { "X-Version": `Bearer ${TOKEN}` }, [TOKEN]],
    ["a scheme of the service's own", { Authorization: `GenieKey ${TOKEN}` }, [TOKEN]],
  ] as const) {
    it(what, async () => {
      for (const text of texts) {
        for (const [form, written] of Object.entries(forms(text))) {
          expect([form, await hide(headers, `the value '${written}' is not right`)]).toEqual([form, "the value '[hidden]' is not right"]);
        }
      }
    });
  }

  it("inside a longer text that is base64 as a whole, wherever it starts", async () => {
    for (const before of ["", "a", "ab", "abc"]) {
      const written = Buffer.from(`${before}${TOKEN} and more`).toString("base64");
      const shown = await hide(BEARER, written);
      expect(shown).toContain("[hidden]");
      const left = shown.split("[hidden]").map((part) => Buffer.from(part, "base64").toString("latin1")).join("");
      for (let at = 0; at + 4 <= TOKEN.length; at += 1) expect(left).not.toContain(TOKEN.slice(at, at + 4));
    }
  });

  it("in a text of two bytes a letter, and in a value sent as one byte a letter", async () => {
    expect((await hide(BEARER, Buffer.from(`<${TOKEN}>`, "utf16le"))).replaceAll("\0", "")).toBe("<[hidden]>");
    const latin = { "X-Key": "cl\u00e9-tr\u00e8s-secr\u00e8te" };
    for (const encoding of ["latin1", "utf8"] as const) expect(await hide(latin, Buffer.from(`<${latin["X-Key"]}>`, encoding))).toBe("<[hidden]>");
  });

  it("in a header that the server wrote as UTF-8, which is read as one letter a byte", () => {
    for (const text of [PAIR, PASSWORD]) expect(hiderOf(BASIC).text(`<${Buffer.from(text, "utf8").toString("latin1")}> <${text}>`)).toBe("<[hidden]> <[hidden]>");
  });

  it("several values, one inside another, one right after another, and at both ends", async () => {
    const headers = { "X-One": "first-value-1", "X-Two": "second-first-value-1-more" };
    expect(await hide(headers, "first-value-1 second-first-value-1-more first-value-1")).toBe("[hidden] [hidden] [hidden]");
    expect(await hide(headers, "first-value-1first-value-1")).toBe("[hidden]");
    expect(await hide({ "X-Rep": "abababab" }, "xababababababy")).toBe("x[hidden]y");
  });
});

describe("[TC-PDMCP-558] what stays readable", () => {
  it("keeps letters outside the basic plane whole beside a value and at the cut", async () => {
    expect(await hide(BEARER, `\u{1F680}${TOKEN}\u{1F680}`)).toBe("\u{1F680}[hidden]\u{1F680}");
    expect(await hide(BEARER, `\u{1F680}${TOKEN}`, 9)).toBe("\u{1F680}[hidden]");
  });

  it(`does not look for less than ${HIDDEN_VALUE_MIN} letters alone, and hides them with their scheme or their user name`, async () => {
    const said = "the key x1y2z3w of the issue";
    expect(await hide({ "X-Key": "x1y2z3w" }, said)).toBe(said);
    expect(await hide({ "X-Key": "x1y2z3wv" }, "x1y2z3wv")).toBe("[hidden]");
    expect(await hide({ Authorization: "Bearer x1y2z3w" }, "sent 'Bearer x1y2z3w', x1y2z3w")).toBe("sent '[hidden]', x1y2z3w");
    expect(await hide({ Authorization: `Basic ${Buffer.from("robot:x1").toString("base64")}` }, "robot:x1, x1")).toBe("[hidden], x1");
  });

  it("leaves what a header says of the wanted answer, whatever the header is called, and hides a secret under such a name", async () => {
    const body = '{"type":"application/json","made":"2022-11-28T10:00:00Z"}';
    expect(await hide({ Accept: "application/json, text/plain;q=0.9, */*;q=0.5", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json; charset=utf-8" }, body)).toBe(body);
    for (const name of ["Accept", "X-GitHub-Api-Version", "Content-Type"]) expect(await hide({ [name]: TOKEN }, `<${TOKEN}>`)).toBe("<[hidden]>");
    expect(await hide({ Accept: "application/json; key=0123456789" }, "application/json; key=0123456789")).toBe("[hidden]");
  });

  it("leaves JSON that can be read: a number becomes a text, and an escape is not cut in two", async () => {
    const number = { "X-Account": "12345678" };
    expect(JSON.parse(await hide(number, '{"a": 12345678, "b":[912345678.5 ,-12345678],"c":"no 12345678","d":1}'))).toEqual({ a: "[hidden]", b: ["[hidden]", "[hidden]"], c: "no [hidden]", d: 1 });
    expect(await hide(number, "account 12345678 of 99")).toBe("account [hidden] of 99");
    expect(JSON.parse(await hide({ "X-Key": "nice-value-1" }, String.raw`{"a":"line\nice-value-1","b":"\\nice-value-1"}`))).toEqual({ a: "line[hidden]", b: "\\[hidden]" });
    const twice = JSON.stringify({ inner: JSON.stringify({ message: `<${TOKEN}>` }) });
    expect(JSON.parse(JSON.parse(await hide(BEARER, twice)).inner)).toEqual({ message: "<[hidden]>" });
    expect(JSON.parse(await hide(BEARER, JSON.stringify({ message: `invalid '${TOKEN}'`, url: `https://x.test/?t=${encodeURIComponent(TOKEN)}` })))).toEqual({ message: "invalid '[hidden]'", url: "https://x.test/?t=[hidden]" });
  });

  it("answers the same bytes when it has nothing to hide", async () => {
    const body = Buffer.from([0, 255, 0x5c, 0x25, 1, 2, 3]);
    for (const headers of [BEARER, {}]) {
      expect(await hiderOf(headers).bytes(body, body.length)).toBe(body);
      expect(await hiderOf(headers).bytes(body, 3)).toEqual(body.subarray(0, 3));
    }
  });
});

describe("[TC-PDMCP-562] a part of a stored value changes nothing in what comes back, so nobody learns one letter by letter", () => {
  /** Each entry is one letter as it is written, so that a guess never ends within an escape by accident. */
  const written = (text: string): Record<string, string[]> => ({
    "as sent": [...text],
    "base64": [...Buffer.from(text).toString("base64").replace(/=+$/, "")],
    "in JSON": [...text].map((letter) => JSON.stringify(letter).slice(1, -1)),
    "in JSON, every letter escaped": [...text].map(unicode),
    "percent-encoded": [...text].map(percent),
  });
  const guesses: Record<string, [Record<string, string>, string[]]> = Object.fromEntries([
    ...Object.entries(written(BEARER.Authorization)).map(([form, letters]) => [`Bearer, ${form}`, [BEARER, letters]]),
    ...Object.entries(written(TOKEN)).map(([form, letters]) => [`a token, ${form}`, [BEARER, letters]]),
    ["Basic, as sent", [BASIC, [...BASIC.Authorization]]],
    ["what Basic holds", [BASIC, [...Buffer.from(PAIR).toString("latin1")]]],
    ["a cookie", [{ Cookie: "a=1; session=k3J9xQ2mV7wL" }, [..."k3J9xQ2mV7wL"]]],
  ]);
  /** The last letter is another one, written as long as the right one. */
  const wrong = (letters: string[]): string[] => {
    const last = letters.at(-1)!;
    return [...letters.slice(0, -1), last.length === 1 ? (last === "Z" ? "Y" : "Z") : last.startsWith("\\u") ? unicode("Z") : last.startsWith("%") ? "%5A" : "\\t"];
  };
  const NONE = connection({});
  /** What a step keeps of a server's answer. As the real sender does, this one reads no more than it is asked for. */
  const kept = async (over: ResolvedConnection, body: Buffer, maxBytes: number, type = "text/plain"): Promise<Record<string, unknown>> => {
    const send: EgressSender = async (request) => answer(body.subarray(0, request.maxBytes), { truncated: body.length > request.maxBytes, headers: { "content-type": type, "x-request-id": body.toString("latin1", maxBytes - 40, maxBytes) } });
    return responseOutput(await sendOver(over, send, { ...REQUEST, maxBytes }));
  };
  const at = (place: number, text: string, after: string): Buffer => Buffer.from(`${"x".repeat(place)}${text}${after}`, "latin1");

  for (const [what, [headers, letters]] of Object.entries(guesses)) {
    it(`a right beginning of every length and a wrong one, at the end of what is read: ${what}`, async () => {
      const over = connection(headers);
      const LIMIT = 512;
      // The last letter of base64 holds a few bits of the last byte: a text that lacks only that one is a guess of the whole value.
      const lengths = letters.length - (what.endsWith("base64") ? 1 : 0);
      for (let length = 1; length < lengths; length += 1) {
        const right = letters.slice(0, length);
        for (const guess of [right, wrong(right)].map((one) => one.join(""))) {
          // It ends before the limit, at it and past it; the answer goes on, ends within the bytes read beyond, or ends with it.
          for (const past of [-3, -1, 0, 1, 7]) for (const after of ["", "-", ".".repeat(40_000)]) {
            const body = at(LIMIT + past - guess.length, guess, after);
            expect(await kept(over, body, LIMIT)).toEqual(await kept(NONE, body, LIMIT));
          }
        }
      }
    });
  }

  it("at the limits of a step itself: the 256 KiB that are read and the 16 KiB that are kept, also behind a value that was taken out", async () => {
    const over = connection(BEARER);
    for (const limit of [16_384, HTTP_RESPONSE_MAX]) for (const before of ["", `${TOKEN} `]) {
      // What stands for the value is shorter, so the later cut meets other letters than it did in what was sent.
      const moved = limit === 16_384 && before ? Buffer.byteLength(TOKEN) - HIDDEN_VALUE.length : 0;
      for (let length = 1; length < TOKEN.length; length += limit === 16_384 ? 1 : 5) for (const guess of [[...TOKEN].slice(0, length), wrong([...TOKEN].slice(0, length))].map((one) => one.join(""))) for (const past of [0, 2]) {
        const filled = before + "x".repeat(limit + moved + past - guess.length - before.length) + guess + ".".repeat(9_000);
        const body = Buffer.from(filled);
        const plain = await kept(NONE, Buffer.from(before ? filled.replace(TOKEN, HIDDEN_VALUE) : filled), HTTP_RESPONSE_MAX);
        const got = await kept(over, body, HTTP_RESPONSE_MAX);
        // In the later cut's case the texts are the same to the letter; at the first limit the text kept ends long before it.
        expect(got.text).toBe(plain.text);
        expect([got.bytes, got.truncated]).toEqual([Math.min(body.length, HTTP_RESPONSE_MAX), true]);
      }
    }
  });

  it("a whole value that lies over a limit is written as any other, however much of it is before the limit", async () => {
    const LIMIT = 512;
    for (const [what, [headers, letters]] of Object.entries(guesses)) {
      const value = letters.join("");
      const over = connection(headers);
      for (let before = 1; before <= value.length; before += 1) for (const after of ["", ".".repeat(40_000)]) {
        const got = await kept(over, at(LIMIT - before, value, after), LIMIT);
        const text = String(got.text);
        // An escape of its own letter may go with it, never a letter of the value stay.
        expect([what, before, text]).toEqual([what, before, `${"x".repeat(LIMIT - before)}[hidden]`]);
        expect([got.bytes, got.truncated]).toEqual([LIMIT, value.length > before || after !== ""]);
      }
    }
  });

  it("an answer that the server ends within a value stays as it is, and so do a header and an error's words with a part of one", async () => {
    for (const part of [TOKEN.slice(0, -1), `${TOKEN.slice(0, -1)}Z`]) {
      expect(await hide(BEARER, `value: ${part}`)).toBe(`value: ${part}`);
      const got = sendOver(connection(BEARER), async () => { throw new EgressError("HTTP_FAILED", `bad ${part}`, true); }, REQUEST);
      await expect(got).rejects.toMatchObject({ message: `bad ${part}` });
    }
  });

  it("a real server's answer that goes on past the limit, with a right part and a wrong one", async () => {
    let said = "";
    const server = http.createServer((_, response) => { response.write(said.slice(0, 100)); setTimeout(() => response.end(said.slice(100) + ".".repeat(100_000)), 10); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(null)));
    try {
      const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`);
      for (const [text, shown] of [[TOKEN.slice(0, 20), TOKEN.slice(0, 20)], [`${TOKEN.slice(0, 19)}Z`, `${TOKEN.slice(0, 19)}Z`], [TOKEN, "[hidden]"]] as const) {
        said = "x".repeat(200 - 20) + text;
        const got = await sendOver(connection(BEARER), createEgressSender(), { ...REQUEST, url, allowPrivate: true, maxBytes: 200 });
        expect([got.body.toString().replace(/^x+/, ""), got.bytes, got.truncated]).toEqual([shown, 200, true]);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("an attachment is judged by what was sent, and a tracker's answer that is too large says the same for both", async () => {
    const jira = connection(BEARER, { kind: "jira", deployment: "cloud", target: { origin: "https://acme.atlassian.net", basePath: "" } });
    const reading = (body: string): EgressSender => async ({ maxBytes }) => answer(Buffer.from(body).subarray(0, maxBytes), { truncated: Buffer.byteLength(body) > maxBytes, headers: { "content-type": "text/plain" } });
    const file = (body: string) => fetchAttachment(jira, attachmentPolicy(jira), reading(body), "https://acme.atlassian.net/rest/api/3/attachment/content/1", { maxBytes: 100, timeoutMs: 1_000, deadlineAt: null, listed: true });
    const part = TOKEN.slice(0, 20);
    for (const guess of [part, `${part.slice(0, -1)}Z`]) {
      expect(await file("x".repeat(80) + guess)).toMatchObject({ ok: true, body: Buffer.from("x".repeat(80) + guess) });
      expect(await file("x".repeat(81) + guess)).toEqual({ ok: false, reason: "too-large" });
      await expect(trackerRequester(connection(BEARER, { kind: "github" }), reading("x".repeat(2 * 1_048_576 - 20 + 1) + guess), 1_000)({ method: "GET", path: "/x" })).rejects.toMatchObject({ code: "ISSUE_TRACKER_ANSWER_TOO_LARGE" });
    }
    // A value taken out makes a file shorter, and still it was too long.
    for (const length of [101, 105]) expect(await file(TOKEN + "x".repeat(length - TOKEN.length))).toEqual({ ok: false, reason: "too-large" });
  });
});

describe("[TC-PDMCP-563] each part of a value that a server may repeat alone is hidden, and JSON stays JSON", () => {
  it("a cookie, a named value, and what follows any scheme", async () => {
    const cases: [Record<string, string>, string, string][] = [
      [{ Cookie: 'session=abcdefghijkl; theme=dark; pref="quoted value"; csrf=a%2Fb%3Dcdefgh' }, "abcdefghijkl|dark|quoted value|a%2Fb%3Dcdefgh|a/b=cdefgh", "[hidden]|dark|[hidden]|[hidden]|[hidden]"],
      [{ Cookie: "session=abc,def=ghi+jkl==" }, "<abc,def=ghi+jkl==>", "<[hidden]>"],
      [{ "X-Auth": "ApiKey abcdefghijkl" }, "bad key abcdefghijkl", "bad key [hidden]"],
      [{ Authorization: 'Token token="abcdefghijkl"' }, "bad abcdefghijkl", "bad [hidden]"],
      [{ Authorization: 'Token token="abc\\"defghijk", id=12' }, 'bad abc"defghijk', "bad [hidden]"],
      [{ Authorization: 'OAuth oauth_token="kkkkkkkk1", oauth_signature="c2lnbmF0dXJl%3D"' }, "kkkkkkkk1 c2lnbmF0dXJl= c2lnbmF0dXJl%3D", "[hidden] [hidden] [hidden]"],
      [{ "X-Hook": "https://hooks.example.test/x?key=abcdefghijkl&v=1" }, "key abcdefghijkl", "key [hidden]"],
      [{ Authorization: "Custom user=robot;pw=0123abcdefg" }, '{"pw":"0123abcdefg","user":"robot"}', '{"pw":"[hidden]","user":"robot"}'],
    ];
    for (const [headers, body, shown] of cases) expect(await hide(headers, body)).toBe(shown);
  });

  it("not a part that is short, a date or a media type, and not the words of a program's name", async () => {
    const body = "dark 2022-11-28 application/json workflow";
    expect(await hide({ Cookie: "theme=dark; since=2022-11-28", "X-Want": "type=application/json", "User-Agent": "Acme workflow" }, body)).toBe(body);
    expect(await hide({ "User-Agent": "Acme workflow" }, "by Acme workflow")).toBe("by [hidden]");
  });

  it("not the attributes of a cookie, and not a name or words where nothing says that they are a secret", async () => {
    const body = "/api/v3/repos api.github.com acme/app Platform workflows Strict-Transport HttpOnly acme-platform-2024 Wed, 21 Oct 2026 07:28:00 GMT";
    for (const headers of [
      { Cookie: "sid=k3J9xQ2mV7wL; Path=/api/v3/repos; DOMAIN=api.github.com; expires=Wed, 21 Oct 2026 07:28:00 GMT; Max-Age=86400000; SameSite=Strict-Transport; HttpOnly; Secure" },
      { Cookie: "repo=acme/app; project=acme-platform-2024; encoded=acme%2Fapp" },
      { "X-Org": "Acme Platform" },
      { "X-Scope": "repo=acme/app, path=/api/v3/repos" },
      { "X-Author": "Acme workflows" },
    ] as Record<string, string>[]) expect([headers, await hide(headers, body)]).toEqual([headers, body]);
    // The same words where a name or a scheme says so, and anything that is not only words.
    for (const [headers, secret] of [
      [{ Cookie: "session=acme-platform" }, "acme-platform"], [{ Cookie: "JSESSIONID=platform" }, "platform"], [{ Cookie: "connect.sid=platform" }, "platform"],
      [{ Cookie: "x=k3J9xQ2mV7wL; Path=/" }, "k3J9xQ2mV7wL"], [{ Cookie: "x=kqzvtmplwxyabdcef" }, "kqzvtmplwxyabdcef"], [{ Cookie: "platform; Path=/x" }, "platform"],
      [{ "X-Anything": "Token platform" }, "platform"], [{ "X-Anything": "ApiKey platform" }, "platform"], [{ "X-Auth": "Acme Platform" }, "Platform"], [{ Authorization: "SSWS platform" }, "platform"],
      [{ "X-Org": "Acme 0a1b2c3d4e" }, "0a1b2c3d4e"], [{ "X-Org": "Acme Platform" }, "Acme Platform"], [{ "X-Scope": "password=platform" }, "platform"], [{ "X-Scope": "id=8f3a9c1b-2d4e" }, "8f3a9c1b-2d4e"],
    ] as [Record<string, string>, string][]) expect([headers, await hide(headers, `<${secret}>`)]).toEqual([headers, "<[hidden]>"]);
  });

  it("nothing of an ordinary answer of GitHub or Jira, with the headers that are commonly stored", async () => {
    const github = JSON.stringify({
      id: 1296269, node_id: "MDEwOlJlcG9zaXRvcnkxMjk2MjY5", name: "app", full_name: "acme/app", owner: { login: "acme-platform", id: 12345678, type: "Organization", url: "https://api.github.com/users/acme-platform" },
      html_url: "https://github.com/acme/app", description: "The Platform of Acme: a workflow for tokens, keys and basic authorization", created_at: "2022-11-28T19:01:12Z", default_branch: "main",
      labels: [{ name: "platform" }, { name: "application/vnd.github+json" }], user: { login: "robot", email: "robot@example.test" }, documentation_url: "https://docs.github.com/rest?apiVersion=2022-11-28", body: "pdmux-workflow/1.0 said \"Bearer\"",
    });
    const jira = JSON.stringify({
      expand: "renderedFields,names,schema", id: "10002", self: "https://acme.atlassian.net/rest/api/3/issue/10002", key: "OPS-1",
      fields: { summary: "Platform login fails", issuetype: { name: "Bug" }, reporter: { accountId: "5b10a2844c20165700ede21g", emailAddress: "robot@example.test", displayName: "Robot Platform", timeZone: "Europe/Berlin" }, status: { name: "In Progress" }, created: "2022-11-28T10:00:00.000+0000", labels: ["workflow"], description: { type: "doc", version: 1, content: [{ type: "text", text: "Authorization: Basic does not work" }] } },
    });
    const stored: Record<string, string>[] = [
      BEARER, { Authorization: "token ghp_0MadeUp0Token0For0Tests" }, BASIC,
      { Accept: "application/vnd.github+json" }, { Accept: "application/vnd.github.v3.raw+json, application/json;q=0.9" }, { "X-GitHub-Api-Version": "2022-11-28" },
      { "User-Agent": "Acme workflow" }, { "User-Agent": "pdmux-workflow/2.0 (Platform; +https://example.test)" }, { "X-Org": "Acme Platform" }, { "X-Atlassian-Token": "no-check" }, { "Content-Type": "application/json; charset=utf-8" },
      { Cookie: "_gh_sess=k3J9xQ2mV7wL%2Babc; logged_in=yes; tz=Europe%2FBerlin; org=acme-platform; Path=/; Domain=github.com" },
    ];
    for (const headers of [...stored, Object.assign({}, ...stored) as Record<string, string>]) for (const body of [github, jira]) expect([headers, await hide(headers, body)]).toEqual([headers, body]);
  });

  const ID = { "X-Account": "12345678" };
  const pretty = JSON.stringify({ id: 12345678, list: [1, 12345678, -12345678], last: 12345678 }, null, 2);
  const hiddenPretty = { id: "[hidden]", list: [1, "[hidden]", "[hidden]"], last: "[hidden]" };

  it("a value of digits within a string, and as a number of JSON within JSON", async () => {
    for (const text of ["1,12345678,2", "[12345678]", 'say "hi, 12345678', "12345678", "a\n12345678,", "C:\\12345678\\", ':"12345678"', "\\\\,12345678,", "\u000112345678", "\u00e912345678"]) {
      const shown = JSON.parse(await hide(ID, JSON.stringify({ text, after: 12345678 }))) as { text: string; after: string };
      expect([text, shown.text.includes("12345678"), shown.text.includes("[hidden]"), shown.after]).toEqual([text, false, true, "[hidden]"]);
    }
    const twice = JSON.parse(await hide(ID, JSON.stringify({ a: 'odd " one', b: pretty, c: 12345678 }))) as { b: string; c: string };
    expect([JSON.parse(twice.b), twice.c]).toEqual([hiddenPretty, "[hidden]"]);
    const thrice = JSON.parse(await hide(ID, JSON.stringify([JSON.stringify([pretty, 12345678])]))) as string[];
    const [inner, number] = JSON.parse(thrice[0]!) as string[];
    expect([JSON.parse(inner!), number]).toEqual([hiddenPretty, "[hidden]"]);
    // Quotes that are written as codes.
    const coded = JSON.stringify({ b: JSON.stringify({ s: "1,2", id: 12345678 }) }).replaceAll('\\"', "\\u0022");
    expect(JSON.parse((JSON.parse(await hide(ID, coded)) as { b: string }).b)).toEqual({ s: "1,2", id: "[hidden]" });
    expect(JSON.parse(await hide(ID, "12345678"))).toBe("[hidden]");
    expect(JSON.parse(await hide({ "X-Ids": "12345678, 87654321" }, "[12345678, 87654321]"))).toEqual(["[hidden]"]);
    expect(hiderOf(ID).text("12345678")).toBe("[hidden]");
  });

  it("a value whose letters are also those of an escape", async () => {
    for (const [value, body] of [["12345678", String.raw`{"a":"\u0012345678","b":1}`], ["0abcdefg1", String.raw`{"a":"\u0020abcdefg1"}`], ["secret-1\\", String.raw`{"a":"secret-1\n","b":"secret-1\u0041","c":"secret-1\"x"}`], ["secret\\u00", String.raw`{"a":"secret\u0041"}`]] as const) {
      const shown = await hide({ "X-Key": value }, body);
      expect([value, Object.keys(JSON.parse(shown) as object), shown.includes("[hidden]")]).toEqual([value, Object.keys(JSON.parse(body) as object), true]);
    }
  });

  it("whatever stands around it, in any depth", async () => {
    // A row of numbers that is the same in every run.
    let seed = 7;
    const next = (below: number): number => { seed = (seed * 48_271) % 2_147_483_647; return seed % below; };
    const pieces = ["12345678", "12345678", ",", ":", "[", "]", "{", "}", " ", "\n", "\t", '"', "\\", "n", "u00", "-", ".", "e", "\u00e9", "\u0001"];
    const text = (): string => Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join("");
    const make = (depth: number): unknown => {
      const kind = next(5);
      if (depth === 0 || kind === 0) return next(2) ? 12345678 : text();
      if (kind === 1) return JSON.stringify(make(depth - 1), null, next(2) * 2);
      if (kind === 2) return Object.fromEntries(Array.from({ length: next(3) }, () => [text(), make(depth - 1)]));
      return Array.from({ length: next(4) }, () => make(depth - 1));
    };
    for (let nth = 0; nth < 4_000; nth += 1) {
      const body = JSON.stringify([make(4), 12345678], null, next(2) * 2);
      const shown = await hide(ID, body);
      expect(shown).not.toContain("12345678");
      let read: unknown[] | null = null;
      try { read = JSON.parse(shown) as unknown[]; } catch { /* told below */ }
      expect([body, shown, read?.at(-1)]).toEqual([body, shown, "[hidden]"]);
    }
  });
});

describe("[TC-PDMCP-564] a value that an API key entered changes nothing about how a person's is hidden", () => {
  const VALUE = "ghp_0MadeUp0Token0For0Tests";
  const LEFT = "left.side.of.it.";
  const RIGHT = ".right.side.of.it";
  const KEY = "key-1";
  const PERSONS = { Authorization: `Bearer ${VALUE}` };
  /** The connection of a person, and the same with one more value, which a key entered. */
  const beside = (persons: Record<string, string>, value?: string): ResolvedConnection =>
    connection({ ...persons, ...(value === undefined ? {} : { "X-Own": value }) }, value === undefined ? {} : { enteredBy: new Map([["x-own", KEY]]) });
  const shown = async (over: ResolvedConnection, body: string | Buffer, maxBytes = 65_536, type = "text/plain"): Promise<Record<string, unknown>> => {
    const whole = Buffer.from(body);
    const send: EgressSender = async (request) => answer(whole.subarray(0, request.maxBytes), { truncated: whole.length > request.maxBytes, headers: { "content-type": type, "x-request-id": whole.length > 1_000 ? "" : whole.toString("latin1") } });
    return responseOutput(await sendOver(over, send, { ...REQUEST, maxBytes }));
  };
  /** What overlaps `value` between `left` and `right`: into its start, into its end, around it and within it. Never one that stands whole beside it. */
  const overlapping = (left: string, value: string, right: string): string[] => {
    const lengths = [1, 2, 3, 5, 8, 13, value.length - 1].filter((length) => length < value.length);
    return [
      ...lengths.flatMap((length) => [left.slice(-9) + value.slice(0, length), value.slice(-length) + right.slice(0, 9), left.slice(-2) + value + right.slice(0, length), value.slice(length), value.slice(0, -length)]),
      left.slice(-9) + value, value + right.slice(0, 9), left + value + right, value,
      ...[1, 4, 9].map((length) => value.slice(length, -length)),
    ];
  };

  const written: Record<string, [Record<string, string>, string, string]> = {
    "as sent": [PERSONS, VALUE, VALUE],
    "with its scheme": [PERSONS, `Bearer ${VALUE}`, `Bearer ${VALUE}`],
    "in base64": [PERSONS, Buffer.from(VALUE).toString("base64"), VALUE],
    "percent-encoded": [PERSONS, percent(VALUE), VALUE],
    "escaped for JSON": [PERSONS, unicode(VALUE), VALUE],
    "a Basic value": [BASIC, BASIC.Authorization.slice(6), PAIR],
    "the password of one": [BASIC, PASSWORD, PASSWORD],
  };
  for (const [what, [persons, inAnswer, means]] of Object.entries(written)) {
    it(`whatever the key's value overlaps, whole and at every cut: ${what}`, async () => {
      const text = `${LEFT}${inAnswer}${RIGHT}`;
      const plain = await shown(beside(persons), text);
      // The person's value is gone, and nothing of what stands beside it.
      expect(String(plain.text).startsWith(LEFT) && String(plain.text).endsWith(RIGHT)).toBe(true);
      expect(String(plain.text)).toContain("[hidden]");
      // What the person's value alone gives at each cut, read once: every value of a key is held against it.
      const cuts: Array<{ cut: number; body: string; alone: Record<string, unknown> }> = [];
      for (let cut = LEFT.length - 3; cut <= text.length; cut += 3) for (const body of [text, text + ".".repeat(20_000)]) {
        cuts.push({ cut, body, alone: await shown(beside(persons), body, cut) });
      }
      for (const own of new Set([...overlapping(LEFT, inAnswer, RIGHT), ...overlapping(LEFT, means, RIGHT)])) {
        // A value as a key can store it, sent as it is and as a token.
        if (own.trim() !== own || own.length < HIDDEN_VALUE_MIN) continue;
        for (const value of [own, `Token ${own}`]) {
          const over = beside(persons, value);
          expect([value, await shown(over, text)]).toEqual([value, plain]);
          expect([value, await shown(over, JSON.stringify({ a: `${LEFT}${means}${RIGHT}`, b: 1 }), 65_536, "application/json")]).toEqual([value, await shown(beside(persons), JSON.stringify({ a: `${LEFT}${means}${RIGHT}`, b: 1 }), 65_536, "application/json")]);
        }
        for (const { cut, body, alone } of cuts) expect([own, cut, await shown(beside(persons, own), body, cut)]).toEqual([own, cut, alone]);
      }
    });
  }

  it("an error's words, and a number that a person's value stands in", async () => {
    const failing: EgressSender = async () => { throw new EgressError("HTTP_FAILED", `${LEFT}${VALUE}${RIGHT}`, true); };
    for (const own of [undefined, ...overlapping(LEFT, VALUE, RIGHT)]) {
      if (own !== undefined && own.length < HIDDEN_VALUE_MIN) continue;
      await expect(sendOver(beside(PERSONS, own), failing, REQUEST)).rejects.toMatchObject({ message: `${LEFT}[hidden]${RIGHT}` });
    }
    const number = { "X-Account": "12345678" };
    for (const own of [undefined, "99912345", "45678555", "99912345678555", "999123456", "12345678"]) {
      expect((await shown(beside(number, own), '{"a":99912345678555,"b":"x12345678y"}', 65_536, "application/json")).json).toEqual({ a: "[hidden]", b: "x[hidden]y" });
    }
  });

  it("where only the first letters of a person's value would be read, all of it is", async () => {
    // Much longer than the key's, whose own need would end the reading within it.
    const long = { "X-Key": `k7${"Qz3x".repeat(1_000)}` };
    const LIMIT = 512;
    const body = `${".".repeat(LIMIT - 4)}abcdefgh${long["X-Key"]}${".".repeat(300_000)}`;
    const plain = await shown(beside(long), body, LIMIT);
    for (const letter of ["k", "z"]) expect([letter, await shown(beside(long, `abcdefgh${letter}`), body, LIMIT)]).toEqual([letter, plain]);
  });

  it("the key's own value is hidden where it stands whole beside a person's, and says nothing of what was in that", async () => {
    const own = "own-value-of-the-key";
    expect((await shown(beside(PERSONS, own), `${own}${VALUE}${own} ${own} ${VALUE}`)).text).toBe("[hidden][hidden][hidden] [hidden] [hidden]");
    expect((await shown(beside(PERSONS, own), `<${Buffer.from(own).toString("base64")}|${VALUE}>`)).text).toBe("<[hidden]|[hidden]>");
    // A quote in the person's value would else be seen in how the number after it is written.
    for (const secret of ['ab"cdefgh1', "ab-cdefgh1"]) {
      const body = JSON.stringify({ a: `[1,${secret},87654321,2]` });
      expect(await (hiderOf({ "X-Key": secret, "X-Own": "87654321" }, new Map([["x-own", KEY]])).bytes(Buffer.from(body), body.length)).then(String)).toBe(String.raw`{"a":"[1,[hidden],\"[hidden]\",2]"}`);
    }
  });

  it("the time grows with the answer, also with a hit of a person's at every few letters", async () => {
    const over = hiderOf({ "X-Key": "12345678", "X-Own": "abcdefgh" }, new Map([["x-own", KEY]]));
    for (const body of ["12345678abcdefgh,".repeat(60_000), "12345678abcdefg,".repeat(65_000), `["${"12345678,".repeat(110_000)}abcdefgh"]`]) {
      const started = performance.now();
      const got = (await over.bytes(Buffer.from(body), body.length)).toString();
      const ms = performance.now() - started;
      if (process.env.PDMUX_TIMES) console.log(`two origins: ${ms.toFixed(0)} ms`);
      expect(ms).toBeLessThan(5_000);
      expect(got).not.toMatch(/12345678|abcdefgh/);
    }
  });
});

describe("[TC-PDMCP-558] the time grows with the answer, whatever the answer and the values are", () => {
  /**
   * ⚠ THE BOUND TELLS A SQUARE FROM A LINE. Measured (2026-12-25, Linux x64, Bun 1.4.4): the slowest case takes
   * about 120 ms for 1 MiB. Looking for the values at every letter, or again in each row of digits, takes minutes.
   */
  const BOUND_MS = 5_000;
  const MIB = 1_048_576;
  const long = `${"a".repeat(4_000)}b`;
  const cases: Record<string, [Record<string, string>, string]> = {
    "all but the last letter of a long value, over and over": [{ "X-Key": long }, "a".repeat(MIB)],
    "a value that overlaps itself at every letter": [{ "X-Key": "a".repeat(4_000) }, "a".repeat(MIB)],
    "digits with a value in between": [{ "X-Key": "12345678" }, "123456789".repeat(MIB / 9)],
    "backslashes, and digits between them": [{ "X-Key": "12345678" }, `["${`${"\\".repeat(9)}n12345678`.repeat(MIB / 18)}"]`],
    "digits within a string, each a number of its own": [{ "X-Key": "12345678" }, `["${",12345678  ".repeat(MIB / 11)}"]`],
    "backslashes": [{ "X-Key": `\\${"\\".repeat(2_000)}` }, "\\".repeat(MIB)],
    "a percent sign at every third letter": [BEARER, percent("a".repeat(MIB / 3))],
    "sixteen long values": [Object.fromEntries(Array.from({ length: 16 }, (_, nth) => [`X-Key-${nth}`, `Bearer ${String(nth).padStart(2, "0").repeat(2_000)}`])), "0101".repeat(MIB / 4)],
  };
  for (const [what, [headers, body]] of Object.entries(cases)) {
    it(what, async () => {
      const started = performance.now();
      await hide(headers, body);
      const ms = performance.now() - started;
      if (process.env.PDMUX_TIMES) console.log(`${what}: ${ms.toFixed(0)} ms`);
      expect(ms).toBeLessThan(BOUND_MS);
    });
  }

  it("finds a value on either side of the places where a long answer is parted", async () => {
    const body = Buffer.alloc(3 * MIB, ".");
    const written = Buffer.from(unicode(TOKEN));
    for (const at of [MIB - 90, 2 * MIB]) written.copy(body, at);
    const shown = (await hiderOf(BEARER).bytes(body, body.length)).toString();
    expect(shown.replaceAll(".", "")).toBe("[hidden][hidden]");
    expect(shown.length).toBe(3 * MIB - 2 * written.length + 2 * "[hidden]".length);
  });
});

describe("[TC-PDMCP-558] every way over a connection passes the hiding", () => {
  let server: http.Server | null = null;
  afterEach(async () => { await new Promise((resolve) => (server ? server.close(resolve) : resolve(null))); server = null; await cleanEngineRuns(); });

  it("a value split over the pieces of a real server's answer, in its body and its headers", async () => {
    server = http.createServer((request, response) => {
      const said = String(request.headers.authorization);
      response.writeHead(400, { "content-type": "text/plain", "x-request-id": said, "set-cookie": [`a=${said}`, "b=1"] });
      response.write(`invalid: ${said.slice(0, 11)}`);
      setTimeout(() => { response.write(said.slice(11, 20)); setTimeout(() => response.end(`${said.slice(20)}.`), 15); }, 15);
    });
    await new Promise((resolve) => server!.listen(0, "127.0.0.1", () => resolve(null)));
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`);
    const got = await sendOver(connection(BEARER), createEgressSender(), { ...REQUEST, url, allowPrivate: true });
    expect(got.body.toString()).toBe("invalid: [hidden].");
    expect(got.headers).toMatchObject({ "x-request-id": "[hidden]", "set-cookie": ["a=[hidden]", "b=1"] });
    // Read as far as the middle of the value.
    const cut = await sendOver(connection(BEARER), createEgressSender(), { ...REQUEST, url, allowPrivate: true, maxBytes: 24 });
    expect([cut.truncated, cut.body.toString()]).toEqual([true, "invalid: [hidden]"]);
  });

  it("an error's words, with its code, and a request that a dry run held back as it is", async () => {
    const failing = (error: unknown): EgressSender => async () => { throw error; };
    const refused = sendOver(connection(BEARER), failing(new EgressError("HTTP_FAILED", `parse error at ${TOKEN}`, true)), REQUEST);
    await expect(refused).rejects.toMatchObject({ code: "HTTP_FAILED", message: "parse error at [hidden]", sent: true });
    await expect(refused).rejects.toBeInstanceOf(EgressError);
    await expect(sendOver(connection(BEARER), failing(new Error(`bad ${TOKEN}`)), REQUEST)).rejects.toThrow("bad [hidden]");
    const held = drySender(async () => answer("{}"), { textMax: 64, told: () => undefined });
    await expect(sendOver(connection(BEARER), held, { ...REQUEST, method: "POST" })).rejects.toBeInstanceOf(NotSent);
  });

  it("the stored headers go with the request, and not to another address", async () => {
    const sent: Record<string, string>[] = [];
    const send: EgressSender = async ({ headers }) => { sent.push(headers); return answer(`<${TOKEN}>`); };
    for (const credentials of [true, false]) expect((await sendOver(connection(BEARER), send, REQUEST, { credentials })).body.toString()).toBe("<[hidden]>");
    expect(sent).toEqual([{ accept: "*/*", ...BEARER }, { accept: "*/*" }]);
  });

  it("a tracker's answer and its refusal", async () => {
    const tracker = connection(BEARER, { kind: "github" });
    const asking = (got: EgressResponse) => trackerRequester(tracker, async () => got, 1_000)({ method: "GET", path: "/x" });
    expect((await asking(answer(JSON.stringify({ body: `token ${TOKEN}` })))).json).toEqual({ body: "token [hidden]" });
    await expect(asking(answer(JSON.stringify({ message: `'${TOKEN}' is not a version` }), { status: 400 }))).rejects.toMatchObject({ code: "ISSUE_TRACKER_REFUSED", message: "The tracker refused the request (400): '[hidden]' is not a version" });
    // The list of labels that the workflow editor offers.
    const labels = await stageValues(tracker, { project: "acme/app" }, async () => answer(JSON.stringify([{ name: "bug" }, { name: "ghp_0MadeUp-label" }, { name: `x-${Buffer.from(TOKEN).toString("base64url")}` }])));
    expect(JSON.stringify(labels)).toContain("ghp_0MadeUp-label");
    expect(JSON.stringify(labels)).not.toContain(url64(TOKEN));
  });

  it("an attachment that is a text", async () => {
    const jira = connection(BASIC, { kind: "jira", deployment: "cloud", target: { origin: "https://acme.atlassian.net", basePath: "" } });
    const got = await fetchAttachment(jira, attachmentPolicy(jira), async () => answer(`log\n${PAIR}\nend`, { headers: { "content-type": "text/plain" } }), "https://acme.atlassian.net/rest/api/3/attachment/content/1", { maxBytes: 1_000, timeoutMs: 1_000, deadlineAt: null, listed: true });
    expect(got.ok && got.body.toString()).toBe("log\n[hidden]\nend");
  });

  for (const dryRun of [false, true]) {
    it(`what an http.request step of a ${dryRun ? "dry run" : "run"} keeps, and all that the run stores and logs`, async () => {
      const logged: string[] = [];
      const kept = { warn: console.warn, error: console.error, log: console.log };
      for (const name of ["warn", "error", "log"] as const) console[name] = (...said: unknown[]) => { logged.push(said.map(String).join(" ")); };
      try {
        const replies = [
          answer(JSON.stringify({ message: `Header value '${TOKEN}' is not supported`, again: Buffer.from(TOKEN).toString("base64") }), { status: 400, headers: { "content-type": "application/json", "x-request-id": TOKEN } }),
          new EgressError("HTTP_FAILED", `bad header ${TOKEN}`, true),
        ];
        const e = await saveFlow({
          connections: { resolve: async () => connection({ "X-GitHub-Api-Version": `Bearer ${TOKEN}` }) } as never,
          http: async () => { const next = replies.shift()!; if (next instanceof Error) throw next; return next; },
        });
        const call = (id: string) => ({ id, type: "http.request", config: { connection: "api", method: "GET", path: "/x" } });
        const { id } = await e.start(flow([call("first"), call("second")], [["start", "first"], ["first", "second", "failure"]]), {}, { dryRun });
        await e.settle();
        const rows = JSON.stringify([await e.db.query("SELECT * FROM workflow_steps"), await e.db.query("SELECT * FROM workflow_runs"), await e.service.getRun(ORG, id)]);
        expect(rows).toContain("Header value '[hidden]' is not supported");
        expect(rows).toContain("bad header [hidden]");
        for (const secret of [TOKEN, JSON.stringify(TOKEN).slice(1, -1), "0MadeUp", Buffer.from(TOKEN).toString("base64")]) for (const text of [rows, ...logged]) expect(text).not.toContain(secret);
      } finally {
        Object.assign(console, kept);
      }
    });
  }

  it("is the only place that sends a connection's headers", () => {
    const root = join(__dirname, "..");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !/\.(?:spec|fixture|d)\.ts$/.test(file));
    const having = (pattern: RegExp): string[] => files.filter((file) => pattern.test(readFileSync(join(root, file), "utf8"))).sort();
    // The one other reader makes a hash of them, to tell one account from another.
    expect(having(/\bconnection\.headers\b/)).toEqual(["issue-trackers/comment-author.ts"]);
    expect(having(/\bsendOver\(/)).toEqual(["http-connections/connection-send.ts", "issue-trackers/issue-save.ts", "issue-trackers/tracker.ts", "workflows/workflow-engine.ts"]);
    // Who reads the values at all: a further one belongs in this list only when it sends over a connection as these do.
    expect(having(/\b(?:connections\??|httpConnections)\.(?:resolve|resolveById)\(/)).toEqual(["mcp/record-tools.ts", "pdmux/pdmux.http.ts", "workflows/workflow-engine.ts"]);
  });
});
