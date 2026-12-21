import { describe, expect, it } from "bun:test";
import { ISSUE_BODY_MAX, ISSUE_GET_LIMITS, cutText as coreCut, textLength } from "@pdmux/core";
import { cutText, wellFormed, wellFormedDeep } from "../common/text-cut";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressSender } from "../http-connections/http-egress";
import { capAttachments, capComments, descriptionOf } from "./issue-detail";
import { issueTrackerClient } from "./index";

const EMOJI = "\u{1F600}";
/** `e` and a combining acute accent: two code points, one character. */
const COMBINED = "e\u0301";

function lone(text: string): boolean {
  return /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
}

describe("[TC-PDFLOW-119] a cut never leaves half of a character", () => {
  it("[TC-PDFLOW-119] cutText cuts an emoji string at every length without a lone surrogate", () => {
    const text = EMOJI.repeat(20);
    for (let max = 0; max <= textLength(text); max++) {
      const cut = cutText(text, max);
      expect(lone(cut.text), `max ${max}`).toBe(false);
      expect(textLength(cut.text), `max ${max}`).toBeLessThanOrEqual(max);
      expect(cut.truncated).toBe(max < textLength(text));
    }
  });

  it("[TC-PDFLOW-119] cutText counts characters in code points, as core's cut does, and drops a NUL as it does", () => {
    // One cut for the whole product: an emoji is one character here as in `@pdmux/core`, PostgreSQL's varchar and zod.
    expect(cutText(`ab${EMOJI}`, 3)).toEqual({ text: `ab${EMOJI}`, truncated: false });
    expect(cutText(`ab${EMOJI}${EMOJI}`, 3)).toEqual({ text: `ab${EMOJI}`, truncated: true });
    for (const text of [EMOJI.repeat(9), `x${EMOJI}`.repeat(5), "plain text", `a\u0000b${EMOJI}\ud83d`]) {
      for (const max of [0, 1, 2, 3, 5, 8]) expect(cutText(text, max).text, `${JSON.stringify(text)} at ${max}`).toBe(coreCut(text, max));
    }
    expect(cutText("a\u0000b", 5)).toEqual({ text: "ab", truncated: false });
  });

  it("[TC-PDFLOW-120] cutText keeps a character with its combining mark: it leaves both or neither", () => {
    const text = `a${COMBINED}${COMBINED}b`;
    for (let max = 0; max <= text.length; max++) {
      const cut = cutText(text, max).text;
      expect(text.slice(cut.length).startsWith("\u0301"), `max ${max} cut before a mark`).toBe(false);
    }
  });

  it("[TC-PDFLOW-121] the description, a comment, the total of the comments and a name are cut on characters", () => {
    for (const unit of [EMOJI, COMBINED]) {
      for (const shift of [0, 1]) {
        const pad = "x".repeat(shift);
        const description = descriptionOf(pad + unit.repeat(ISSUE_GET_LIMITS.description));
        expect(lone(description.body), `description ${shift}`).toBe(false);
        expect(textLength(description.body)).toBeLessThanOrEqual(ISSUE_GET_LIMITS.description);

        const one = capComments([{ id: "1", author: "a", authorId: "a", byApp: false, createdAt: "2026-12-01T00:00:00Z", body: pad + unit.repeat(ISSUE_GET_LIMITS.commentBody) }], 1, null);
        expect(lone(one.comments[0]?.body ?? ""), `comment ${shift}`).toBe(false);

        // Many comments at the cap: the total is a limit on whole comments, each already cut on a character.
        const many = capComments(
          Array.from({ length: 12 }, (_, index) => ({ id: String(index), author: "a", authorId: "a", byApp: false, createdAt: `2026-12-01T00:00:${String(index).padStart(2, "0")}Z`, body: pad + unit.repeat(ISSUE_GET_LIMITS.commentBody) })),
          12,
          null,
        );
        for (const comment of many.comments) expect(lone(comment.body)).toBe(false);
        expect(many.comments.reduce((sum, comment) => sum + textLength(comment.body), 0)).toBeLessThanOrEqual(ISSUE_GET_LIMITS.commentsTotal);

        const name = capAttachments([{ name: pad + unit.repeat(ISSUE_GET_LIMITS.attachmentName), size: null, mediaType: null, ref: "https://example.test/a", source: "description", commentId: null }]);
        expect(lone(name.attachments[0]?.name ?? ""), `name ${shift}`).toBe(false);
      }
    }
  });

  it("[TC-PDFLOW-122] the body issue.find returns is cut on a character, for GitHub and for Jira, at an emoji and at a combining pair", async () => {
    const reply = (json: unknown): EgressSender => async () => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" });
    const connection = (kind: "github" | "jira", url: string): ResolvedConnection => ({
      id: "c", name: kind, target: { origin: url, basePath: "" }, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], headers: {}, internal: false, kind, deployment: kind === "jira" ? "datacenter" : null, siteUrl: null,
    });
    const query = { labels: [], author: null, jql: null, order: "oldest" as const };
    for (const tail of [`${EMOJI}tail`, `${COMBINED}tail`]) {
      const body = `${"x".repeat(ISSUE_BODY_MAX - 1)}${tail}`;
      const github = issueTrackerClient(connection("github", "https://api.github.com"), reply([{ number: 1, title: "t", body, html_url: "https://github.com/a/b/issues/1", labels: [], state: "open", user: { login: "o" } }]), 5_000);
      const found = await github?.find({ ...query, project: "a/b" });
      expect(lone(found?.body ?? "")).toBe(false);
      expect(found?.body.endsWith("e"), "a letter left without its mark").toBe(false);
      expect(found?.bodyTruncated).toBe(true);
      const jira = issueTrackerClient(connection("jira", "https://jira.example.test"), reply({ issues: [{ key: "OPS-1", fields: { summary: "t", description: body, labels: [], status: { name: "Open" } } }] }), 5_000);
      const issue = await jira?.find({ ...query, project: "OPS" });
      expect(lone(issue?.body ?? "")).toBe(false);
      expect(issue?.body.endsWith("e")).toBe(false);
    }
    // A body of exactly the limit in characters is whole, though its UTF-16 length is twice that.
    const whole = EMOJI.repeat(ISSUE_BODY_MAX);
    const github = issueTrackerClient(connection("github", "https://api.github.com"), reply([{ number: 1, title: "t", body: whole, html_url: "https://github.com/a/b/issues/1", labels: [], state: "open", user: { login: "o" } }]), 5_000);
    expect(await github?.find({ ...query, project: "a/b" })).toMatchObject({ body: whole, bodyTruncated: false });
    const jira = issueTrackerClient(connection("jira", "https://jira.example.test"), reply({ issues: [{ key: "OPS-1", fields: { summary: "t", description: whole, labels: [], status: { name: "Open" } } }] }), 5_000);
    expect(await jira?.find({ ...query, project: "OPS" })).toMatchObject({ body: whole, bodyTruncated: false });
  });

  it("[TC-PDFLOW-123] wellFormed replaces a lone surrogate, through arrays, objects and keys, and leaves the rest", () => {
    expect(wellFormed(`a\ud83db${EMOJI}`)).toBe(`a\ufffdb${EMOJI}`);
    expect(wellFormed("\ude00")).toBe("\ufffd");
    const stored = wellFormedDeep({ [`k\ud83d`]: ["x\ude00", { n: 1, ok: true, nothing: null, deep: `${EMOJI}\ud83d` }] });
    expect(JSON.stringify(stored)).toBe(JSON.stringify({ "k\ufffd": ["x\ufffd", { n: 1, ok: true, nothing: null, deep: `${EMOJI}\ufffd` }] }));
  });

  it("[TC-PDFLOW-242] cutText on a base character followed by a very long run of marks is linear, non-empty and well formed", () => {
    const text = "a" + "\u0301".repeat(100_000);
    const started = performance.now();
    const cut = cutText(text, 32_000);
    const took = performance.now() - started;
    expect(cut.truncated).toBe(true);
    expect(cut.text.length).toBe(32_000);
    expect(lone(cut.text)).toBe(false);
    // The old loop took 30 s for this input (2 s for 8,001 marks at 8,000); this one takes about a millisecond.
    // The bound is far above that so a loaded machine cannot fail it, and far below the old cost.
    expect(took).toBeLessThan(2_000);
    const astral = cutText(EMOJI + "\u0301".repeat(50), 3);
    expect(lone(astral.text)).toBe(false);
  });

  it("[TC-PDFLOW-243] wellFormed replaces a NUL, which jsonb refuses, like a lone surrogate", () => {
    expect(wellFormed("a\u0000b\u0000")).toBe("a\ufffdb\ufffd");
    expect(JSON.stringify(wellFormedDeep({ ["k\u0000"]: ["x\u0000"] }))).toBe(JSON.stringify({ "k\ufffd": ["x\ufffd"] }));
    expect(wellFormed("plain")).toBe("plain");
    expect([wellFormed("\u0000"), wellFormed("\u0000"), wellFormed("\u0000")]).toEqual(["\ufffd", "\ufffd", "\ufffd"]);
  });
});
