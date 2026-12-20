import { afterEach, describe, expect, it, setDefaultTimeout, setSystemTime } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { conversationOf, withEarlierPart, withNewestPart, type ConversationPart } from "@pdmux/core";

import { ResourceShare } from "../fleet/resource-share.entity";
import { cleanConversationHosts, conversationHost } from "./conversation-host.fixture";
import { answer, later, line, opened, PLACE, prompt, SAID, words } from "./conversation-step.fixture";
import { HOST } from "./engine.fixture";
import { CONVERSATION_BYTES, CONVERSATION_FLOOR_MS, StepConversations, type ConversationQuestion, type StepConversation } from "./step-conversation";
import { cleanTeamFixtures, OWNER_SCOPE } from "./team-workflow.fixture";

/** Turning back through a step's conversation, a part at a time, over the route and from the file on the host. */

setDefaultTimeout(20_000);
afterEach(async () => {
  setSystemTime();
  await cleanTeamFixtures();
  await cleanConversationHosts();
});

const bytes = (text: string): number => Buffer.byteLength(text);
/** Notes of the CLI, which nobody is shown, up to a size in bytes: one to four bytes a character. */
const notes = (size: number): string => line({ type: "attachment", text: "日🚀".repeat(Math.ceil(size / 7)) });
const refused = { status: 409, code: "CONVERSATION_CHANGED" };

describe("[TC-PDAUTO-511] the earlier parts of a long conversation", () => {
  it("[TC-PDAUTO-511] each asked for by the from of the one after it, they are the whole conversation, with nothing missing and nothing twice", async () => {
    const { ask, host, path } = await opened();
    const said = Array.from({ length: 900 }, (_, index) => `${index} ${index % 2 ? "日本語の文" : "🚀"}`);
    // Three mebibytes; the limits on what an answer holds cut as well as the mebibyte does.
    await host.put(PLACE, said.map((text, index) => answer(text) + (index % 9 === 4 ? notes(30_000) : "")).join(""));
    const parts: ConversationPart[] = [];
    for (let asked = path; ; asked = `${path}?before=${parts[0]!.from}`) {
      later();
      const { status, conversation } = await ask(asked);
      expect(status).toBe(200);
      expect(conversation?.startMissing).toBe(conversation!.from! > 0);
      parts.unshift(conversation as ConversationPart);
      if (conversation!.from === 0) break;
    }
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.flatMap((part) => words(part as unknown as StepConversation))).toEqual(said);
    const ids = parts.flatMap((part) => part.entries.map((entry) => entry.id));
    expect(new Set(ids).size).toBe(said.length);
    // As the page puts them together.
    const pages = parts.slice(0, -1).reduceRight((all, part) => withEarlierPart(all, all[0]!.from, part)!, withNewestPart([], parts.at(-1)!)!);
    expect(conversationOf(pages)).toMatchObject({ startMissing: false, broken: 0, unknown: 0 });
  });

  it("[TC-PDAUTO-511] a line longer than a mebibyte is said to be left out, once, and what is before it is reached", async () => {
    const { ask, host, path } = await opened();
    await host.put(PLACE, answer("first") + answer("日".repeat(CONVERSATION_BYTES)) + answer("last"));
    const seen: string[] = [];
    let { conversation } = await ask();
    for (;;) {
      seen.unshift(...conversation!.entries!.map((entry) => (entry.kind === "gap" && entry.longLine ? "long line" : "text" in entry ? entry.text : entry.kind)));
      if (conversation!.from === 0) break;
      later();
      ({ conversation } = await ask(`${path}?before=${conversation!.from}`));
    }
    expect(seen).toEqual(["first", "long line", "last"]);
  });

  it("[TC-PDAUTO-511] an earlier part is the same while the file grows", async () => {
    const { ask, host, path } = await opened(undefined, { status: "waiting" });
    await host.put(PLACE, answer("one") + notes(CONVERSATION_BYTES) + answer("two"));
    const { from } = (await ask()).conversation!;
    const part = (await ask(`${path}?before=${from}`)).conversation!;
    appendFileSync(join(host.home, PLACE), `${answer("three")}{"type":"assis`);
    later();
    const again = (await ask(`${path}?before=${from}`)).conversation!;
    expect({ ...again, version: "" }).toEqual({ ...part, version: "" });
  });

  it("[TC-PDAUTO-511] turning back is let through beside the questions for the newest part, each with its own floor", async () => {
    const host = await conversationHost();
    const place = await host.put(PLACE, answer("one") + notes(2 * CONVERSATION_BYTES) + answer("two"));
    let now = 1_000_000;
    const reads = new StepConversations(host.files, () => now);
    const ask = (before: number | null, over: Partial<ConversationQuestion> = {}) =>
      reads.read({ reader: "owner", step: { id: "s", nodeType: "agent.start", status: "waiting", output: { transcriptPath: place } }, attempt: null, host: { scope: OWNER_SCOPE, id: HOST }, since: undefined, before, ...over }, async () => undefined);
    const newest = await ask(null);
    // At once after the newest, as the page does when somebody presses; and the newest again while an earlier part is read.
    const page = ask(newest.from!);
    now += CONVERSATION_FLOOR_MS;
    expect(words(await ask(null))).toEqual(["two"]);
    await page;
    // Neither row of questions may come faster than the floor.
    now += CONVERSATION_FLOOR_MS - 1;
    for (const before of [null, newest.from!]) await expect(ask(before)).rejects.toMatchObject({ code: "CONVERSATION_SOON", statusCode: 429 });
    now += 1;
    expect(await ask(newest.from!)).toMatchObject({ startMissing: true });
    expect(words(await ask(null))).toEqual(["two"]);
  });
});

describe("[TC-PDAUTO-512] who may turn back, what is written of it, and a file that is another one", () => {
  const long = answer("one") + notes(600_000) + notes(600_000) + answer(SAID);

  it("[TC-PDAUTO-512] whoever may not open the host's files is refused an earlier part as well, and the host is not asked", async () => {
    const { ask, f, host, path, workflowId } = await opened();
    await host.put(PLACE, long);
    const { from } = (await ask()).conversation!;
    const before = `${path}?before=${from}`;
    later();
    host.asked.length = 0;
    f.as("owner", { apiKey: { keyId: "k", name: "k", tier: "read" } });
    expect(await ask(before)).toMatchObject({ status: 403, code: "API_KEY_FORBIDDEN" });
    f.as("stranger");
    expect(await ask(before)).toMatchObject({ status: 404, code: "RUN_NOT_FOUND" });
    await f.share(workflowId, "run");
    f.as("member");
    expect(await ask(before)).toMatchObject({ status: 404, code: "HOST_NOT_FOUND" });
    const share = { resourceType: "host", hostId: HOST, sessionKey: null, workflowId: null, homeScope: OWNER_SCOPE, teamId: "t1", grantedBy: "owner", ownerTeamMemberId: "tm-owner-t1" };
    await f.db.getRepository(ResourceShare).insert({ ...share, id: crypto.randomUUID(), level: "view" } as never);
    expect((await ask(before)).status).toBe(403);
    expect(host.asked).toEqual([]);
    await f.db.getRepository(ResourceShare).update({ resourceType: "host" }, { level: "operate" });
    expect((await ask(before)).status).toBe(200);
  });

  it("[TC-PDAUTO-512] every part that is handed out is one audit record, without a word of it and without the path", async () => {
    const { ask, f, host, path, runId, stepId } = await opened();
    await host.put(PLACE, long);
    f.audited.length = 0;
    const { from } = (await ask()).conversation!;
    await ask(`${path}?before=${from}`);
    later();
    await ask();
    await ask(`${path}?before=${from}`);
    // Refused, so nothing was handed out.
    later();
    await ask(`${path}?before=${bytes(long) + 1}`);
    const record = (metadata: object) => ({ action: "workflow.run.conversation", target: { type: "workflow-run", id: runId, metadata: { stepId, ...metadata } }, by: "owner" });
    expect(f.audited as unknown[]).toEqual([record({}), record({ before: from }), record({ before: from })]);
    expect(JSON.stringify(f.audited)).not.toMatch(new RegExp(`${SAID}|jsonl|1f0c`));
  });

  it("[TC-PDAUTO-512] nothing is handed out when its audit record cannot be written, also after the newest part was", async () => {
    const host = await conversationHost();
    const place = await host.put(PLACE, long);
    const reads = new StepConversations(host.files);
    const asked = { reader: "owner", step: { id: "s", nodeType: "agent.start", status: "succeeded", output: { transcriptPath: place } }, attempt: null, host: { scope: OWNER_SCOPE, id: HOST }, since: undefined } as const;
    const { from } = await reads.read({ ...asked, before: null }, async () => undefined);
    await expect(reads.read({ ...asked, before: from! }, () => Promise.reject(new Error("no database")))).rejects.toThrow("no database");
  });

  it("[TC-PDAUTO-512] before is a number and nothing else, and goes without since", async () => {
    const { ask, host, path } = await opened();
    for (const before of ["0", "-1", "1.5", "1e3", "0x10", "/etc/passwd.jsonl", "", "9".repeat(16)]) expect(await ask(`${path}?before=${encodeURIComponent(before)}`)).toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    expect(await ask(`${path}?before=10&since=x`)).toMatchObject({ status: 400 });
    expect(await ask(`${path}?before=10&path=x.jsonl`)).toMatchObject({ status: 400 });
    expect(host.asked).toEqual([]);
  });

  it("[TC-PDAUTO-512] a file that became shorter than the place, or that has no part that ends there, is said to be another one", async () => {
    const { ask, host, path } = await opened();
    await host.put(PLACE, long);
    const { from } = (await ask()).conversation!;
    const before = `${path}?before=${from}`;
    writeFileSync(join(host.home, PLACE), prompt("begun again"));
    expect(await ask(before)).toMatchObject(refused);
    // As long as it was, with lines that end elsewhere.
    later();
    writeFileSync(join(host.home, PLACE), prompt("x") + long);
    expect(await ask(before)).toMatchObject(refused);
    // And so is a place in the middle of a line, or of a character, that nobody was given.
    later();
    expect(await ask(`${path}?before=${bytes(prompt("x")) - 3}`)).toMatchObject(refused);
    later();
    expect((await ask(`${path}?before=${bytes(prompt("x"))}`)).conversation).toMatchObject({ from: 0, startMissing: false });
  });
});
