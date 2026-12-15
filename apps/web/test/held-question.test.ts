import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import type { ShellHostRow } from "../src/lib/dashboard/host-rows.svelte";
import HomeNeeds from "../src/lib/dashboard/overview/home-needs.svelte";
import { needsYou, needsYouCount, overviewSessions } from "../src/lib/dashboard/overview/overview-model";
import type { HostView } from "../src/lib/dashboard/types";
import { failureWords } from "../src/lib/workflows/error-words";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { questionsOf, withQuestionsPersonMinutes } from "../src/lib/workflows/node-form";
import { heldQuestionOf, stepWaitingFor } from "../src/lib/workflows/run-model";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const NOW = 1_800_000_000_000;
const catalogs = { en: english, ko: korean } as const;

/** A host with one coding CLI waiting on a dialog; `runId` is the run holding the session, if any. */
function hostRow(runId: string | null): ShellHostRow {
  const lease = runId ? { holderId: "h", expiresAt: new Date(NOW + 60_000).toISOString(), run: { runId, label: "#2", subject: true, tags: [] } } : null;
  const sessions = [{ name: "work", attached: 0, windows: 1, activity: { state: "waiting", source: "hook", profile: "claude", since: Math.floor(NOW / 1000) - 120 }, automation: { enabled: true, lease, pending: null } }] as unknown as HostView["sessions"];
  const view = { id: "h1", label: "build", enabled: true, online: true, connected: true, lastSeenAt: null, sessions } as HostView;
  return { view, host: { id: "h1", name: "build", state: "online", update: null }, agents: [], resources: {}, history: null, services: [], prefs: {}, collapsed: true, panes: [], activity: null } as unknown as ShellHostRow;
}

function homeBody(row: ShellHostRow, locale: "en" | "ko"): string {
  page.data = { locale, messages: catalogs[locale] };
  const items = needsYou([], overviewSessions([row], "", NOW));
  return render(HomeNeeds, { props: { items, variant: "cards", now: NOW, onOpenSession: () => undefined, onAnswered: () => undefined } }).body;
}

const step = (status: WorkflowStepView["status"], output: Record<string, unknown>): WorkflowStepView => ({
  id: "s1", nodeId: "work", nodeType: "agent.task", status, attempt: 1, branch: null, code: null, message: null, output,
  hostId: "h1", waitingFor: status === "waiting" ? "session" : null, deadlineAt: null, decision: null, started: true,
  createdAt: "2026-12-15T11:53:53.000Z", startedAt: "2026-12-15T11:53:53.000Z", finishedAt: null,
});
const HELD = { desk: { held: { id: "ask-4", why: "not-pressed", since: NOW - 60_000 }, decisions: [{ kind: "permission", by: "person" }] } };
const ANSWERED = { desk: { held: null, decisions: [{ kind: "permission", by: "person" }] } };

function stepBody(view: WorkflowStepView, locale: "en" | "ko"): string {
  page.data = { locale, messages: catalogs[locale] };
  return render(RunStepDetail, { props: { step: view, node: null, session: null, now: NOW } }).body;
}

describe("[TC-PDWEB-387] a question the AI handed to a person: Home, the step and the reason say a person is waited for", () => {
  it("Home counts the session a run holds and gives a way to the session and to the run", () => {
    const held = hostRow("run-held");
    expect(needsYouCount([held], [], NOW)).toBe(1);
    for (const locale of ["en", "ko"] as const) {
      const body = homeBody(held, locale);
      expect(body).toContain('data-testid="home-session-open"');
      expect(body).toMatch(/href="\/workflows\/runs\/run-held"[^>]*data-testid="home-session-run"/u);
      expect(body).toContain(catalogs[locale].overview.home.viewRun);
    }
    // A session no run holds has no run to go to.
    expect(homeBody(hostRow(null), "en")).not.toContain('data-testid="home-session-run"');
  });

  it("the step waits for an answer, as an approval does, while the question is open; answered, it waits for the CLI again", () => {
    expect(heldQuestionOf(step("waiting", HELD))).toEqual({ why: "not-pressed", since: NOW - 60_000 });
    expect([stepWaitingFor(step("waiting", HELD)), stepWaitingFor(step("waiting", ANSWERED)), stepWaitingFor(step("failed", HELD))]).toEqual(["approval", "session", null]);
    for (const locale of ["en", "ko"] as const) {
      const words = catalogs[locale].workflows.runView.waitingFor;
      expect(stepBody(step("waiting", HELD), locale)).toContain(words.approval);
      expect(stepBody(step("waiting", HELD), locale)).not.toContain(words.session);
      const answered = stepBody(step("waiting", ANSWERED), locale);
      expect(answered).toContain(words.session);
      expect(answered).not.toContain(words.approval);
    }
  });

  it("a question nobody answered says so with its kind, in both languages, and does not ask for a longer limit", () => {
    for (const locale of ["en", "ko"] as const) {
      const { codes, noReason } = catalogs[locale].workflows.runView;
      const said = (message: string): string => failureWords({ code: "QUESTION_UNANSWERED", message }, noReason, {}, codes).text;
      expect(said("work: Nobody answered the CLI's permission question in time")).toBe(codes.QUESTION_UNANSWERED_PERMISSION);
      expect(said("Nobody answered the CLI's plan question in time")).toBe(codes.QUESTION_UNANSWERED_PLAN);
      expect(said("Nobody answered the CLI's question in time")).toBe(codes.QUESTION_UNANSWERED);
      for (const text of [codes.QUESTION_UNANSWERED, codes.QUESTION_UNANSWERED_PERMISSION, codes.QUESTION_UNANSWERED_PLAN]) {
        expect(text).not.toBe("");
        if (locale === "en") {
          expect(text).not.toMatch(/limit/u);
          expect(text).toMatch(/nobody answered/u);
        }
      }
    }
  });

  it("the editor's minutes for a person stay within 1 to 1440, and an empty box takes them out", () => {
    const block = { by: "ai", max: 10 };
    expect(withQuestionsPersonMinutes(block, 30)).toEqual({ by: "ai", max: 10, personMinutes: 30 });
    expect([withQuestionsPersonMinutes(block, 0).personMinutes, withQuestionsPersonMinutes(block, 99_999).personMinutes, withQuestionsPersonMinutes(block, 12.4).personMinutes]).toEqual([1, 1440, 12]);
    expect(withQuestionsPersonMinutes({ ...block, personMinutes: 30 }, undefined)).toEqual(block);
    expect(questionsOf({ by: "ai", personMinutes: 30 })?.personMinutes).toBe(30);
    expect(questionsOf({ by: "ai" })?.personMinutes).toBeUndefined();
  });
});
