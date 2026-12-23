import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { fmt } from "../src/lib/i18n/index.js";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { sentenceText, startWaitingText } from "../src/lib/workflows/run-model";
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

/** What a reader sees of some markup: its text, with no comment and no tag. */
const textOf = (html: string): string => html.replace(/<!--[^>]*-->/g, "").replace(/<[^>]+>/g, "");

const accepted = (body: string): string[] =>
  [...body.matchAll(/<p[^>]*data-testid="workflow-step-accepted"[^>]*>([\s\S]*?)<\/p>/g)].map((match) => textOf(match[1] ?? ""));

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
      // Other output keeps its key alongside the localized name.
      expect(body).toContain(`title="program">${copy.runView.outputNames.program}<`);
    }
    expect(accepted(drawn("ko", { folderTrustAccepted: true }))[0]).toMatch(HANGUL);
  });

  it("[TC-PDWEB-184] each alone, and nothing when the start accepted nothing", () => {
    expect(accepted(drawn("en", { folderTrustAccepted: true }))).toEqual([fmt(copies.en.runView.acceptedFolderTrust, { setting: copies.en.settings.allowBypass })]);
    expect(accepted(drawn("en", { bypassWarningAccepted: true }))).toEqual([fmt(copies.en.runView.acceptedBypassWarning, { setting: copies.en.settings.allowBypass })]);
    expect(accepted(drawn("en", { program: "claude", state: "idle" }))).toEqual([]);
  });
});

describe("[TC-PDWEB-308] the run page says why a start left the folder-trust question to a person", () => {
  const message = "claude started and is asking something first (a folder-trust question: the folder declares MCP servers, and a start answers it only for a folder that declares nothing)";
  const waiting = (locale: "en" | "ko", output: Record<string, unknown>): string => {
    page.data = { locale, messages: locale === "en" ? english : korean };
    const view = { ...step(output), status: "needs-attention", code: "START_WAITING", message };
    return render(RunStepDetail, { props: { step: view, node: null, session: null, now: Date.parse("2026-12-14T08:00:10.000Z") } }).body;
  };
  const said = (body: string): string =>
    textOf(/data-testid="workflow-step-message"[^>]*>([\s\S]*?)<\/p>/.exec(body)?.[1] ?? "").replaceAll("&#39;", "'").trim();

  it("[TC-PDWEB-308] names what the folder has, in the contract's order and the reader's words, with no code and no raw row", () => {
    for (const locale of ["en", "ko"] as const) {
      const copy = copies[locale].runView;
      const words = copy.trustWait;
      const what = (...named: string[]): string => [words.asked, fmt(words.declaresHere, { what: named.join(", ") }), words.answerInSession, words.trustParent].join(" ");
      expect(said(waiting(locale, { folderTrustDeclares: ["settings"] }))).toBe(what(copy.declaresSettings));
      expect(said(waiting(locale, { folderTrustDeclares: ["mcp", "hooks", "settings"] }))).toBe(what(copy.declaresSettings, copy.declaresHooks, copy.declaresMcp));
      expect(said(waiting(locale, { folderTrustDeclares: ["mcp", "skills"] }))).toBe(what(copy.declaresMcp));
      const body = waiting(locale, { folderTrustDeclares: ["mcp"] });
      expect(body).not.toContain("START_WAITING");
      expect(body).not.toContain("folderTrustDeclares");
      expect(accepted(body)).toEqual([]);
      expect(/\{\w+\}/.test(said(body))).toBe(false);
    }
    expect(said(waiting("ko", { folderTrustDeclares: ["hooks"] }))).toMatch(HANGUL);
    // No word this page knows: the wait, with no cause, and never the word.
    const unknown = waiting("en", { folderTrustDeclares: ["skills"] });
    expect(said(unknown)).toBe([copies.en.runView.trustWait.asked, copies.en.runView.trustWait.noCause, copies.en.runView.trustWait.answerInSession, copies.en.runView.trustWait.trustParent].join(" "));
    expect(unknown).not.toContain("skills");
    // A record that names no cause: the reader's sentence, never the agent's line (TC-PDWEB-337).
    const older = waiting("en", {});
    expect(said(older)).toBe(copies.en.runView.trustWait.leftAtStart);
    expect(older).not.toContain("START_WAITING");
  });
});

describe("[TC-PDWEB-309] the run page names the folder a start trusted for its owner", () => {
  it("[TC-PDWEB-309] in the folder's sentence, whole, in each language, and the plain sentence for a record without it", () => {
    const folder = `/home/user/${"deep/".repeat(40)}issue-42 😀`;
    for (const locale of ["en", "ko"] as const) {
      const copy = copies[locale];
      const setting = copy.settings.allowBypass;
      const body = drawn(locale, { program: "claude", folderTrustAccepted: true, trustedFolder: folder, bypassWarningAccepted: true });
      expect(accepted(body)).toEqual([fmt(copy.runView.acceptedFolderTrustIn, { setting, folder }), fmt(copy.runView.acceptedBypassWarning, { setting })]);
      expect(accepted(body)[0]?.endsWith(folder)).toBe(true);
      expect(body).not.toContain("trustedFolder");
      expect(body).toContain(`title="program">${copy.runView.outputNames.program}<`);
      // A record from before the folder was kept, or one with none.
      for (const trustedFolder of [undefined, "", 7]) {
        expect(accepted(drawn(locale, { folderTrustAccepted: true, trustedFolder }))).toEqual([fmt(copy.runView.acceptedFolderTrust, { setting })]);
      }
    }
    // The sentence wraps inside the panel rather than widening it: a folder is one long word, and
    // `break-words` let it set the grid's width (measured on the run page at 390 px: 913 px wide).
    expect(drawn("en", { folderTrustAccepted: true, trustedFolder: folder })).toMatch(/<p class="[^"]*wrap-anywhere[^"]*" data-testid="workflow-step-accepted">/);
  });
});

describe("[TC-PDWEB-320] the run page says why a start waits at the folder question, names the folder apart, and what a person can do", () => {
  const waiting = (locale: "en" | "ko", output: Record<string, unknown>): string => {
    page.data = { locale, messages: locale === "en" ? english : korean };
    const view = { ...step(output), status: "needs-attention", code: "START_WAITING", message: "claude started and is asking something first (a folder-trust question: it is the home folder or a folder above it)" };
    return render(RunStepDetail, { props: { step: view, node: null, session: null, now: Date.parse("2026-12-14T08:00:10.000Z") } }).body;
  };
  const message = (body: string): string => /data-testid="workflow-step-message"[^>]*>([\s\S]*?)<\/p>/.exec(body)?.[1] ?? "";
  const said = (body: string): string => textOf(message(body)).replaceAll("&#39;", "'").trim();
  const folderIn = (body: string): string | null => /<bdi dir="ltr"[^>]*data-testid="workflow-step-folder"[^>]*>([^<]*)<\/bdi>/.exec(message(body))?.[1] ?? null;
  // An Arabic folder name: drawn apart, it cannot pull the words around it into its direction.
  const folder = "/home/user/\u0645\u0634\u0631\u0648\u0639/issue-42 \u{1F600}";

  it("[TC-PDWEB-320] each cause in each language, the folder in its own isolated element, and both things a person can do", () => {
    for (const locale of ["en", "ko"] as const) {
      const copy = copies[locale].runView;
      const words = copy.trustWait;
      const sentence = (cause: string, named = true): string => [named ? fmt(words.askedIn, { folder }) : words.asked, cause, words.answerInSession, words.trustParent].join(" ");
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ folderTrustFolder: folder, folderTrustDeclares: ["settings", "mcp"] }, sentence(fmt(words.declaresHere, { what: `${copy.declaresSettings}, ${copy.declaresMcp}` }))],
        [{ folderTrustFolder: folder, folderTrustDeclares: ["hooks"], folderTrustWhy: "below" }, sentence(fmt(words.declaresBelow, { what: copy.declaresHooks }))],
        [{ folderTrustFolder: folder, folderTrustWhy: "home" }, sentence(words.home)],
        [{ folderTrustFolder: folder, folderTrustWhy: "unlooked" }, sentence(words.unlooked)],
        // [TC-PDWEB-334] Another user can change the folder.
        [{ folderTrustFolder: folder, folderTrustWhy: "shared" }, sentence(words.shared)],
        // A word this page does not know: the wait, with no cause, and never the word.
        [{ folderTrustFolder: folder, folderTrustWhy: "other" }, sentence(words.noCause)],
        [{ folderTrustFolder: folder, folderTrustWhy: "network-share" }, sentence(words.noCause)],
        // An agent that did not say which folder: the sentence names none.
        [{ folderTrustWhy: "unlooked" }, sentence(words.unlooked, false)],
      ];
      for (const [output, want] of cases) {
        const body = waiting(locale, output);
        expect(said(body)).toBe(want);
        expect(folderIn(body)).toBe(output.folderTrustFolder === undefined ? null : folder);
        for (const raw of ["START_WAITING", "folderTrustWhy", "folderTrustFolder", "network-share", ">other<", "home folder or a folder above it)"]) expect(body).not.toContain(raw);
      }
      // Held: the step's folder had an empty part.
      expect(said(waiting(locale, { folderTrustHeld: true }))).toBe([words.mayAsk, words.held, words.answerInSession, words.trustParent].join(" "));
    }
    expect(said(waiting("ko", { folderTrustFolder: folder, folderTrustWhy: "home" }))).toMatch(HANGUL);
    // The sentence wraps inside the panel: with `break-words` a long folder set the panel's width
    // (measured on the run page at 390 px: the sentence 421 px wide in a 340 px panel).
    expect(waiting("en", { folderTrustFolder: folder, folderTrustWhy: "home" })).toMatch(/<p class="[^"]*\bwrap-anywhere\b[^"]*" data-testid="workflow-step-message">/);
  });

  it("[TC-PDWEB-320] an accepted folder is drawn apart too, and no sentence leaves a placeholder", () => {
    for (const locale of ["en", "ko"] as const) {
      const body = drawn(locale, { folderTrustAccepted: true, trustedFolder: folder });
      expect(body).toMatch(/<p class="wrap-anywhere" data-testid="workflow-step-accepted">[^]*<bdi dir="ltr"[^>]*data-testid="workflow-step-folder"/);
      const words = Object.values(copies[locale].runView.trustWait);
      expect(words.every((sentence) => !/\{(?!folder\}|what\}|version\})\w+\}/.test(sentence))).toBe(true);
    }
  });
});

describe("[TC-PDWEB-321] the run page says what a dry run's start found a run would do, and that it stops for a person", () => {
  const waiting = (locale: "en" | "ko", output: Record<string, unknown>): string => {
    page.data = { locale, messages: locale === "en" ? english : korean };
    const view = { ...step(output), status: "needs-attention", code: "START_WAITING", message: "claude started and is asking something first" };
    return render(RunStepDetail, { props: { step: view, node: null, session: null, now: Date.parse("2026-12-14T08:00:10.000Z") } }).body;
  };
  const said = (body: string): string => textOf(/data-testid="workflow-step-message"[^>]*>([\s\S]*?)<\/p>/.exec(body)?.[1] ?? "").replaceAll("&#39;", "'").trim();

  it("[TC-PDWEB-321] would answer, would wait with why, the warning, and could not tell, in each language", () => {
    const folder = "/home/user/work/issue-42";
    for (const locale of ["en", "ko"] as const) {
      const copy = copies[locale].runView;
      const words = copy.trustWait;
      const asked = fmt(words.askedIn, { folder });
      expect(said(waiting(locale, { dryRunStart: "would-answer", folderTrustFolder: folder }))).toBe([asked, words.dryWouldAnswer, words.dryStops, words.trustParent].join(" "));
      expect(said(waiting(locale, { dryRunStart: "would-answer" }))).toBe([words.dryWarning, words.dryStops].join(" "));
      expect(said(waiting(locale, { dryRunStart: "would-wait", folderTrustFolder: folder, folderTrustWhy: "home" }))).toBe([asked, words.home, words.dryWouldWait, words.dryStops, words.trustParent].join(" "));
      // [TC-PDWEB-334] A run would wait too: another user can change the folder.
      expect(said(waiting(locale, { dryRunStart: "would-wait", folderTrustFolder: folder, folderTrustWhy: "shared" }))).toBe([asked, words.shared, words.dryWouldWait, words.dryStops, words.trustParent].join(" "));
      expect(said(waiting(locale, { dryRunStart: "would-wait", folderTrustFolder: folder, folderTrustHeld: true }))).toBe([asked, words.held, words.dryWouldWait, words.dryStops, words.trustParent].join(" "));
      expect(said(waiting(locale, { dryRunStart: "could-not-tell" }))).toBe([words.dryCouldNotTell, words.dryStops].join(" "));
      expect(waiting(locale, { dryRunStart: "could-not-tell" })).not.toContain("dryRunStart");
    }
    // The dry-run switch says it before a person starts one.
    expect(copies.en.dryRun.stillReal).toContain("It never answers a CLI's question about trusting a folder or accepts its warning about a mode that asks before nothing");
    expect(korean.workflows.dryRun.stillReal.length).toBeGreaterThan(english.workflows.dryRun.stillReal.length / 3);
  });
});

describe("[TC-PDWEB-333] the run page says a start waits because the host's agent is too old to check the folder", () => {
  const waiting = (locale: "en" | "ko", output: Record<string, unknown>): string => {
    page.data = { locale, messages: locale === "en" ? english : korean };
    const view = { ...step(output), status: "needs-attention", code: "START_WAITING", message: "claude started and is asking something first" };
    return render(RunStepDetail, { props: { step: view, node: null, session: null, now: Date.parse("2026-12-14T08:00:10.000Z") } }).body;
  };
  const said = (body: string): string => textOf(/data-testid="workflow-step-message"[^>]*>([\s\S]*?)<\/p>/.exec(body)?.[1] ?? "").replaceAll("&#39;", "'").trim();

  it("[TC-PDWEB-333] names the release, says to update it or answer in the session, in a run and a dry run, in each language", () => {
    for (const locale of ["en", "ko"] as const) {
      const words = copies[locale].runView.trustWait;
      const older = fmt(words.olderAgent, { version: "0.1.49" });
      expect(said(waiting(locale, { startConsentFloor: "0.1.49" }))).toBe([words.mayAsk, older, words.trustParent].join(" "));
      // A dry run's start was sent nothing to act on either: the same reason, then that it stops.
      expect(said(waiting(locale, { startConsentFloor: "0.1.49", dryRunStart: "could-not-tell" }))).toBe([words.mayAsk, older, words.dryStops].join(" "));
      expect(older).toContain("0.1.49");
      expect(waiting(locale, { startConsentFloor: "0.1.49" })).not.toContain("startConsentFloor");
      // Only a release number is drawn; anything else is the sentence a record without it gets.
      expect(said(waiting(locale, { startConsentFloor: "<b>9</b>" }))).not.toContain("<b>");
      expect(said(waiting(locale, { startConsentFloor: "<b>9</b>", dryRunStart: "could-not-tell" }))).toBe([words.dryCouldNotTell, words.dryStops].join(" "));
    }
    expect(fmt(korean.workflows.runView.trustWait.olderAgent, { version: "0.1.49" })).toMatch(HANGUL);
    expect(english.workflows.runView.trustWait.olderAgent).toMatch(/update the agent/i);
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

describe("[TC-PDWEB-337] a start that waits with no cause says so in the reader's words, never the agent's line", () => {
  const line = "claude started and is asking something first";
  const panel = (locale: "en" | "ko", view: Partial<WorkflowStepView>): string => {
    page.data = { locale, messages: locale === "en" ? english : korean };
    const shown = { ...step({}), status: "needs-attention", code: "START_WAITING", message: line, ...view } as WorkflowStepView;
    return render(RunStepDetail, { props: { step: shown, node: null, session: null, now: Date.parse("2026-12-14T08:00:10.000Z") } }).body;
  };
  const said = (body: string): string =>
    textOf(/data-testid="workflow-step-message"[^>]*>([\s\S]*?)<\/p>/.exec(body)?.[1] ?? "").replaceAll("&#39;", "'").trim();

  it("[TC-PDWEB-337] in the step panel and on the timeline, in each language, with no code and no English line", () => {
    for (const locale of ["en", "ko"] as const) {
      const sentence = copies[locale].runView.trustWait.leftAtStart;
      // A question no profile knows, one after an accepted answer, and a record with no output.
      for (const view of [{ output: {} }, { output: { bypassWarningAccepted: true } }, { output: null }, { message: "claude started, the bypass warning accepted, and it is asking something else first" }]) {
        const body = panel(locale, view);
        expect(said(body)).toBe(sentence);
        expect(body).not.toContain("START_WAITING");
        expect(body).not.toContain("claude started");
      }
      // The timeline's row says the same sentence (it draws no folder).
      const row = startWaitingText({}, copies[locale].runView, false, "START_WAITING");
      expect(row && sentenceText(row)).toBe(sentence);
      expect(startWaitingText(null, copies[locale].runView, false, "START_WAITING")).not.toBeNull();
    }
    expect(copies.ko.runView.trustWait.leftAtStart).toMatch(HANGUL);
    expect(copies.ko.runView.trustWait.leftAtStart).not.toContain("\u00B7");
    // A wait that names its cause keeps its own sentence; another code keeps its own words.
    expect(said(panel("en", { output: { folderTrustWhy: "home", folderTrustFolder: "/home/u" } }))).toContain(copies.en.runView.trustWait.home);
    expect(said(panel("en", { output: { folderTrustWhy: "home", folderTrustFolder: "/home/u" } }))).not.toContain(copies.en.runView.trustWait.leftAtStart);
    expect(said(panel("en", { code: "START_TIMEOUT", message: "claude did not become ready in time" }))).toContain("The AI program did not become ready in time");
    expect(startWaitingText({}, copies.en.runView, false, "START_TIMEOUT")).toBeNull();
  });
});
