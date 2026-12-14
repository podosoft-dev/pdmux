import { describe, expect, it } from "bun:test";
import { ISSUE_BODY_MAX } from "@pdmux/core";
import { cutText, wellFormed, wellFormedDeep } from "../common/text-cut";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressSender } from "../http-connections/http-egress";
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
    for (let max = 0; max <= text.length; max++) {
      const cut = cutText(text, max);
      expect(lone(cut.text), `max ${max}`).toBe(false);
      expect(cut.text.length, `max ${max}`).toBeLessThanOrEqual(max);
      expect(cut.truncated).toBe(max < text.length);
    }
    expect(cutText(`ab${EMOJI}`, 3)).toEqual({ text: "ab", truncated: true });
  });

  it("[TC-PDFLOW-120] cutText keeps a character with its combining mark: it leaves both or neither", () => {
    const text = `a${COMBINED}${COMBINED}b`;
    for (let max = 0; max <= text.length; max++) {
      const cut = cutText(text, max).text;
      expect(text.slice(cut.length).startsWith("\u0301"), `max ${max} cut before a mark`).toBe(false);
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
  });

  it("[TC-PDFLOW-123] wellFormed replaces a lone surrogate, through arrays, objects and keys, and leaves the rest", () => {
    expect(wellFormed(`a\ud83db${EMOJI}`)).toBe(`a\ufffdb${EMOJI}`);
    expect(wellFormed("\ude00")).toBe("\ufffd");
    const stored = wellFormedDeep({ [`k\ud83d`]: ["x\ude00", { n: 1, ok: true, nothing: null, deep: `${EMOJI}\ud83d` }] });
    expect(JSON.stringify(stored)).toBe(JSON.stringify({ "k\ufffd": ["x\ufffd", { n: 1, ok: true, nothing: null, deep: `${EMOJI}\ufffd` }] }));
  });
});
