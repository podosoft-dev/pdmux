import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const id = "42a96f94-adb9-43c7-a3d5-9a4d811e2940";
// 49 characters: short enough that a plain row would cut it to one line.
const shortPath = `/home/u/.claude/projects/-w/${id.slice(0, 16)}.jsonl`;
// Past the 80 characters at which a plain row turns into a scrolling box.
const longPath = `/home/u/.claude/projects/-home-u-src-a-folder-with-a-long-name-\u{1F600}/${id}.jsonl`;

const step = (nodeType: string, output: Record<string, unknown>): WorkflowStepView => ({
  id: "s1",
  nodeId: "wait",
  nodeType,
  status: "succeeded",
  attempt: 1,
  branch: "idle",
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

function drawn(nodeType: string, output: Record<string, unknown>): string {
  page.data = { locale: "en", messages: english };
  return render(RunStepDetail, { props: { step: step(nodeType, output), node: null, session: null, now: Date.parse("2026-12-14T08:00:10.000Z") } }).body;
}

/** The row a whole key is drawn in: its `dd`'s direction, class and text. */
function wholeRow(body: string, key: string): { dir: string; cls: string; text: string } | null {
  const match = new RegExp(`data-pdmux-output-whole="${key}"[^>]*>\\s*<dt[^>]*>${key}</dt>(?:\\s*<!--[^>]*-->)?\\s*<dd dir="([^"]*)" class="([^"]*)"[^>]*>([^<]*)</dd>`).exec(body);
  return match ? { dir: match[1] ?? "", cls: match[2] ?? "", text: match[3] ?? "" } : null;
}

describe("[TC-PDFLOW-383] the run page shows a step's conversation id and transcript path whole", () => {
  it("[TC-PDFLOW-383] a short and a long path, on a start and on a wait, each whole on its own wrapping row, never cut or boxed", () => {
    for (const nodeType of ["agent.start", "agent.wait"]) {
      for (const path of [shortPath, longPath]) {
        const body = drawn(nodeType, { state: "idle", conversationId: id, transcriptPath: path });
        const pathRow = wholeRow(body, "transcriptPath");
        const idRow = wholeRow(body, "conversationId");
        expect([nodeType, pathRow?.text, idRow?.text]).toEqual([nodeType, path, id]);
        for (const row of [pathRow, idRow]) {
          expect(row?.cls.split(" ")).toContain("break-all");
          expect(row?.cls.split(" ")).not.toContain("truncate");
        }
        expect(body).not.toMatch(/<pre[^>]*>[^<]*\.jsonl/);
      }
    }
  });

  it("[TC-PDFLOW-384] says nothing of a conversation the agent did not name", () => {
    const body = drawn("agent.wait", { state: "idle", model: "haiku" });
    expect(body).not.toContain("data-pdmux-output-whole");
    expect(body).not.toContain("conversationId");
  });
});

describe("[TC-PDFLOW-521] the run page draws a conversation's id and path left to right, isolated, with no hidden character", () => {
  it("[TC-PDFLOW-521] shows a direction-changing or invisible character of a stored path as its code, in a left-to-right row", () => {
    // Stored before the contract refused them: U+202E turns what follows around, U+200B hides.
    const stored = `/home/u/.claude/projects/-w/\u202Elnosj.${id}\u200B.jsonl`;
    const body = drawn("agent.wait", { state: "idle", conversationId: id, transcriptPath: stored });
    const row = wholeRow(body, "transcriptPath");
    expect(row?.dir).toBe("ltr");
    expect(row?.text).toBe(`/home/u/.claude/projects/-w/[U+202E]lnosj.${id}[U+200B].jsonl`);
    expect(body).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F]/u);
    expect(wholeRow(body, "conversationId")?.dir).toBe("ltr");
  });

  it("[TC-PDFLOW-521] shows a blank-looking letter or an overlay as its code too, keeps an emoji's joiners and selectors, and stores nothing else", () => {
    // The contract takes these: U+3164 and U+115F are letters that draw a blank, U+2800 a blank
    // braille cell, U+0336 a stroke drawn over the letter before it.
    const cases: Array<[string, string]> = [
      [`/w/a\u3164b/\u115F.jsonl`, `/w/a[U+3164]b/[U+115F].jsonl`],
      [`/w/\u2800/x.jsonl`, `/w/[U+2800]/x.jsonl`],
      [`/w/s\u0336ecret.jsonl`, `/w/s[U+0336]ecret.jsonl`],
      [`/w/\uFFA0\u1160.jsonl`, `/w/[U+FFA0][U+1160].jsonl`],
      // A family, a heart on fire and a coder with a skin tone stay emoji; a joiner or a selector
      // anywhere else is shown, so that `/a` and a joiner before `a` never look the same.
      [`/w/\u{1F468}\u200D\u{1F469}\u200D\u{1F467}.jsonl`, `/w/\u{1F468}\u200D\u{1F469}\u200D\u{1F467}.jsonl`],
      [`/w/\u2764\uFE0F\u200D\u{1F525}.jsonl`, `/w/\u2764\uFE0F\u200D\u{1F525}.jsonl`],
      [`/w/\u{1F469}\u{1F3FD}\u200D\u{1F4BB}.jsonl`, `/w/\u{1F469}\u{1F3FD}\u200D\u{1F4BB}.jsonl`],
      [`/w/\u200Da.jsonl`, `/w/[U+200D]a.jsonl`],
      [`/w/a\u200Db.jsonl`, `/w/a[U+200D]b.jsonl`],
      [`/w/a\u200Cb.jsonl`, `/w/a[U+200C]b.jsonl`],
      [`/w/a\uFE0F.jsonl`, `/w/a[U+FE0F].jsonl`],
      [`/w/\u3164\u200Da.jsonl`, `/w/[U+3164][U+200D]a.jsonl`],
      [`/w/\uFE0Fa.jsonl`, `/w/[U+FE0F]a.jsonl`],
    ];
    for (const [stored, shown] of cases) {
      const output = { state: "idle", conversationId: id, transcriptPath: stored };
      const body = drawn("agent.wait", output);
      expect([stored, wholeRow(body, "transcriptPath")?.text]).toEqual([stored, shown]);
      expect(output.transcriptPath).toBe(stored);
    }
  });
});
