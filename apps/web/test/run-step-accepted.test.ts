import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { fmt } from "../src/lib/i18n/index.js";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const copies = { en: english.workflows, ko: korean.workflows } as const;
const HANGUL = /\p{Script=Hangul}/u;

const step = (output: Record<string, unknown>): WorkflowStepView => ({
  id: "s1",
  nodeId: "launch",
  nodeType: "agent.start",
  status: "succeeded",
  attempt: 1,
  branch: null,
  code: null,
  message: null,
  output,
  hostId: null,
  waitingFor: null,
  deadlineAt: null,
  decision: null,
  started: true,
  createdAt: "2026-12-14T08:00:00.000Z",
  startedAt: null,
  finishedAt: null,
});

/** The step panel as the server draws it, its text with the entities a sentence can hold read back. */
function drawn(locale: "en" | "ko", output: Record<string, unknown>): string {
  page.data = { locale, messages: locale === "en" ? english : korean };
  const { body } = render(RunStepDetail, { props: { step: step(output), node: null, session: null, now: Date.parse("2026-12-14T08:00:10.000Z") } });
  return body.replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'");
}

const accepted = (body: string): string[] =>
  [...body.matchAll(/<p[^>]*data-testid="workflow-step-accepted"[^>]*>([^<]*)<\/p>/g)].map((match) => match[1] ?? "");

describe("[TC-PDWEB-184] the run page says in words what a start accepted for its owner", () => {
  it("[TC-PDWEB-184] one sentence for each, folder first, naming the switch, and no raw output row", () => {
    for (const locale of ["en", "ko"] as const) {
      const copy = copies[locale];
      const setting = copy.settings.allowBypass;
      const body = drawn(locale, { program: "claude", state: "idle", folderTrustAccepted: true, bypassWarningAccepted: true });
      expect(accepted(body)).toEqual([fmt(copy.runView.acceptedFolderTrust, { setting }), fmt(copy.runView.acceptedBypassWarning, { setting })]);
      expect(accepted(body).every((sentence) => sentence.includes(setting) && !/\{\w+\}/.test(sentence))).toBe(true);
      expect(body).not.toContain("folderTrustAccepted");
      expect(body).not.toContain("bypassWarningAccepted");
      // The other output stays as it was.
      expect(body).toContain(">program<");
    }
    expect(accepted(drawn("ko", { folderTrustAccepted: true }))[0]).toMatch(HANGUL);
  });

  it("[TC-PDWEB-184] each alone, and nothing when the start accepted nothing", () => {
    expect(accepted(drawn("en", { folderTrustAccepted: true }))).toEqual([fmt(copies.en.runView.acceptedFolderTrust, { setting: copies.en.settings.allowBypass })]);
    expect(accepted(drawn("en", { bypassWarningAccepted: true }))).toEqual([fmt(copies.en.runView.acceptedBypassWarning, { setting: copies.en.settings.allowBypass })]);
    expect(accepted(drawn("en", { program: "claude", state: "idle" }))).toEqual([]);
  });
});

describe("[TC-PDWEB-272] a long output value is cut on whole characters, with an emoji at the cut", () => {
  it("[TC-PDWEB-272] keeps the emoji that ends at the limit whole and draws no half of one", () => {
    const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (const locale of ["en", "ko"] as const) {
      // 3,999 letters, then two emoji: a cut by UTF-16 unit at 4,000 would split the first one.
      const body = drawn(locale, { note: `${"x".repeat(3_999)}😀😀` });
      expect(body).toContain(`${"x".repeat(3_999)}😀…`);
      expect(LONE.test(body)).toBe(false);
    }
    // A value at the limit is drawn whole, with no ellipsis.
    expect(drawn("en", { note: `${"x".repeat(3_999)}😀` })).not.toContain("😀…");
  });
});
