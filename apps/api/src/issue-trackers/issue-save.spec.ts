import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { FILE_TRANSFER_CHUNK_BYTES } from "@pdmux/protocol";
import { ISSUE_SAVE_LIMITS, type TrackedIssueDetail } from "@pdmux/core";
import { AppException } from "../common/app-exception";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { hiderOf } from "../http-connections/hidden-values";
import { EgressError, type EgressRequest, type EgressResponse, type EgressSender } from "../http-connections/http-egress";
import { checkedFolder, attachmentPolicy, ATTACHMENT_REDIRECTS_MAX, fetchAttachment, issueMarkdown, savedFolder, savedName, SAVED_NAME_MAX_BYTES } from "./issue-save";
import { saveIssue, SaveSlots, saveSettings } from "./issue-save-step";
import { SAVE_TIMEOUT_MESSAGE, transferFingerprint, transferWriter, writeFiles, type SaveTransfers } from "./issue-save-write";
import { TrackerFailure } from "./tracker";

/** What is read past a limit to see a stored value whole (`connection-send.ts`). None of it is returned. */
const BEYOND = hiderOf({ authorization: "Bearer s3cret" }).beyond;

function conn(kind: "github" | "jira", base: string, overrides: Partial<ResolvedConnection> = {}): ResolvedConnection {
  const url = new URL(base);
  return {
    id: "c1", name: kind, target: { origin: url.origin, basePath: "" }, methods: ["GET"], headers: { authorization: "Bearer s3cret" },
    internal: false, kind, deployment: kind === "jira" ? "cloud" : null, siteUrl: null, ...overrides,
  };
}

const reply = (status: number, extra: Partial<EgressResponse> & { location?: string; type?: string } = {}): EgressResponse => ({
  status,
  headers: { ...(extra.location ? { location: extra.location } : {}), "content-type": extra.type ?? "application/octet-stream" },
  body: extra.body ?? Buffer.alloc(0),
  truncated: extra.truncated ?? false,
  address: "203.0.113.1",
});

/** A sender that answers each request in turn from `answers` and keeps what it was asked. */
function sender(answers: Array<EgressResponse | Error | ((request: EgressRequest) => EgressResponse)>): { send: EgressSender; asked: EgressRequest[] } {
  const asked: EgressRequest[] = [];
  const send: EgressSender = async (request) => {
    asked.push(request);
    const answer = answers[Math.min(asked.length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    if (typeof answer === "function") return answer(request);
    if (!answer) throw new Error("no answer");
    return answer;
  };
  return { send, asked };
}

const options: { maxBytes: number; timeoutMs: number; deadlineAt: number | null; listed?: boolean } = { maxBytes: 1_000, timeoutMs: 1_000, deadlineAt: null };
const run = (connection: ResolvedConnection, send: EgressSender, ref: string, extra: Partial<typeof options> = {}) =>
  fetchAttachment(connection, attachmentPolicy(connection), send, ref, { ...options, ...extra });

describe("[TC-PDFLOW-227] an attachment's name becomes a file name that stays under attachments/", () => {
  it("takes out separators, dots, control and direction characters and numbers every name", () => {
    expect(savedName(1, "../../etc/passwd")).toBe("1-passwd");
    expect(savedName(2, "a\\b\\c.txt")).toBe("2-c.txt");
    expect(savedName(3, ".hidden")).toBe("3-hidden");
    expect(savedName(4, "...")).toBe("4-file");
    expect(savedName(5, "")).toBe("5-attachment");
    expect(savedName(6, "re\u202Epo\u0007rt\u200F.txt")).toBe("6-report.txt");
    expect(savedName(7, "what?:*\"<>|.txt")).toBe("7-what_______.txt");
    expect(savedName(8, "name.  ")).toBe("8-name");
  });

  it("cuts a long name at 200 bytes of UTF-8 on a code point, and keeps equal names apart by number", () => {
    // 300 Hangul characters are 900 bytes (and 90 of them would be 277 bytes): the cap is bytes, not UTF-16 units.
    const hangul = savedName(50, "\uac00".repeat(300));
    expect(Buffer.byteLength(hangul)).toBeLessThanOrEqual(SAVED_NAME_MAX_BYTES);
    expect(hangul).toBe(`50-${"\uac00".repeat(65)}`);
    // An emoji is not a letter, so it becomes `_`; what is cut is whole characters either way.
    const emoji = savedName(9, "\u{1F600}".repeat(500));
    expect(emoji).toBe(`9-${"_".repeat(SAVED_NAME_MAX_BYTES - 2)}`);
    expect(savedName(1, "same.txt")).not.toBe(savedName(2, "same.txt"));
    for (const name of ["a/b", "..", "x".repeat(1_000), "\u0000\u0001"]) expect(savedName(1, name)).toMatch(/^1-[^/\\:\u0000-\u001f]+$/);
  });

  it("[TC-PDFLOW-245] keeps letters, digits and . _ - and space; every other character becomes _, invisible ones are removed, a name never starts with a dot", () => {
    expect(savedName(1, "$(rm -rf ~).txt")).toBe("1-__rm -rf __.txt");
    expect(savedName(2, "a;b&c|d`e'f\"g*h?i[j]{k}l~m#n!o%p^q=r+s,t@u")).toMatch(/^2-[\p{L}\p{N}._ -]+$/u);
    // Zero-width, joiner, direction and BOM characters (\p{Cf}) are removed, so they hide nothing.
    expect(savedName(3, "re\u200Bpo\u200D\uFEFFrt\u202E.txt")).toBe("3-report.txt");
    // The transfer's own reserved prefix cannot be written: dots lead nothing, and the number leads the name.
    expect(savedName(4, ".pdmux-transfer-abc")).toBe("4-pdmux-transfer-abc");
    expect(savedName(5, ".pdmux-file-transfers")).not.toMatch(/^\./);
    for (const name of ["\u200B.bashrc", "\uFEFF..x", " .profile"]) expect(savedName(1, name)).toMatch(/^1-[^.]/);
    // Combining marks stay, so a script that needs them is not turned into underscores (Devanagari: letters, a virama, vowel signs).
    expect(savedName(7, "\u0928\u092E\u0938\u094D\u0924\u0947.txt")).toBe("7-\u0928\u092E\u0938\u094D\u0924\u0947.txt");
    expect(savedName(6, "caf\u00e9.txt")).toBe(savedName(6, "cafe\u0301.txt"));
  });
});

describe("[TC-PDFLOW-228] a rendered folder is a path under the home folder or the step fails", () => {
  it("refuses an absolute path, .., empty parts, a dot-led part and a too long path", () => {
    for (const bad of ["", "/etc", "a/../b", "..", "a//b", "a/./b", "x".repeat(ISSUE_SAVE_LIMITS.folder + 1), ".pdmux-file-transfers/x", "a/.pdmux-transfer-1", ".bashrc.d", "a/.config", "a/.b/c", "\u200B.bashrc.d", "a/\u202E.x", "a/\u0000"]) {
      expect(savedFolder(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(savedFolder(" issues/a ")).toBe("issues/a");
  });

  it("[TC-PDFLOW-228] cleans each part by the rule for names: shell characters, direction changes and zero-width characters from a rendered value", () => {
    expect(savedFolder("notes/$(id)/a`b`/*")).toBe("notes/__id_/a_b_/_");
    expect(savedFolder("notes/an\u202Ena/b\u200Bc/d\uFEFFe")).toBe("notes/anna/bc/de");
    expect(savedFolder("notes/acme/app#12")).toBe("notes/acme/app_12");
    expect(savedFolder("a\\b/C:x")).toBe("a_b/C_x");
    expect(savedFolder("notes/\u0928\u092E\u0938\u094D\u0924\u0947")).toBe("notes/\u0928\u092E\u0938\u094D\u0924\u0947");
  });
});

describe("[TC-PDFLOW-437] a folder part is one a desktop system keeps: at most 255 bytes, not a reserved name, no trailing dot", () => {
  it("measures a part in bytes of UTF-8, not in UTF-16 units", () => {
    const cjk = (count: number): string => "\u6f22".repeat(count);
    expect(savedFolder(cjk(85))).toBe(cjk(85));
    expect(savedFolder(cjk(86))).toBeNull();
    expect(checkedFolder(cjk(86))).toEqual({ problem: expect.stringContaining("255 bytes") });
  });

  it("refuses the names Windows reserves, with or without an extension, and a part ending in a dot, and says why", () => {
    for (const bad of ["notes/CON", "COM\u00b9", "lpt\u00b3", "CON .txt", "nul  .txt", "a/Aux .tar.gz", "con", "a/Prn.txt", "AUX", "a/nul.tar.gz", "COM1", "x/lpt9", "COM0", "notes/a.", "notes/a ./b", "notes/a../b"]) {
      expect(savedFolder(bad), bad).toBeNull();
      expect(checkedFolder(bad), bad).toEqual({ problem: expect.any(String) });
    }
    for (const fine of ["notes/CONSOLE", "COM10", "a/console.log", "notes/lpt", "a.b"]) expect(savedFolder(fine), fine).toBe(fine);
    expect((checkedFolder("notes/CON") as { problem: string }).problem).toContain("reserve");
    expect((checkedFolder("notes/a.") as { problem: string }).problem).toContain("ends in a dot");
  });
});

describe("[TC-PDFLOW-229] issue.md: the issue as text, comments oldest first, cut on a character", () => {
  const detail = (overrides: Partial<TrackedIssueDetail> = {}): TrackedIssueDetail => ({
    kind: "github", key: "acme/app#12", number: 12, title: "Crash on start", body: "It crashes.\n\nSteps: 1, 2.", bodyTruncated: false,
    url: "https://github.com/acme/app/issues/12", labels: ["bug", "ui"], state: "open", author: "octo", createdAt: null, updatedAt: null, authorId: "octo", assignee: "hana", assigneeId: "hana", connectionAccount: "hana",
    commentCount: 2, comments: [
      { id: "1", author: "ann", authorId: "ann", byApp: false, byConnection: false, createdAt: "2026-12-11T18:03:22Z", body: "first words", bodyTruncated: false },
      { id: "2", author: "bob", authorId: "bob", byApp: false, byConnection: false, createdAt: "2026-12-11T19:05:46Z", body: "second words", bodyTruncated: false },
    ], commentsOmitted: 0, attachments: null, attachmentsOmitted: 0, ...overrides,
  });

  it("has the title, URL, status, labels, assignee, the whole description and the comments with author and time", () => {
    const { text, cut } = issueMarkdown(detail());
    expect(cut).toBe(false);
    for (const part of ["# Crash on start", "acme/app#12", "https://github.com/acme/app/issues/12", "Status: open", "Labels: bug, ui", "Assignee: hana", "It crashes.\n\nSteps: 1, 2.", "ann, 2026-12-11T18:03:22Z", "bob, 2026-12-11T19:05:46Z"]) expect(text).toContain(part);
    expect(text.indexOf("first words")).toBeLessThan(text.indexOf("second words"));
  });

  it("is cut at its size on a whole character and says so", () => {
    const big = detail({ body: "\u{1F600}".repeat(400_000) });
    const { text, cut } = issueMarkdown(big);
    expect(cut).toBe(true);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(ISSUE_SAVE_LIMITS.markdownBytes);
    expect(text).toContain("[pdmux cut this file at its size limit.]");
    expect(text).not.toContain("\uFFFD");
    expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text);
    expect(issueMarkdown(detail({ title: "x\ny", body: "\uD800" })).text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe("[TC-PDFLOW-230] where an attachment may come from is decided by the connection, in one place", () => {
  const allowed = (connection: ResolvedConnection, url: string): boolean => attachmentPolicy(connection).allows(new URL(url));

  it("github.com: its own pages and the redirect hosts that were measured or documented, https only", () => {
    const c = conn("github", "https://api.github.com");
    for (const url of ["https://github.com/user-attachments/files/1/a.txt", "https://objects.githubusercontent.com/x", "https://github-production-user-asset-6210df.s3.amazonaws.com/x", "https://private-user-images.githubusercontent.com/x", "https://user-images.githubusercontent.com/x"]) expect(allowed(c, url)).toBe(true);
    for (const url of ["http://github.com/user-attachments/files/1/a", "https://evil.example/x", "https://objects.githubusercontent.com.evil.example/x", "https://github.com@evil.example/x", "https://u:p@github.com/x", "https://objects.githubusercontent.com:8443/x", "https://api.github.com.evil.example/x"]) expect(allowed(c, url)).toBe(false);
  });

  it("an Enterprise Server: only its own origin", () => {
    const c = conn("github", "https://ghe.example.test");
    expect(allowed(c, "https://ghe.example.test/user-attachments/files/1/a")).toBe(true);
    expect(allowed(c, "https://objects.githubusercontent.com/x")).toBe(false);
  });

  it("Jira: its own origin and its site; Cloud also Atlassian's media host; Data Center nothing more", () => {
    const cloud = conn("jira", "https://api.atlassian.com", { siteUrl: "https://acme.atlassian.net" });
    expect(allowed(cloud, "https://acme.atlassian.net/rest/api/3/attachment/content/1")).toBe(true);
    expect(allowed(cloud, "https://api.media.atlassian.com/file/1")).toBe(true);
    expect(allowed(cloud, "https://other.atlassian.net/x")).toBe(false);
    const dc = conn("jira", "https://jira.example.test", { deployment: "datacenter" });
    expect(allowed(dc, "https://jira.example.test/secure/attachment/1/a")).toBe(true);
    expect(allowed(dc, "https://api.media.atlassian.com/file/1")).toBe(false);
  });

  it("a plain connection reaches only itself", () => {
    expect(allowed(conn("github", "https://x.example.test", { kind: "http" }), "https://objects.githubusercontent.com/x")).toBe(false);
  });
});

describe("[TC-PDFLOW-231] redirects: three at most, each to an allowed host over https, followed by hand", () => {
  const start = "https://github.com/user-attachments/files/1/a.txt";

  it("follows a redirect to an allowed host and returns the body and its media type", async () => {
    const { send, asked } = sender([reply(302, { location: "https://objects.githubusercontent.com/signed?x=1" }), reply(200, { body: Buffer.from("hello"), type: "Text/Plain; charset=utf-8" })]);
    const got = await run(conn("github", "https://api.github.com"), send, start);
    expect(got).toEqual({ ok: true, body: Buffer.from("hello"), mediaType: "text/plain" });
    expect(asked.map((request) => request.url.host)).toEqual(["github.com", "objects.githubusercontent.com"]);
  });

  it("refuses a redirect to a host that is not allowed, to http and to a login in the address, without asking it", async () => {
    for (const location of ["https://evil.example/x", "http://objects.githubusercontent.com/x", "https://u:p@objects.githubusercontent.com/x", "//evil.example/x"]) {
      const { send, asked } = sender([reply(302, { location }), reply(200, { body: Buffer.from("no") })]);
      expect(await run(conn("github", "https://api.github.com"), send, start)).toEqual({ ok: false, reason: "host-not-allowed" });
      expect(asked.length).toBe(1);
    }
  });

  it("gives up after the third redirect", async () => {
    const hops = Array.from({ length: ATTACHMENT_REDIRECTS_MAX + 2 }, () => reply(302, { location: "https://objects.githubusercontent.com/again" }));
    const { send, asked } = sender(hops);
    expect(await run(conn("github", "https://api.github.com"), send, start)).toEqual({ ok: false, reason: "fetch-failed" });
    expect(asked.length).toBe(4);
    expect(ATTACHMENT_REDIRECTS_MAX).toBe(3);
    const three = sender([reply(302, { location: "https://objects.githubusercontent.com/1" }), reply(302, { location: "https://objects.githubusercontent.com/2" }), reply(302, { location: "https://objects.githubusercontent.com/3" }), reply(200, { body: Buffer.from("ok") })]);
    expect((await run(conn("github", "https://api.github.com"), three.send, start)).ok).toBe(true);
  });

  it("refuses a first address that is not allowed and one that is not an address, and sends nothing", async () => {
    const { send, asked } = sender([reply(200, { body: Buffer.from("x") })]);
    for (const ref of ["https://evil.example/a", "http://github.com/user-attachments/files/1/a", "not a url", "file:///etc/passwd"]) expect(await run(conn("github", "https://api.github.com"), send, ref)).toEqual({ ok: false, reason: "host-not-allowed" });
    expect(asked.length).toBe(0);
  });
});

describe("[TC-PDFLOW-232] the connection's credentials go to its own API origin and nowhere else", () => {
  it("are sent to the API origin, and not on a redirect away from it, nor when it comes back", async () => {
    const jira = conn("jira", "https://jira.example.test", { deployment: "datacenter" });
    const { send, asked } = sender([
      reply(302, { location: "https://jira.example.test/secure/attachment/1/a" }),
      reply(302, { location: "https://api.media.atlassian.com/x" }),
      reply(200, { body: Buffer.from("x") }),
    ]);
    // Data Center allows no media host: the second hop is refused before it is asked.
    expect(await run(jira, send, "https://jira.example.test/rest/api/2/attachment/content/1", { listed: true })).toEqual({ ok: false, reason: "host-not-allowed" });
    expect(asked.map((request) => Boolean(request.headers.authorization))).toEqual([true, true]);

    const cloud = conn("jira", "https://acme.atlassian.net", { deployment: "cloud" });
    const hops = sender([
      reply(302, { location: "https://api.media.atlassian.com/x" }),
      reply(302, { location: "https://acme.atlassian.net/back" }),
      reply(200, { body: Buffer.from("x") }),
    ]);
    expect((await run(cloud, hops.send, "https://acme.atlassian.net/rest/api/3/attachment/content/1", { listed: true })).ok).toBe(true);
    expect(hops.asked.map((request) => Boolean(request.headers.authorization))).toEqual([true, false, false]);
  });

  it("are never sent to github.com's upload pages or the hosts behind them", async () => {
    const { send, asked } = sender([reply(302, { location: "https://objects.githubusercontent.com/s" }), reply(200, { body: Buffer.from("x") })]);
    await run(conn("github", "https://api.github.com"), send, "https://github.com/user-attachments/files/1/a");
    expect(asked.every((request) => Object.keys(request.headers).every((name) => name.toLowerCase() !== "authorization"))).toBe(true);
  });
});

describe("[TC-PDFLOW-232] an Enterprise Server serves pages and API from one origin: the token goes to API paths only, and only the issue's own repository's files are fetched", () => {
  const ghe = (): ResolvedConnection => conn("github", "https://ghe.example.test", { target: { origin: "https://ghe.example.test", basePath: "/api/v3" } });
  const policy = (issueKey: string | null = "acme/app#5") => attachmentPolicy(ghe(), issueKey);

  it("sends the credentials to /api/v3 paths and to no web path on the same origin", () => {
    const p = policy();
    expect(p.credentials(new URL("https://ghe.example.test/api/v3/repos/acme/app"))).toBe(true);
    expect(p.credentials(new URL("https://ghe.example.test/api/v3"))).toBe(true);
    for (const url of ["https://ghe.example.test/acme/app/files/1/a.txt", "https://ghe.example.test/user-attachments/files/1/a", "https://ghe.example.test/api/v3x/a", "https://other.example.test/api/v3/a"]) expect(p.credentials(new URL(url))).toBe(false);
  });

  it("allows /<owner>/<repo>/files/ of the issue's own repository, not another repository's, and not a page", () => {
    const p = policy();
    expect(p.allows(new URL("https://ghe.example.test/acme/app/files/12/a.txt"))).toBe(true);
    expect(p.allows(new URL("https://ghe.example.test/ACME/App/files/12/a.txt"))).toBe(true);
    expect(p.allows(new URL("https://ghe.example.test/user-attachments/files/1/a"))).toBe(true);
    for (const url of ["https://ghe.example.test/acme/secret/files/12/a.txt", "https://ghe.example.test/acme/app/settings", "https://ghe.example.test/%E0%A4%A/files/1/a"]) expect(p.allows(new URL(url))).toBe(false);
    expect(policy(null).allows(new URL("https://ghe.example.test/acme/app/files/12/a.txt"))).toBe(false);
  });

  it("downloads an own-repository file without the token, and another repository's file is never asked for", async () => {
    const mine = sender([reply(200, { body: Buffer.from("x") })]);
    const done = await fetchAttachment(ghe(), policy(), mine.send, "https://ghe.example.test/acme/app/files/12/a.txt", options);
    expect(done.ok).toBe(true);
    expect(Object.keys(mine.asked[0]?.headers ?? {}).map((name) => name.toLowerCase())).not.toContain("authorization");
    // A private file answers a login or a 404 without the token: it is skipped with a reason, not retried with the token.
    const needsLogin = sender([reply(404)]);
    expect(await fetchAttachment(ghe(), policy(), needsLogin.send, "https://ghe.example.test/acme/app/files/13/b.txt", options)).toEqual({ ok: false, reason: "fetch-failed" });
    const other = sender([reply(200, { body: Buffer.from("secret") })]);
    expect(await fetchAttachment(ghe(), policy(), other.send, "https://ghe.example.test/acme/private/files/1/s.txt", options)).toEqual({ ok: false, reason: "host-not-allowed" });
    expect(other.asked.length).toBe(0);
  });
});

describe("[TC-PDFLOW-231] a download that would start after the deadline is not started", () => {
  it("returns fetch-failed without asking, before the first hop and before a redirect's hop", async () => {
    const clock = { now: () => 1_000, sleep: async () => undefined };
    const none = sender([reply(200, { body: Buffer.from("x") })]);
    expect(await run(conn("github", "https://api.github.com"), none.send, "https://github.com/user-attachments/files/1/a", { deadlineAt: 1_000, clock } as never)).toEqual({ ok: false, reason: "fetch-failed" });
    expect(none.asked.length).toBe(0);
    let now = 500;
    const ticking = { now: () => now, sleep: async () => undefined };
    const hops = sender([() => { now = 2_000; return reply(302, { location: "https://objects.githubusercontent.com/s" }); }, reply(200, { body: Buffer.from("x") })]);
    expect(await run(conn("github", "https://api.github.com"), hops.send, "https://github.com/user-attachments/files/1/a", { deadlineAt: 1_000, clock: ticking } as never)).toEqual({ ok: false, reason: "fetch-failed" });
    expect(hops.asked.length).toBe(1);
  });
});

describe("[TC-PDFLOW-232] the credential goes only with an address the tracker's own API listed, never with one found in text", () => {
  const ghe = (): ResolvedConnection => conn("github", "https://ghe.example.test", { target: { origin: "https://ghe.example.test", basePath: "/api/v3" } });
  const hasAuth = (asked: EgressRequest[]): boolean[] => asked.map((request) => Object.keys(request.headers).some((name) => name.toLowerCase() === "authorization"));

  it("a link a commenter wrote under the API base path is fetched without the token", async () => {
    const { send, asked } = sender([reply(200, { body: Buffer.from("x") })]);
    const policy = attachmentPolicy(ghe(), "acme/app#5");
    await fetchAttachment(ghe(), policy, send, "https://ghe.example.test/api/v3/files/1/x.zip", options);
    expect(hasAuth(asked)).toEqual([false]);
  });

  it("through a save, GitHub's scanned links carry no token and Jira's listed ones do", async () => {
    const detail = (kind: "github" | "jira", source: "description" | "issue", ref: string): TrackedIssueDetail => ({ kind, key: kind === "github" ? "acme/app#5" : "OPS-5", number: 5, title: "t", body: "", bodyTruncated: false, url: null, labels: [], state: "open", author: null, createdAt: null, updatedAt: null, authorId: null, assignee: null, assigneeId: null, connectionAccount: null, commentCount: 0, comments: [], commentsOmitted: 0, attachmentsOmitted: 0, attachments: [{ name: "a.txt", size: null, mediaType: null, ref, source, commentId: null }] } as TrackedIssueDetail);
    const run1 = async (connection: ResolvedConnection, issue: TrackedIssueDetail) => {
      const { send, asked } = sender([reply(200, { body: Buffer.from("x") })]);
      await saveIssue({ connection, send, write: transferWriter(fakeTransfers().api), owner: OWNER, host: "build-1", timeoutMs: 1_000, deadlineAt: null }, issue, saveSettings({ attachments: true }, "f"));
      return hasAuth(asked);
    };
    expect(await run1(ghe(), detail("github", "description", "https://ghe.example.test/api/v3/files/1/x.zip"))).toEqual([false]);
    expect(await run1(ghe(), detail("github", "description", "https://ghe.example.test/acme/app/files/1/x.zip"))).toEqual([false]);
    const jira = conn("jira", "https://jira.example.test", { deployment: "datacenter" });
    expect(await run1(jira, detail("jira", "issue", "https://jira.example.test/rest/api/2/attachment/content/1"))).toEqual([true]);
  });
});

describe("[TC-PDFLOW-233] a private address is refused on every hop", () => {
  it("is a blocked-address answer, and an internal connection's leave applies to its own origin only", async () => {
    const blocked = sender([reply(302, { location: "https://objects.githubusercontent.com/s" }), new EgressError("HTTP_PRIVATE_ADDRESS", "private", false)]);
    expect(await run(conn("github", "https://api.github.com"), blocked.send, "https://github.com/user-attachments/files/1/a")).toEqual({ ok: false, reason: "blocked-address" });

    const internal = conn("jira", "https://jira.corp.test", { deployment: "datacenter", internal: true });
    const hops = sender([reply(302, { location: "https://jira.corp.test/secure/attachment/1/a" }), reply(200, { body: Buffer.from("x") })]);
    await run(internal, hops.send, "https://jira.corp.test/rest/api/2/attachment/content/1");
    expect(hops.asked.map((request) => request.allowPrivate)).toEqual([true, true]);

    const github = conn("github", "https://ghe.corp.test", { internal: true });
    const away = sender([reply(302, { location: "https://objects.githubusercontent.com/s" }), reply(200, { body: Buffer.from("x") })]);
    await run(conn("github", "https://api.github.com", { internal: true }), away.send, "https://github.com/user-attachments/files/1/a");
    // Its own origin may be private; a host a redirect named never is.
    expect(away.asked.map((request) => request.allowPrivate)).toEqual([true, false]);
    expect(attachmentPolicy(github).ownOrigins.has("https://ghe.corp.test")).toBe(true);
  });

  it("another failure is fetch-failed, and a non-2xx answer too", async () => {
    expect(await run(conn("github", "https://api.github.com"), sender([new EgressError("HTTP_TIMEOUT", "slow", true)]).send, "https://github.com/user-attachments/files/1/a")).toEqual({ ok: false, reason: "fetch-failed" });
    expect(await run(conn("github", "https://api.github.com"), sender([reply(404)]).send, "https://github.com/user-attachments/files/1/a")).toEqual({ ok: false, reason: "fetch-failed" });
  });
});

describe("[TC-PDFLOW-440] the media type kept is a plain type, and a name cut by bytes never ends in a dot or space", () => {
  it("keeps type/subtype in lower case without parameters, and drops anything else or longer than 100 characters", async () => {
    const connection = conn("github", "https://api.github.com");
    const ref = "https://github.com/user-attachments/files/1/a";
    for (const [type, expected] of [["Text/HTML; charset=utf-8", "text/html"], ["image/svg+xml", "image/svg+xml"], ["not a type", null], ["text/html, text/plain", null], ["a/b\u0000", null], [`text/${"x".repeat(100)}`, null], ["", null]] as const) {
      const got = await run(connection, sender([reply(200, { body: Buffer.from("x"), type })]).send, ref);
      expect(got, type).toMatchObject({ ok: true, mediaType: expected });
    }
  });

  it("strips a dot or a space the byte cut leaves at the end", () => {
    const name = `${"a".repeat(197)}. .b`;
    const saved = savedName(1, name);
    expect(saved).toBe(`1-${"a".repeat(197)}`);
    expect(Buffer.byteLength(saved, "utf8")).toBeLessThanOrEqual(SAVED_NAME_MAX_BYTES);
    expect(savedName(2, `${"\u6f22".repeat(65)}. x`).endsWith(".")).toBe(false);
  });
});

describe("[TC-PDFLOW-234] at most the limit and one byte are read, and no declared length is believed", () => {
  const ref = "https://github.com/user-attachments/files/1/a";

  it("asks the sender for limit + 1 bytes and drops a body that reached past the limit", async () => {
    const over = sender([reply(200, { body: Buffer.alloc(1_001), truncated: true })]);
    expect(await run(conn("github", "https://api.github.com"), over.send, ref)).toEqual({ ok: false, reason: "too-large" });
    expect(over.asked[0]?.maxBytes).toBe(1_001 + BEYOND);
    expect(BEYOND).toBeLessThan(2_000);
    const exact = sender([reply(200, { body: Buffer.alloc(1_000) })]);
    expect((await run(conn("github", "https://api.github.com"), exact.send, ref)).ok).toBe(true);
    const longer = sender([reply(200, { body: Buffer.alloc(1_001) })]);
    expect(await run(conn("github", "https://api.github.com"), longer.send, ref)).toEqual({ ok: false, reason: "too-large" });
  });

  it("a size the tracker declares only turns a download away: a small one does not shrink what is read", async () => {
    const connection = conn("github", "https://api.github.com");
    const { send } = sender([reply(200, { body: Buffer.alloc(2_000) })]);
    const detail = { kind: "github", key: "a/b#1", number: 1, title: "t", body: "", bodyTruncated: false, url: null, labels: [], state: "open", author: null, createdAt: null, updatedAt: null, authorId: null, assignee: null, assigneeId: null, connectionAccount: null, commentCount: 0, comments: [], commentsOmitted: 0, attachmentsOmitted: 0, attachments: [{ name: "a", size: 1, mediaType: null, ref, source: "description", commentId: null }] } as TrackedIssueDetail;
    const transfers = fakeTransfers();
    const settings = { ...saveSettings({ attachments: true }, "f"), maxFileBytes: 1_000 };
    const outcome = await saveIssue({ connection, send, write: transferWriter(transfers.api), owner: OWNER, host: "build-1", timeoutMs: 1_000, deadlineAt: null }, detail, settings);
    expect(outcome.skipped).toEqual([{ name: "1-a", reason: "too-large" }]);
    expect(outcome.saved.files).toEqual([]);
  });
});

const OWNER = { userId: "u1", organizationId: "o1", hostId: "h1" };

/**
 * A transfer service that records what it was asked and answers like the real one for a fresh folder. ⚠ Like the agent, it does
 * not make a folder for a file: a file whose folder was not committed as a directory entry first fails with FILES_TRANSFER_IO.
 */
function fakeTransfers(options: { conflict?: boolean; state?: string[] } = {}): { api: SaveTransfers; calls: string[]; chunks: Array<{ entry: string; offset: number; size: number }>; manifest: Array<{ path: string; kind: string; size: number; fingerprint: string }> } {
  const calls: string[] = [];
  const chunks: Array<{ entry: string; offset: number; size: number }> = [];
  const manifest: Array<{ id: string; path: string; kind: string; size: number; fingerprint: string }> = [];
  const made = new Set<string>();
  const hashes = new Map<string, string[]>();
  const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
  const states = [...(options.state ?? ["queued", "running"])];
  const entryOf = (id: string) => manifest.find((item) => item.id === id);
  const parentMade = (path: string): boolean => {
    const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return folder === "" || made.has(folder);
  };
  const api = {
    create: async () => void calls.push("create"),
    manifest: async (_owner: unknown, _id: string, items: Array<{ id: string; path: string; kind: string; size: number; fingerprint: string }>) => { calls.push("manifest"); manifest.push(...items); },
    control: async (_owner: unknown, _id: string, action: string) => void calls.push(action),
    get: async () => ({ state: states.length > 1 ? states.shift() : states[0] }),
    chunk: async (_owner: unknown, _id: string, entry: string, offset: number, _digest: string, data: Uint8Array) => {
      if (options.conflict) throw new AppException("FILES_TRANSFER_CONFLICT", "x", 409);
      const item = entryOf(entry);
      if (!item || !parentMade(item.path)) throw new AppException("FILES_TRANSFER_IO", "the folder is not there", 500);
      // Like the agent: the chunk's digest is of its bytes, and the file's, kept for the commit, is of those digests.
      if (_digest !== sha(data)) throw new AppException("FILES_TRANSFER_DIGEST", "the chunk digest is wrong", 400);
      if (data.byteLength > 0) hashes.set(entry, [...(hashes.get(entry) ?? []), _digest]);
      calls.push("chunk");
      chunks.push({ entry, offset, size: data.byteLength });
    },
    commit: async (_owner: unknown, _id: string, entry: string) => {
      const item = entryOf(entry);
      if (item?.kind === "directory") made.add(item.path);
      else if (item && item.fingerprint !== sha((hashes.get(entry) ?? []).join(""))) throw new AppException("FILES_TRANSFER_DIGEST", "the file digest is wrong", 400);
      calls.push(item?.kind === "directory" ? "folder" : "commit");
    },
  };
  return { api: api as unknown as SaveTransfers, calls, chunks, manifest };
}

describe("[TC-PDFLOW-235] files are written through a file transfer: manifest with digests, chunks of at most 1 MiB, commit", () => {
  it("fingerprints a file as the agent does: the digest of its chunks' digests, and the digest of nothing for an empty file", () => {
    const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
    const bytes = Buffer.alloc(FILE_TRANSFER_CHUNK_BYTES + 3, 7);
    expect(transferFingerprint(bytes)).toBe(sha(sha(bytes.subarray(0, FILE_TRANSFER_CHUNK_BYTES)) + sha(bytes.subarray(FILE_TRANSFER_CHUNK_BYTES))));
    expect(transferFingerprint(bytes)).not.toBe(sha(bytes));
    expect(transferFingerprint(Buffer.alloc(0))).toBe(sha(""));
  });

  it("[TC-PDFLOW-441] makes the fingerprints the agent's own code made for the same bytes (a fixture the agent's test checks too)", () => {
    // The bytes are the agent test's pattern: byte i is (i * 31 + 7) mod 251. Sizes: none, one chunk part, and a few bytes past a chunk boundary.
    const fixture = JSON.parse(readFileSync(join(__dirname, "../../../../agent/internal/fs/testdata/transfer-fingerprints.json"), "utf8")) as Array<{ size: number; fingerprint: string }>;
    expect(fixture.map((entry) => entry.size)).toEqual([0, 1000, FILE_TRANSFER_CHUNK_BYTES + 7]);
    for (const { size, fingerprint } of fixture) {
      const data = Buffer.from(Array.from({ length: size }, (_, index) => (index * 31 + 7) % 251));
      expect(transferFingerprint(data), `${size} bytes`).toBe(fingerprint);
    }
  });

  it("creates, lists every file with its digest, starts, sends the chunks in order and commits each file", async () => {
    const fake = fakeTransfers();
    const big = Buffer.alloc(FILE_TRANSFER_CHUNK_BYTES * 2 + 10, 1);
    await writeFiles(fake.api, OWNER, "notes/x", [{ path: "issue.md", data: Buffer.from("hi") }, { path: "attachments/1-big.bin", data: big }, { path: "attachments/2-empty", data: Buffer.alloc(0) }], null, { aborted: false }, () => 1_800_000_000_000, async () => undefined);
    expect(fake.calls.filter((call) => call !== "chunk")).toEqual(["create", "manifest", "start", "folder", "folder", "commit", "commit", "commit"]);
    // The folders come first, each as its own entry (the agent makes them with their parents); the files are named from the account's home.
    expect(fake.manifest.map((item) => [item.path, item.kind, item.size, item.fingerprint.length])).toEqual([
      ["notes/x", "directory", 0, 0],
      ["notes/x/attachments", "directory", 0, 0],
      ["notes/x/issue.md", "file", 2, 64],
      ["notes/x/attachments/1-big.bin", "file", big.length, 64],
      ["notes/x/attachments/2-empty", "file", 0, 64],
    ]);
    expect(fake.chunks.map((chunk) => chunk.size)).toEqual([2, FILE_TRANSFER_CHUNK_BYTES, FILE_TRANSFER_CHUNK_BYTES, 10, 0]);
    expect(fake.chunks.every((chunk) => chunk.size <= FILE_TRANSFER_CHUNK_BYTES)).toBe(true);
  });

  it("a file that is already there is SAVE_CONFLICT and never retried; the transfer is cancelled", async () => {
    const fake = fakeTransfers({ conflict: true });
    const error = await writeFiles(fake.api, OWNER, "notes/x", [{ path: "issue.md", data: Buffer.from("hi") }]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TrackerFailure);
    expect((error as TrackerFailure).code).toBe("SAVE_CONFLICT");
    expect((error as TrackerFailure).retry).toBe("never");
    expect(fake.calls).toContain("cancel");
    expect(fake.calls).not.toContain("commit");
  });

  it("a transfer that never starts running fails the step instead of waiting for ever", async () => {
    const fake = fakeTransfers({ state: ["queued"] });
    let now = 0;
    const error = await writeFiles(fake.api, OWNER, "notes/x", [{ path: "issue.md", data: Buffer.from("hi") }], null, { aborted: false }, () => (now += 10_000), async () => undefined).catch((caught: unknown) => caught);
    expect((error as TrackerFailure).code).toBe("SAVE_FAILED");
  });
});

describe("[TC-PDFLOW-235] a save that runs out of time writes nothing more, and a partial save says what it wrote", () => {
  it("stops before the next chunk once the deadline has passed, says SAVE_TIMEOUT, never retries, and lists what was written", async () => {
    const fake = fakeTransfers();
    let now = 100;
    const files = [{ path: "issue.md", data: Buffer.from("hi") }, { path: "attachments/1-a", data: Buffer.from("aa") }];
    // The first commit happens, then the clock passes the deadline: the second file is never started.
    const api = { ...fake.api, commit: async (owner: unknown, id: string, entry: string) => { await (fake.api.commit as unknown as (o: unknown, i: string, e: string) => Promise<void>)(owner, id, entry); if (fake.calls.at(-1) === "commit") now = 2_000; } } as unknown as SaveTransfers;
    const error = (await writeFiles(api, OWNER, "notes/x", files, 1_000, { aborted: false }, () => now, async () => undefined).catch((caught: unknown) => caught)) as TrackerFailure;
    expect(error.code).toBe("SAVE_TIMEOUT");
    expect(error.retry).toBe("never");
    expect(error.message).toContain(SAVE_TIMEOUT_MESSAGE);
    expect(error.message).toContain("Written before it stopped (1 of 2 files): issue.md");
    expect(error.message).not.toContain("attachments/1-a");
    expect(fake.calls.filter((call) => call === "commit")).toHaveLength(1);
    expect(fake.calls).toContain("cancel");
  });

  it("writes nothing at all when the deadline has already passed", async () => {
    const fake = fakeTransfers();
    const error = (await writeFiles(fake.api, OWNER, "notes/x", [{ path: "issue.md", data: Buffer.from("hi") }], 50, { aborted: false }, () => 100, async () => undefined).catch((caught: unknown) => caught)) as TrackerFailure;
    expect(error.code).toBe("SAVE_TIMEOUT");
    expect(fake.calls).toEqual([]);
  });

  it("a link in the path and a refused path are never retried", async () => {
    for (const [code, want] of [["FILES_TRANSFER_LINK", "SAVE_LINK"], ["FILES_TRANSFER_PATH", "SAVE_FOLDER_INVALID"]] as const) {
      const fake = fakeTransfers();
      const api = { ...fake.api, chunk: async () => { throw new AppException(code, "x", 409); } } as unknown as SaveTransfers;
      const error = (await writeFiles(api, OWNER, "notes/x", [{ path: "issue.md", data: Buffer.from("hi") }]).catch((caught: unknown) => caught)) as TrackerFailure;
      expect([error.code, error.retry]).toEqual([want, "never"]);
    }
  });

  it("a download hop gets only the time that is left, and none starts at the deadline", async () => {
    const clock = { now: () => 900, sleep: async () => undefined };
    const near = sender([reply(200, { body: Buffer.from("x") })]);
    await run(conn("github", "https://api.github.com"), near.send, "https://github.com/user-attachments/files/1/a", { deadlineAt: 1_000, timeoutMs: 30_000, clock } as never);
    expect(near.asked[0]?.timeoutMs).toBe(100);
  });
});

describe("[TC-PDFLOW-236] at most two saves per organisation hold their files at once", () => {
  it("a third waits for a place, takes it when one is released, and gives up inside its own deadline having written nothing", async () => {
    const slots = new SaveSlots(2);
    const gates: Array<() => void> = [];
    const hold = () => new Promise<void>((resolve) => gates.push(resolve));
    const running: string[] = [];
    const work = (name: string) => async () => { running.push(name); await hold(); running.push(`${name}-done`); };
    const first = slots.run("org", null, Date.now, work("a"));
    const second = slots.run("org", null, Date.now, work("b"));
    const third = slots.run("org", null, Date.now, work("c"));
    await Bun.sleep(10);
    expect(running).toEqual(["a", "b"]);
    gates[0]?.();
    await first;
    await Bun.sleep(10);
    expect(running).toContain("c");
    const never = (await slots.run("org", Date.now() + 30, Date.now, async () => { running.push("late"); }).catch((caught: unknown) => caught)) as TrackerFailure;
    expect(never.code).toBe("SAVE_TIMEOUT");
    expect(running).not.toContain("late");
    for (const gate of gates) gate();
    await Promise.all([second, third]);
    let ran = 0;
    await Promise.all([slots.run("org", null, Date.now, async () => void ran++), slots.run("org", null, Date.now, async () => void ran++)]);
    expect(ran).toBe(2);
  });

  it("[TC-PDFLOW-436] no more than four saves hold their files at once in the process, across organisations; the rest wait inside their own deadline", async () => {
    const slots = new SaveSlots(2);
    const gates: Array<() => void> = [];
    const running: string[] = [];
    const work = (name: string) => async () => { running.push(name); await new Promise<void>((resolve) => gates.push(resolve)); };
    const saves = ["a", "b", "c", "d", "e", "f"].map((name, index) => slots.run(`org-${index % 3}`, null, Date.now, work(name)));
    await Bun.sleep(10);
    expect(running.length).toBe(4);
    const late = (await slots.run("org-9", Date.now() + 30, Date.now, async () => { running.push("late"); }).catch((caught: unknown) => caught)) as TrackerFailure;
    expect(late.code).toBe("SAVE_TIMEOUT");
    expect(running).not.toContain("late");
    gates[0]?.();
    await Bun.sleep(10);
    expect(running.length).toBe(5);
    while (gates.length > 0 || running.length < 6) {
      gates.shift()?.();
      await Bun.sleep(5);
    }
    await Promise.all(saves);
    expect(running.length).toBe(6);
  });

  it("[TC-PDFLOW-471] a save that gives up waiting for a process place hands back its organisation's place", async () => {
    // One place per organisation and one in the process: the second organisation's wait for the process place times out. Without
    // the hand-back its own place is lost for good, and every later save of that organisation waits for nothing.
    const slots = new SaveSlots(1, 100, 1);
    let release: () => void = () => {};
    const holder = slots.run("a", null, Date.now, () => new Promise<void>((resolve) => { release = resolve; }));
    await Bun.sleep(5);
    const timedOut = (await slots.run("b", Date.now() + 30, Date.now, async () => "never").catch((caught: unknown) => caught)) as TrackerFailure;
    expect(timedOut.code).toBe("SAVE_TIMEOUT");
    release();
    await holder;
    expect(await slots.run("b", Date.now() + 500, Date.now, async () => "ran")).toBe("ran");
  });

  it("another organisation's save is not held up by two hung writers", async () => {
    const slots = new SaveSlots(2, 20);
    const hung = (): Promise<void> => new Promise(() => undefined);
    void slots.run("a", null, Date.now, hung);
    void slots.run("a", null, Date.now, hung);
    let ran = false;
    await slots.run("b", null, Date.now, async () => { ran = true; });
    expect(ran).toBe(true);
  });

  it("a hung writer is cancelled at its deadline and its place is free after the cancel or the bound, whichever is first", async () => {
    const slots = new SaveSlots(1, 60);
    const calls: string[] = [];
    // The writer never returns. Its cancel answers at once.
    const quick = slots.run("org", Date.now() + 20, Date.now, async (control) => {
      control.cancel = async () => void calls.push("cancel");
      return new Promise<void>(() => undefined);
    });
    void quick.catch(() => undefined);
    const started = Date.now();
    await slots.run("org", null, Date.now, async () => void calls.push("next"));
    expect(calls).toEqual(["cancel", "next"]);
    expect(Date.now() - started).toBeLessThan(2_000);
    // A cancel that hangs too: the place is freed after the bound, not after the cancel.
    const slowSlots = new SaveSlots(1, 60);
    void slowSlots.run("org", Date.now() + 20, Date.now, async (control) => {
      control.cancel = () => new Promise<void>(() => undefined);
      return new Promise<void>(() => undefined);
    }).catch(() => undefined);
    const before = Date.now();
    await slowSlots.run("org", null, Date.now, async () => undefined);
    const waited = Date.now() - before;
    expect(waited).toBeGreaterThanOrEqual(60);
    expect(waited).toBeLessThan(5_000);
  });
});

describe("[TC-PDFLOW-236] the limits: per file, count, and the total of a step", () => {
  const ref = (index: number): string => `https://github.com/user-attachments/files/${index}/f`;
  const detail = (count: number, size: number | null = null): TrackedIssueDetail => ({
    kind: "github", key: "a/b#1", number: 1, title: "t", body: "b", bodyTruncated: false, url: null, labels: [], state: "open", author: null, createdAt: null, updatedAt: null, authorId: null, assignee: null, assigneeId: null, connectionAccount: null, commentCount: 0, comments: [], commentsOmitted: 0, attachmentsOmitted: 0,
    attachments: Array.from({ length: count }, (_, index) => ({ name: `f${index}.txt`, size, mediaType: null, ref: ref(index), source: "description" as const, commentId: null })),
  });
  const context = (send: EgressSender, transfers: SaveTransfers) => ({ connection: conn("github", "https://api.github.com"), send, write: transferWriter(transfers), owner: OWNER, host: "build-1", timeoutMs: 1_000, deadlineAt: null });

  it("saves at most maxFiles attachments and names the rest as over-count", async () => {
    const fake = fakeTransfers();
    const { send, asked } = sender([reply(200, { body: Buffer.from("x") })]);
    const outcome = await saveIssue(context(send, fake.api), detail(5), { ...saveSettings({ attachments: true }, "f"), maxFiles: 2 });
    expect(outcome.saved.files.map((file) => file.name)).toEqual(["1-f0.txt", "2-f1.txt"]);
    expect(outcome.skipped).toEqual([{ name: "3-f2.txt", reason: "over-count" }, { name: "4-f3.txt", reason: "over-count" }, { name: "5-f4.txt", reason: "over-count" }]);
    expect(asked.length).toBe(2);
  });

  it("turns a declared size above the per-file limit away without asking, and one over the total after the sum", async () => {
    const fake = fakeTransfers();
    const none = sender([reply(200, { body: Buffer.from("x") })]);
    const declared = await saveIssue(context(none.send, fake.api), detail(1, 26 * 1024 * 1024), { ...saveSettings({ attachments: true, maxFileMiB: 25 }, "f") });
    expect(declared.skipped).toEqual([{ name: "1-f0.txt", reason: "too-large" }]);
    expect(none.asked.length).toBe(0);
    const chunky = sender([() => reply(200, { body: Buffer.alloc(25 * 1024 * 1024, 7) })]);
    const total = await saveIssue(context(chunky.send, fakeTransfers().api), detail(4), saveSettings({ attachments: true, maxFileMiB: 25, maxFiles: 10 }, "f"));
    expect(total.saved.files.length).toBe(1);
    expect(total.skipped.map((entry) => entry.reason)).toEqual(["over-total", "over-total", "over-total"]);
    expect(total.saved.bytes).toBeLessThanOrEqual(ISSUE_SAVE_LIMITS.totalMiB * 1024 * 1024);
  });

  it("[TC-PDFLOW-435] asks for no more than what is left of the total, and takes a declared size above it away without fetching", async () => {
    const MIB = 1024 * 1024;
    // The sender is as strict as the real one: it reads at most maxBytes and says when there was more.
    const serving = (size: number): { send: EgressSender; asked: number[] } => {
      const asked: number[] = [];
      const send: EgressSender = async (request) => {
        asked.push(request.maxBytes);
        const body = Buffer.alloc(Math.min(size, request.maxBytes), 7);
        return { ...reply(200, { body }), truncated: size > request.maxBytes };
      };
      return { send, asked };
    };
    const total = ISSUE_SAVE_LIMITS.totalMiB * MIB;
    // Sizes the tracker declares: two fit, and the third is above what is left, so nothing is asked for it.
    const declared = serving(24 * MIB);
    const withSizes = await saveIssue(context(declared.send, fakeTransfers().api), detail(4, 24 * MIB), saveSettings({ attachments: true, maxFileMiB: 25 }, "f"));
    expect(declared.asked.length).toBe(2);
    expect(withSizes.saved.files.length).toBe(2);
    expect(withSizes.skipped.map((entry) => entry.reason)).toEqual(["over-total", "over-total"]);
    // No size declared: the third is asked for no more than what is left (and one byte), never the whole per-file limit.
    const unknown = serving(24 * MIB);
    const withoutSizes = await saveIssue(context(unknown.send, fakeTransfers().api), detail(4), saveSettings({ attachments: true, maxFileMiB: 25 }, "f"));
    expect(unknown.asked.length).toBe(4);
    for (const requested of unknown.asked.slice(2)) expect(requested).toBeLessThanOrEqual(total - 2 * 24 * MIB + 1 + BEYOND);
    expect(withoutSizes.saved.bytes).toBeLessThanOrEqual(total);
    expect(withoutSizes.skipped.map((entry) => entry.reason)).toEqual(["over-total", "over-total"]);
  });

  it("[TC-PDFLOW-474] a preview holds to the total as a save does: a declared size above what is left is over-total, and counts toward it", async () => {
    const MIB = 1024 * 1024;
    const { send, asked } = sender([reply(200, { body: Buffer.from("x") })]);
    const full = detail(3);
    full.attachments = full.attachments!.map((entry) => ({ ...entry, size: 24 * MIB }));
    const outcome = await saveIssue({ ...context(send, fakeTransfers().api), preview: true }, full, saveSettings({ attachments: true, maxFileMiB: 25 }, "f"));
    expect(asked.length).toBe(0);
    // The issue and two files of 24 MiB fit in the total; the third is above what is left.
    expect(outcome.saved.files.length).toBe(2);
    expect(outcome.skipped).toEqual([{ name: "3-f2.txt", reason: "over-total" }]);
    expect(outcome.saved.bytes).toBeLessThanOrEqual(ISSUE_SAVE_LIMITS.totalMiB * MIB);
  });

  it("[TC-PDFLOW-439] a body longer than what was left is turned away as over-total, whatever the sender did", async () => {
    // The sender here ignores the limit it was given (a real one reads no more). `fetchAttachment` drops a body past the limit,
    // and a drop for the total's sake is the total's doing, not the file's.
    const MIB = 1024 * 1024;
    const careless: EgressSender = async () => reply(200, { body: Buffer.alloc(24 * MIB, 1) });
    const outcome = await saveIssue(context(careless, fakeTransfers().api), detail(3), saveSettings({ attachments: true, maxFileMiB: 25 }, "f"));
    expect(outcome.saved.bytes).toBeLessThanOrEqual(ISSUE_SAVE_LIMITS.totalMiB * MIB);
    expect(outcome.saved.files.length).toBe(2);
    expect(outcome.skipped).toEqual([{ name: "3-f2.txt", reason: "over-total" }]);
  });

  it("[TC-PDFLOW-470] a spent total asks for nothing more: no download, no empty file, for each file that is left", async () => {
    const MIB = 1024 * 1024;
    const full = detail(3);
    const issueBytes = Buffer.byteLength(issueMarkdown(full).text, "utf8");
    const sizes = [25 * MIB, 25 * MIB - issueBytes];
    const requested: number[] = [];
    const exact: EgressSender = async (request) => {
      requested.push(request.maxBytes);
      return reply(200, { body: Buffer.alloc(Math.min(sizes[requested.length - 1] ?? 0, request.maxBytes), 1) });
    };
    const outcome = await saveIssue(context(exact, fakeTransfers().api), full, saveSettings({ attachments: true, maxFileMiB: 25 }, "f"));
    expect(outcome.saved.bytes).toBe(ISSUE_SAVE_LIMITS.totalMiB * MIB);
    // Two were fetched; the third is turned away without a request (a request for 0 bytes would save an empty file).
    expect(requested.length).toBe(2);
    expect(outcome.saved.files.map((file) => file.size)).toEqual([25 * MIB, 25 * MIB - issueBytes]);
    expect(outcome.skipped).toEqual([{ name: "3-f2.txt", reason: "over-total" }]);
  });

  it("[TC-PDFLOW-443] a preview downloads nothing: it lists each file with the size the tracker declares, and null where it declares none", async () => {
    const MIB = 1024 * 1024;
    const { send, asked } = sender([reply(200, { body: Buffer.from("x") })]);
    const sized = detail(5);
    const sizes: Array<number | null> = [100, null, 30 * MIB, 40 * MIB, 5];
    sized.attachments = sized.attachments!.map((entry, index) => ({ ...entry, size: sizes[index]! }));
    sized.attachments[4] = { ...sized.attachments[4]!, ref: "https://elsewhere.example/f" };
    const outcome = await saveIssue({ ...context(send, fakeTransfers().api), preview: true }, sized, saveSettings({ attachments: true, maxFileMiB: 25 }, "f"));
    expect(asked.length).toBe(0);
    expect(outcome.saved.files.map((file) => [file.name, file.size])).toEqual([["1-f0.txt", 100], ["2-f1.txt", null]]);
    expect(outcome.skipped).toEqual([{ name: "3-f2.txt", reason: "too-large" }, { name: "4-f3.txt", reason: "too-large" }, { name: "5-f4.txt", reason: "host-not-allowed" }]);
  });

  it("reports the folder and the paths for later templates, and no attachment without the switch", async () => {
    const off = sender([reply(200, { body: Buffer.from("x") })]);
    const outcome = await saveIssue(context(off.send, fakeTransfers().api), detail(2), saveSettings({}, "notes/one"));
    expect(off.asked.length).toBe(0);
    expect(outcome.saved).toMatchObject({ folder: "notes/one", issuePath: "notes/one/issue.md", files: [] });
    const on = sender([reply(200, { body: Buffer.from("abc"), type: "image/png" })]);
    const withFile = await saveIssue(context(on.send, fakeTransfers().api), detail(1), saveSettings({ attachments: true }, "notes/one"));
    expect(withFile.saved.files).toEqual([{ name: "1-f0.txt", path: "notes/one/attachments/1-f0.txt", size: 3, mediaType: "image/png" }]);
  });
});
