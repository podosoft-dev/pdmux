import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { PDMUX_NOTIFY_EVENTS } from "@pdmux/core";
import type { Repository } from "typeorm";
import type { QueryRunner } from "typeorm";
import type { Host } from "../hosts/host.entity";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { NotifyTelegramButtons1792300000000 } from "../migrations/1792300000000-NotifyTelegramButtons";
import { NotifyActionLocales1792400000000 } from "../migrations/1792400000000-NotifyActionLocales";
import { TARGET_CHANNELS } from "../notify/notify-channels";
import { NotifyService, type NotifyRequest } from "../notify/notify-service";
import type { Workflow, WorkflowRun, WorkflowStep } from "../workflows/workflow.entity";
import { claimOverlapNotice } from "../claims/claim-notices";
import { NoteWaiting } from "../notes/note-waiting";
import type { SessionNote, SessionNoteMute } from "../notes/session-note.entity";
import { HostOfflineNotices } from "./host-offline-notices";
import { fill, NOTICE_COPY, NOTICE_LOCALES, noticeLocale, resetsIn } from "./notice-copy";
import { PdmuxNotices } from "./pdmux-notices";
import { SessionNotices } from "./session-notices";
import { WORKFLOW_DECIDE_ACTION, WorkflowNotices } from "./workflow-notices";

const NOW = Date.parse("2026-12-10T09:00:00Z");
const ORIGIN = "https://pdmux.example.com";
const HOST = { id: "h1", label: "build-1" };
const PLACEHOLDER = /\{\w+\}/;
const HANGUL = /[가-힣]/;

const RUN = { id: "run-1", workflowId: "wf-1", organizationId: "org-1", ownerId: "user-1" } as WorkflowRun;
const ASK = {
  id: "step-ask", nodeId: "ask", nodeType: "approval", deadlineAt: null, wakeKind: "approval",
  output: { title: "Ship it?", options: [{ id: "go", label: "Ship" }, { id: "stop", label: "Hold" }] },
} as unknown as WorkflowStep;
// The engine's own approval for a run a webhook started (`workflow-engine.ts`).
const START = {
  id: "step-start", nodeId: "start", nodeType: "trigger.webhook", deadlineAt: null, wakeKind: "approval",
  output: { title: "Start nightly?", message: "A webhook wants to start this workflow.", options: [{ id: "approve", label: "Start" }, { id: "reject", label: "Do not start" }], start: true },
} as unknown as WorkflowStep;
const OPEN = { ...ASK, id: "step-open", output: { options: [] } } as unknown as WorkflowStep;
const FAILED = { id: "step-cmd", nodeId: "cmd", nodeType: "host.exec", deadlineAt: null } as unknown as WorkflowStep;

function workflowNotices(notices: PdmuxNotices, userLocale?: (userId: string) => Promise<string | null>, name: string | null = "nightly"): WorkflowNotices {
  return new WorkflowNotices(notices, {
    workflows: { findOne: async () => name === null ? null : { id: "wf-1", name } } as unknown as Pick<Repository<Workflow>, "findOne">,
    steps: { findOne: async ({ where }: { where: { id: string } }) => ({ ...(where.id === START.id ? START : ASK), run: RUN }) } as unknown as Pick<Repository<WorkflowStep>, "findOne">,
    authority: { ceilingFor: async () => "admin" },
    decide: async () => {},
    userName: async () => "Alice",
    ...(userLocale ? { userLocale } : {}),
    now: () => NOW,
  });
}

/** Every kind of notice pdmux sends, through the real senders, as the notifier receives it. */
async function everyNotice(send: (request: NotifyRequest) => Promise<unknown>): Promise<void> {
  const notices = new PdmuxNotices(send, () => ORIGIN);
  const workflows = workflowNotices(notices);
  workflows.run(RUN, "running", null);
  workflows.run(RUN, "succeeded", null);
  workflows.run(RUN, "failed", "EXIT_NONZERO");
  workflows.run(RUN, "cancelled", null);
  workflows.run(RUN, "needs-attention", "SESSION_LOST");
  workflows.run(RUN, "handed-over", null);
  workflows.stepFailed(RUN, FAILED, "EXIT_NONZERO");
  await workflows.issueNotGivenBack(RUN, "ISSUE_TRACKER_UNAVAILABLE", "move-1");
  workflows.approval(RUN, ASK, ASK.output);
  workflows.approval(RUN, START, START.output);
  workflows.approval(RUN, OPEN, OPEN.output);
  workflows.question(RUN, OPEN, { id: "occ-1", kind: "permission" });
  workflows.decided(RUN, ASK, "go", { id: "user-1", name: "Alice" });
  workflows.decided(RUN, START, "approve", { id: "user-1", name: "Alice" });
  await workflows.notify({ organizationId: "org-1", ownerId: "user-1", workflowId: "wf-1", runId: "run-1", nodeId: "tell", title: "Shipped", message: "Build is out", level: "info" });

  const sessions = new SessionNotices(notices, { usagePct: 80, now: () => NOW });
  const waiting = (name: string, program?: string) => ({
    name, tmuxId: `$${name}`, attached: 0, windows: 1,
    activity: { state: "waiting", source: "hook", ...(program ? { program } : {}), since: Math.floor(NOW / 1000) },
  });
  await sessions.noteHeartbeat(HOST, [waiting("w1", "claude"), waiting("w2")], [
    { provider: "claude", account: "work", processes: 1, ts: null, windows: [{ key: "session", label: "5h", usedPct: 85, remainingPct: null, resetsAt: Math.floor(NOW / 1000) + 2 * 3600 + 15 * 60 }] },
    { provider: "codex", processes: 1, ts: null, windows: [{ key: "weekly", usedPct: 90, remainingPct: null, resetsAt: null }] },
  ]);
  // The same session name on a new tmux server: a restart.
  await sessions.noteHeartbeat(HOST, [{ name: "w1", tmuxId: "$other", attached: 0, windows: 1 }], []);

  const hosts = { find: async () => [{ id: "h1", label: "build-1", lastSeenAt: new Date(NOW - 30_000) }] } as unknown as Pick<Repository<Host>, "find">;
  await new HostOfflineNotices(hosts, notices, { afterSec: 300, isConnected: () => false, now: () => NOW }).sweep();

  const side = (claimId: string, session: string, host: string, issue: string | null) => ({ claimId, revision: 1, session, host, issue });
  await notices.emit(claimOverlapNotice({
    repo: "org/app",
    mine: side("c-2", "docs", "build-2", null),
    theirs: side("c-1", "api", "build-1", "PD-1"),
    pairs: [{ mine: "src/a.ts", theirs: "src/**" }, { mine: "docs/*", theirs: "docs/x.md" }, { mine: "a", theirs: "*" }, { mine: "b", theirs: "*" }],
    truncated: false,
  }));
  // One note in one session, and two in another.
  const note = (id: string, tmuxId: string) => ({ id, backend: "tmux", sessionKey: tmuxId, senderName: "api (build-2)", createdAt: new Date(NOW - 120_000), personToldAt: null });
  const notes = { find: async () => [note("n1", "$1"), note("n2", "$2"), note("n3", "$2")], update: async () => ({ affected: 1 }) } as unknown as Repository<SessionNote>;
  const idle = (tmuxId: string) => ({ name: `s${tmuxId}`, tmuxId, attached: 0, windows: 1, activity: { state: "idle", source: "hook", since: NOW / 1000 - 300 } });
  await new NoteWaiting(notes, { find: async () => [] } as unknown as Repository<SessionNoteMute>, notices, () => NOW)
    .noteHeartbeat({ ...HOST, organizationId: "org-1", reportedAt: NOW / 1000, receivedAt: NOW }, [idle("$1"), idle("$2")]);
  await Bun.sleep(10);
}

it("[TC-PDWEB-585] localizes only a missing workflow name, even when a real name matches the English fallback", async () => {
  const requests: NotifyRequest[] = [];
  const notices = new PdmuxNotices(async (request) => { requests.push(request); }, () => ORIGIN);
  await workflowNotices(notices, undefined, null).run(RUN, "running", null);
  await workflowNotices(notices, undefined, "A workflow").run(RUN, "running", null);
  expect(requests.map((request) => request.title)).toEqual(["A workflow: started", "A workflow: started"]);
  expect(requests[0]?.localized?.ko).toMatchObject({ title: "이름 미상: 시작", message: "이름 미상 워크플로의 실행이 시작됐습니다." });
  expect(requests[1]?.localized?.ko).toMatchObject({ title: "A workflow: 시작", message: "A workflow 워크플로의 실행이 시작됐습니다." });
});

describe("[TC-PDNOTIFY-009] pdmux's notices carry English and Korean", () => {
  it("has the same keys and placeholders in both languages, and Korean words in Korean", () => {
    const leaves = (value: unknown, path = ""): Array<[string, string]> =>
      typeof value === "string" ? [[path, value]] : Object.entries(value as object).flatMap(([key, child]) => leaves(child, path ? `${path}.${key}` : key));
    const en = new Map(leaves(NOTICE_COPY.en));
    const ko = new Map(leaves(NOTICE_COPY.ko));
    expect([...ko.keys()]).toEqual([...en.keys()]);
    const names = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? "").sort();
    for (const [key, english] of en) {
      const korean = ko.get(key) ?? "";
      expect(names(korean), key).toEqual(names(english));
      // A sentence with words of its own is translated; "{workflow}: {title}" is all placeholders.
      if (/[a-z]{2}/i.test(english.replace(/\{\w+\}/g, "").replace(/pdmux/g, ""))) expect(korean, key).toMatch(HANGUL);
    }
  });

  it("sends every kind of notice with both languages filled in, buttons included", async () => {
    const requests: NotifyRequest[] = [];
    await everyNotice(async (request) => { requests.push(request); });

    expect(new Set(requests.map((request) => request.event))).toEqual(new Set(PDMUX_NOTIFY_EVENTS.map((entry) => entry.event)));
    for (const request of requests) {
      const where = `${request.event}: ${request.title}`;
      expect(Object.keys(request.localized ?? {}), where).toEqual([...NOTICE_LOCALES]);
      // English is also the text of a target without a language.
      expect(request.localized?.en, where).toEqual({ title: request.title, message: request.message, ...(request.url ? { urlTitle: request.urlTitle } : {}) });
      const korean = request.localized?.ko;
      for (const text of [request.title, request.message, request.urlTitle ?? "", korean?.title, korean?.message, korean?.urlTitle ?? ""]) {
        expect(text, where).not.toMatch(PLACEHOLDER);
      }
      if (request.event !== "workflow.notify") expect(`${korean?.title} ${korean?.message}`, where).toMatch(HANGUL);
      if (request.url) expect(korean?.urlTitle, where).toMatch(HANGUL);
      for (const action of request.actions ?? []) {
        expect(Object.keys(action.labels ?? {}), where).toEqual([...NOTICE_LOCALES]);
        expect(action.labels?.en, where).toBe(action.label);
      }
    }

    const byTitle = (event: string) => requests.filter((request) => request.event === event);
    // What a person typed goes out as typed, in both languages; only pdmux's words change.
    expect(byTitle("workflow.notify")[0]?.localized?.ko).toEqual({ title: "Shipped", message: "Build is out", urlTitle: "실행 열기" });
    const [ask, start, open] = byTitle("workflow.approval.requested");
    expect(ask?.localized?.ko?.title).toBe("nightly: Ship it?");
    expect(ask?.actions?.map((action) => action.labels)).toEqual([{ en: "Ship", ko: "Ship" }, { en: "Hold", ko: "Hold" }]);
    // The engine's start approval is pdmux's own question, so it is asked in Korean.
    expect(start?.localized?.ko).toMatchObject({ title: "nightly: 이 실행을 시작할까요?", message: "nightly 워크플로가 답을 기다립니다: 시작 / 시작하지 않음." });
    expect(start?.actions?.map((action) => action.labels)).toEqual([{ en: "Start", ko: "시작" }, { en: "Do not start", ko: "시작하지 않음" }]);
    expect(open?.localized?.ko?.message).toBe("nightly 워크플로가 답을 기다립니다. 실행을 열어 답하세요.");
    expect(byTitle("workflow.approval.decided").map((request) => request.localized?.ko?.title)).toEqual([
      "nightly: Alice 님이 「Ship」(으)로 답함",
      "nightly: Alice 님이 「시작」(으)로 답함",
    ]);
    expect(byTitle("workflow.run.failed")[0]?.localized?.ko?.message).toBe("nightly 워크플로의 실행이 실패했습니다. 코드: EXIT_NONZERO.");
    expect(byTitle("session.waiting").map((request) => request.localized?.ko?.message)).toEqual([
      "build-1 호스트의 w1 세션에서 claude 프로그램이 질문하고 답을 기다립니다.",
      "build-1 호스트의 w2 세션에서 프로그램이 질문하고 답을 기다립니다.",
    ]);
  });

  it("says when a usage window resets as a span, never as a clock time", async () => {
    const requests: NotifyRequest[] = [];
    await everyNotice(async (request) => { requests.push(request); });
    const [claude, codex] = requests.filter((request) => request.event === "usage.threshold");
    expect(claude?.message).toBe("claude (work) on build-1 has used 85% of its 5h window (alert at 80%). It resets in 2 h 15 min.");
    expect(claude?.localized?.ko?.message).toBe("build-1 호스트의 claude (work) 사용량이 5h 한도의 85% 에 이르렀습니다(알림 기준 80%). 2시간 15분 뒤 초기화됩니다.");
    expect(codex?.localized?.ko?.message).not.toContain("초기화");
    for (const request of requests) expect(JSON.stringify(request)).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(requests.find((request) => request.event === "host.offline")?.localized?.ko).toMatchObject({
      title: "build-1 호스트 오프라인",
      message: "build-1 호스트가 5분 동안 보고하지 않았습니다.",
    });

    expect(resetsIn(30_000, NOTICE_COPY.ko)).toBe("1분 안에 초기화됩니다.");
    expect(resetsIn(40 * 60_000, NOTICE_COPY.en)).toBe("It resets in 40 min.");
    expect(resetsIn((3 * 24 + 4) * 3_600_000, NOTICE_COPY.ko)).toBe("3일 4시간 뒤 초기화됩니다.");
  });

  it("answers a button in the language of the person who pressed it", async () => {
    const run = async (locale: string | null, stepId: string, option: string) => {
      const notices = workflowNotices(new PdmuxNotices(async () => {}, () => ORIGIN), async () => locale);
      return notices.actionHandler().run({ userId: "user-1", payload: { stepId, option }, label: "", via: "link" });
    };
    expect(await run("ko-KR", START.id, "approve")).toBe("「시작」(으)로 답했습니다.");
    expect(await run("ko", ASK.id, "go")).toBe("「Ship」(으)로 답했습니다.");
    expect(await run("ko", ASK.id, "nope")).toBe("이 승인의 답이 아닙니다.");
    expect(await run(null, START.id, "approve")).toBe("Chose Start");
    expect(await run("fr", ASK.id, "go")).toBe("Chose Ship");
  });

  it("[TC-PDNOTIFY-033] names the two sessions, their hosts, the repository, the issue keys and three pattern pairs", async () => {
    const requests: NotifyRequest[] = [];
    await everyNotice(async (request) => { requests.push(request); });
    const overlap = requests.find((request) => request.event === "claim.overlap");
    expect(overlap).toMatchObject({
      severity: "warning",
      title: "org/app: overlapping claims",
      message: "Two sessions claimed overlapping paths in org/app: docs on build-2 and api on build-1 (PD-1). Overlapping: src/a.ts ↔ src/**, docs/* ↔ docs/x.md, a ↔ *, and more. A claim is only a signal; nothing was stopped.",
      url: `${ORIGIN}/`,
      dedupeKey: "claim.overlap:c-1@1:c-2@1",
    });
    expect(overlap?.localized?.ko).toMatchObject({
      title: "org/app: 맡은 작업이 겹침",
      message: "org/app 저장소에서 두 세션이 맡은 경로가 겹칩니다: build-2 호스트의 docs 세션, build-1 호스트의 api 세션(PD-1). 겹치는 경로: src/a.ts ↔ src/**, docs/* ↔ docs/x.md, a ↔ *, 그 밖에 더 있음. 알리기만 하고 아무것도 막지 않았습니다.",
    });
  });

  it("fills placeholders once, so a name with braces stays a name", () => {
    expect(fill("{workflow}: {title}", { workflow: "{title}", title: "x" })).toBe("{title}: x");
    expect(noticeLocale("KO-kr")).toBe("ko");
    expect(noticeLocale(undefined)).toBe("en");
  });
});

// PodoKit's notifier and its real Telegram channel against a stand-in for the Bot API:
// what a Korean reader's chat actually receives.
describe("[TC-PDNOTIFY-009] a Telegram chat gets the language of its reader", () => {
  const BOT_TOKEN = "123456:AAH-test-token-for-the-fake-api_0123";
  const messages: Array<{ chatId: string; text: string; buttons: string[] }> = [];
  let server: ReturnType<typeof Bun.serve> | null = null;
  let previousApiUrl: string | undefined;
  let sql: SQL;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const method = /\/bot[^/]+\/(\w+)$/.exec(new URL(request.url).pathname)?.[1];
        const body = (await request.json().catch(() => ({}))) as { chat_id?: unknown; text?: string; reply_markup?: { inline_keyboard?: Array<Array<{ text: string }>> } };
        if (method === "sendMessage") {
          messages.push({ chatId: String(body.chat_id), text: body.text ?? "", buttons: (body.reply_markup?.inline_keyboard ?? []).flat().map((button) => button.text) });
        }
        return Response.json({ ok: true, result: { message_id: messages.length } });
      },
    });
    previousApiUrl = process.env.TELEGRAM_API_URL;
    process.env.TELEGRAM_API_URL = `http://localhost:${server.port}`;
  });

  afterAll(() => {
    void server?.stop(true);
    if (previousApiUrl === undefined) delete process.env.TELEGRAM_API_URL;
    else process.env.TELEGRAM_API_URL = previousApiUrl;
  });

  beforeEach(async () => {
    messages.length = 0;
    sql = new SQL(":memory:", { adapter: "sqlite" });
    const runner = { connection: { options: { type: "better-sqlite3" } }, query: (text: string) => sql.unsafe(text) } as unknown as QueryRunner;
    await new InitNotifyTargets1792200000000().up(runner);
    await new NotifyTelegramButtons1792300000000().up(runner);
    await new NotifyActionLocales1792400000000().up(runner);
    // The auth and admin tables, reduced to what the notifier reads for a language.
    await sql.unsafe(`CREATE TABLE "user" ("id" text PRIMARY KEY, "email" text, "locale" text)`);
    await sql.unsafe(`INSERT INTO "user" ("id", "email", "locale") VALUES ('user-ko', 'ko@example.com', 'ko')`);
    await sql.unsafe(`INSERT INTO "notify_telegram_links" ("userId", "telegramUserId") VALUES ('user-ko', '1001')`);
    await sql.unsafe(`CREATE TABLE "app_setting" ("key" text PRIMARY KEY, "value" text)`);
    await sql.unsafe(`INSERT INTO "app_setting" ("key", "value") VALUES ('site.locale', 'en')`);
  });

  afterEach(async () => {
    await sql.close();
  });

  it("writes a linked Korean account's private chat in Korean and a group chat in the site language", async () => {
    const notifier = new NotifyService({
      sql,
      provider: "sqlite",
      jobs: () => null,
      env: { NOTIFY_LINK_ORIGIN: ORIGIN },
      logger: { warn: () => {} },
      audit: () => {},
      now: () => NOW,
      actionHandlers: new Map([[WORKFLOW_DECIDE_ACTION, { run: () => "ok" }]]),
      channels: TARGET_CHANNELS,
    });
    for (const [name, chatId] of [["mine", "1001"], ["team", "-100200"]] as const) {
      const target = await notifier.createTarget({ name, channel: "telegram", settings: { botToken: BOT_TOKEN, chatId } }, null);
      await notifier.createRule({ event: "workflow.*", targetId: target.id }, null);
    }
    workflowNotices(new PdmuxNotices((request) => notifier.notify(request), () => ORIGIN)).approval(RUN, START, START.output);
    for (let tries = 0; messages.length < 2 && tries < 100; tries += 1) await Bun.sleep(10);

    const mine = messages.find((message) => message.chatId === "1001");
    const team = messages.find((message) => message.chatId === "-100200");
    expect(mine?.text).toContain("nightly: 이 실행을 시작할까요?");
    expect(mine?.text).toContain("nightly 워크플로가 답을 기다립니다: 시작 / 시작하지 않음.");
    expect(mine?.buttons.join(" | ")).toContain("실행 열기");
    expect(mine?.buttons.some((text) => text.includes("시작하지 않음"))).toBe(true);
    expect(mine?.text).not.toMatch(/Start this run|waiting for an answer/);
    expect(team?.text).toContain("nightly: Start this run?");
    expect(team?.buttons.some((text) => text.includes("Do not start"))).toBe(true);
    expect(team?.text).not.toMatch(HANGUL);
  });
});

describe("[TC-PDFLOW-687] a question the AI hands to a person is told as an approval is", () => {
  it("is the approval event in the owner's feed, once per question, with no buttons and nothing from the screen", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const workflows = workflowNotices({ emit: async (notice: Record<string, unknown>) => { sent.push(notice); } } as unknown as PdmuxNotices);
    workflows.question(RUN, { ...OPEN, output: { desk: { held: { id: "occ-1" } }, secret: "npm test --token=abc" } } as unknown as WorkflowStep, { id: "occ-1", kind: "permission" });
    for (let tries = 0; tries < 50 && sent.length === 0; tries++) await Bun.sleep(2);
    expect(sent).toHaveLength(1);
    const notice = sent[0] ?? {};
    expect(notice).toMatchObject({ event: "workflow.approval.requested", path: "/workflows/runs/run-1", dedupeKey: "workflow.approval.requested:step-open:question:occ-1", personal: { audience: { approvalOwnerId: "user-1" } } });
    expect(notice.actions ?? []).toEqual([]);
    expect(JSON.stringify(notice)).not.toContain("abc");
    expect(JSON.stringify(notice)).toContain("nightly");
  });
});
