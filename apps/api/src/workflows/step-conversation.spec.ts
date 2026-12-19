import { afterEach, describe, expect, it, setDefaultTimeout, setSystemTime } from "bun:test";
import { appendFileSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Host } from "../hosts/host.entity";
import { ResourceShare } from "../fleet/resource-share.entity";
import { cleanConversationHosts, conversationHost, type ConversationHost } from "./conversation-host.fixture";
import { HOST } from "./engine.fixture";
import { CONVERSATION_BYTES, CONVERSATION_FLOOR_MS, insideHome, StepConversations, type ConversationQuestion, type StepConversation } from "./step-conversation";
import { cleanTeamFixtures, OWNER_SCOPE, plainFlow, teamFixture, type TeamFixture } from "./team-workflow.fixture";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** A step's conversation, from the route that is asked for it to the file on the host. */

setDefaultTimeout(20_000);
afterEach(async () => {
  setSystemTime();
  await cleanTeamFixtures();
  await cleanConversationHosts();
});

const SAID = "S3CRET-WORDS";
const PLACE = ".claude/projects/app/1f0c.jsonl";
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const answer = (text: string): string => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const prompt = (text: string): string => line({ type: "user", message: { role: "user", content: text } });
/** The floor between two questions of a reader has passed. */
const later = (): void => void setSystemTime(new Date(Date.now() + CONVERSATION_FLOOR_MS));
const words = (conversation: StepConversation | undefined): string[] => (conversation?.entries ?? []).map((entry) => ("text" in entry ? entry.text : entry.kind));

interface Open {
  f: TeamFixture;
  host: ConversationHost;
  workflowId: string;
  runId: string;
  stepId: string;
  path: string;
  ask(path?: string): Promise<{ status: number; code?: string; body: string; conversation?: StepConversation }>;
}

/** A run of the owner's whose one step ended and said where its conversation is kept; `place` is made absolute unless it is. */
async function opened(output: (home: string) => Record<string, unknown> = (home) => ({ exitCode: 0, transcriptPath: join(home, PLACE) }), over: Partial<WorkflowStep> = {}): Promise<Open> {
  const host = await conversationHost();
  await host.put(PLACE, prompt("What is in it?") + answer(SAID));
  const f = await teamFixture({ agentFiles: host.files });
  const workflowId = await f.save(plainFlow());
  f.as("owner");
  const { run } = (await (await f.start(workflowId)).json()) as { run: { id: string } };
  const stepId = crypto.randomUUID();
  await f.db.getRepository(Host).insert({ id: HOST, organizationId: OWNER_SCOPE, label: "build-1" });
  await f.db.getRepository(WorkflowStep).insert({
    id: stepId, runId: run.id, organizationId: OWNER_SCOPE, nodeId: "build", nodeType: "host.exec", status: "succeeded", attempt: 0, wakes: 0, branch: null, output: output(host.home), code: null, message: null,
    hostId: HOST, wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null, carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: new Date(), ...over,
  } as never);
  const path = `/workflows/runs/${run.id}/steps/${stepId}/conversation`;
  return {
    f, host, workflowId, runId: run.id, stepId, path,
    async ask(asked = path) {
      const response = await f.request("GET", asked);
      const body = await response.text();
      const read = JSON.parse(body) as { conversation?: StepConversation; error?: { code: string } };
      return { status: response.status, body, ...(read.error ? { code: read.error.code } : {}), ...(read.conversation ? { conversation: read.conversation } : {}) };
    },
  };
}

describe("[TC-PDAUTO-376] a request names a run and a step, never a file", () => {
  it("[TC-PDAUTO-376] the step's own place is read", async () => {
    const { ask, host } = await opened();
    const { status, conversation } = await ask();
    expect([status, words(conversation)]).toEqual([200, ["What is in it?", SAID]]);
    expect(host.asked).toEqual(["list ", `stat ${PLACE}`, `read ${PLACE}`]);
  });

  it("[TC-PDAUTO-376] a path in the request is refused, whatever it is called, and nothing is read", async () => {
    const { ask, host, path } = await opened();
    await host.put("other.jsonl", answer("another file"));
    for (const name of ["path", "file", "transcriptPath", "root", "hostId", "Attempt"]) {
      expect(await ask(`${path}?${name}=${encodeURIComponent(join(host.home, "other.jsonl"))}`)).toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    }
    for (const attempt of ["0", "-1", "1.5", "/etc/x.jsonl", ""]) expect(await ask(`${path}?attempt=${attempt}`)).toMatchObject({ status: 400 });
    expect(host.asked).toEqual([]);
  });

  it("[TC-PDAUTO-376] an earlier attempt is asked for by its number, also while the step is on its next", async () => {
    const { ask, host, path } = await opened((home) => ({ launchedAt: "x", earlierAttempts: 2, previousAttempts: [{ transcriptPath: join(home, PLACE) }, { exitCode: 75 }] }), { status: "waiting" });
    expect(words((await ask(`${path}?attempt=3`)).conversation)).toEqual(["What is in it?", SAID]);
    const asked = host.asked.length;
    // The attempt under way says no place yet, the fourth said none, and the first is no longer kept.
    for (const none of [path, `${path}?attempt=4`, `${path}?attempt=1`, `${path}?attempt=9`]) expect(await ask(none)).toMatchObject({ status: 404, code: "CONVERSATION_NONE" });
    expect(host.asked).toHaveLength(asked);
  });

  it("[TC-PDAUTO-376] a step that says no place, or that ran on no host, has none", async () => {
    expect(await (await opened(() => ({ exitCode: 0 }))).ask()).toMatchObject({ status: 404, code: "CONVERSATION_NONE" });
    expect(await (await opened(undefined, { hostId: null })).ask()).toMatchObject({ status: 404, code: "CONVERSATION_NONE" });
    expect(await (await opened(undefined, { nodeType: "http.request" })).ask()).toMatchObject({ status: 404, code: "CONVERSATION_NONE" });
  });

  it("[TC-PDAUTO-384] a place in the home of an agent.run is the host's home, with every check of a whole path", async () => {
    const run = { nodeType: "agent.run" };
    const { ask, host, path } = await opened(() => ({ transcriptPath: `~/${PLACE}`, previousAttempts: [{ transcriptPath: `~/${PLACE}` }, { code: "AGENT_RUN_LOST" }] }), run);
    expect(words((await ask()).conversation)).toEqual(["What is in it?", SAID]);
    expect(host.asked).toEqual(["list ", `stat ${PLACE}`, `read ${PLACE}`]);
    expect(words((await ask(`${path}?attempt=1`)).conversation)).toEqual(["What is in it?", SAID]);
    expect(await ask(`${path}?attempt=2`)).toMatchObject({ status: 404, code: "CONVERSATION_NONE" });
    for (const outside of ["~/../x.jsonl", "~/a/../../x.jsonl", "~//etc/x.jsonl", "~root/x.jsonl"]) {
      expect(await (await opened(() => ({ transcriptPath: outside }), run)).ask()).toMatchObject({ status: 403, code: "CONVERSATION_OUTSIDE_HOME" });
    }
    const linked = await opened(() => ({ transcriptPath: "~/link.jsonl" }), run);
    symlinkSync(join(linked.host.home, PLACE), join(linked.host.home, "link.jsonl"));
    expect(await linked.ask()).toMatchObject({ status: 403, code: "CONVERSATION_LINK" });
  });

  it("[TC-PDAUTO-376] a step of another run is not reached through this one", async () => {
    const { ask, f, workflowId, stepId } = await opened();
    const other = ((await (await f.start(workflowId)).json()) as { run: { id: string } }).run.id;
    expect(await ask(`/workflows/runs/${other}/steps/${stepId}/conversation`)).toMatchObject({ status: 404, code: "STEP_NOT_FOUND" });
  });
});

describe("[TC-PDAUTO-377] only a plain .jsonl file inside the home is read", () => {
  const refused = async (place: (host: { home: string }) => string, prepare: (host: ConversationHost) => void = () => undefined) => {
    const { ask, host } = await opened((home) => ({ exitCode: 0, transcriptPath: place({ home }) }));
    prepare(host);
    const { status, code, body } = await ask();
    expect(body).not.toContain(SAID);
    expect(host.asked.filter((what) => what.startsWith("read"))).toEqual([]);
    return [status, code];
  };

  it("[TC-PDAUTO-377] a place outside the home, however it is spelled", async () => {
    const outside = [403, "CONVERSATION_OUTSIDE_HOME"];
    expect(await refused(() => "/etc/passwd.jsonl")).toEqual(outside);
    // Beside the home, under a name that begins as it does.
    expect(await refused(({ home }) => `${home}-other/a.jsonl`)).toEqual(outside);
    expect(await refused(({ home }) => `${home}/../elsewhere/a.jsonl`, (host) => writeFileSync(join(host.outside, "a.jsonl"), answer(SAID)))).toEqual(outside);
    expect(await refused(({ home }) => `${home}/.claude/./projects/app/1f0c.jsonl`)).toEqual(outside);
    expect(await refused(() => PLACE)).toEqual(outside);
  });

  it("[TC-PDAUTO-377] a name with another ending, before the host is asked", async () => {
    expect(await refused(({ home }) => `${home}/.ssh/id_ed25519`)).toEqual([403, "CONVERSATION_NOT_JSONL"]);
    expect(await refused(({ home }) => `${home}/${PLACE}.bak`)).toEqual([403, "CONVERSATION_NOT_JSONL"]);
  });

  it("[TC-PDAUTO-377] a link: the file itself, a folder on the way, and one that leaves the home", async () => {
    const link = [403, "CONVERSATION_LINK"];
    expect(await refused(({ home }) => `${home}/one.jsonl`, (host) => symlinkSync(join(host.home, PLACE), join(host.home, "one.jsonl")))).toEqual(link);
    expect(await refused(({ home }) => `${home}/way/projects/app/1f0c.jsonl`, (host) => symlinkSync(join(host.home, ".claude"), join(host.home, "way")))).toEqual(link);
    expect(await refused(({ home }) => `${home}/out/a.jsonl`, (host) => { writeFileSync(join(host.outside, "a.jsonl"), answer(SAID)); symlinkSync(host.outside, join(host.home, "out")); })).toEqual(link);
  });

  it("[TC-PDAUTO-377] a folder, and a file that is no file to read through (a pipe)", async () => {
    const notFile = [403, "CONVERSATION_NOT_FILE"];
    expect(await refused(({ home }) => `${home}/folder.jsonl`, (host) => mkdirSync(join(host.home, "folder.jsonl")))).toEqual(notFile);
    expect(await refused(({ home }) => `${home}/pipe.jsonl`, (host) => expect(Bun.spawnSync(["mkfifo", join(host.home, "pipe.jsonl")]).exitCode).toBe(0))).toEqual(notFile);
  });

  it("[TC-PDAUTO-377] a file that becomes a link between the look and the read is not read", async () => {
    const { ask, host } = await opened();
    let done = false;
    host.before = (what) => {
      if (what !== "read" || done) return;
      done = true;
      writeFileSync(join(host.home, "other.jsonl"), answer(SAID));
      rmSync(join(host.home, PLACE));
      symlinkSync(join(host.home, "other.jsonl"), join(host.home, PLACE));
    };
    const { status, code, body } = await ask();
    expect([status, code, done]).toEqual([403, "CONVERSATION_LINK", true]);
    expect(body).not.toContain(SAID);
  });

  it("[TC-PDAUTO-377] the spelling of a path", () => {
    expect(insideHome("/home/dev/a/b.jsonl", "/home/dev")).toBe("a/b.jsonl");
    expect(insideHome("/home/dev/b.jsonl", "/home/dev/")).toBe("b.jsonl");
    expect(insideHome("/b.jsonl", "/")).toBe("b.jsonl");
    expect(insideHome("~/a/b.jsonl", "/home/dev")).toBe("a/b.jsonl");
    expect(insideHome("~/b.jsonl", "/")).toBe("b.jsonl");
    for (const path of ["~", "~/", "~/../b.jsonl", "~dev/b.jsonl", "/home/dev/~/../b.jsonl"]) expect(insideHome(path, "/home/dev")).toBeNull();
    expect(insideHome("~/b.jsonl", "C:/Users/dev")).toBeNull();
    for (const path of ["/home/dev", "/home/dev/", "/home/dev//b.jsonl", "/home/dev/a/../b.jsonl", "/home/device/b.jsonl", "b.jsonl"]) expect(insideHome(path, "/home/dev")).toBeNull();
    expect(insideHome("/home/dev/b.jsonl", "")).toBeNull();
    expect(insideHome("C:/Users/dev/b.jsonl", "C:/Users/dev")).toBeNull();
  });
});

describe("[TC-PDAUTO-378] the last mebibyte", () => {
  it("[TC-PDAUTO-378] of a longer file only the end is read, and the start is said to be missing", async () => {
    const { ask, host } = await opened();
    // The cut falls inside an emoji of the first line that is read.
    await host.put(PLACE, answer("first") + answer("🚀".repeat(CONVERSATION_BYTES / 4)) + answer("last"));
    const { conversation } = await ask();
    expect(words(conversation)).toEqual(["last"]);
    expect(conversation).toMatchObject({ startMissing: true, broken: 0, unknown: 0 });
  });

  it("[TC-PDAUTO-378] what is broken or not known is counted; a short file's start is not missing", async () => {
    const { ask, host } = await opened();
    await host.put(PLACE, `${answer("one")}{"type":"assis\n${line({ type: "new-kind" })}${line({ type: "attachment" })}${answer("two")}`);
    expect((await ask()).conversation).toMatchObject({ startMissing: false, broken: 1, unknown: 1 });
    await host.put(PLACE, "");
    later();
    expect((await ask()).conversation).toMatchObject({ entries: [], startMissing: false, broken: 0, unknown: 0 });
  });
});

describe("[TC-PDAUTO-379] who reads a step's conversation", () => {
  it("[TC-PDAUTO-379] the owner and a write key; not a read-tier key", async () => {
    const { ask, f, host } = await opened();
    f.as("owner", { apiKey: { keyId: "k", name: "k", tier: "read" } });
    expect(await ask()).toMatchObject({ status: 403, code: "API_KEY_FORBIDDEN" });
    expect(host.asked).toEqual([]);
    f.as("owner", { apiKey: { keyId: "k", name: "k", tier: "write" } });
    expect((await ask()).status).toBe(200);
  });

  it("[TC-PDAUTO-379] a member the run is shared with is refused, with or without a view of the host; one who may use its files is not", async () => {
    const { ask, f, host, path, workflowId } = await opened();
    await f.share(workflowId, "run");
    f.as("member");
    // The run and the step's output are the member's to read.
    expect((await f.request("GET", path.replace(/\/steps.*/, ""))).status).toBe(200);
    expect(await ask()).toMatchObject({ status: 404, code: "HOST_NOT_FOUND" });
    const share = async (level: string): Promise<void> => {
      await f.db.getRepository(ResourceShare).delete({ resourceType: "host" });
      await f.db.getRepository(ResourceShare).insert({ id: crypto.randomUUID(), resourceType: "host", hostId: HOST, sessionKey: null, workflowId: null, homeScope: OWNER_SCOPE, teamId: "t1", level, grantedBy: "owner", ownerTeamMemberId: "tm-owner-t1" } as never);
    };
    await share("view");
    expect((await ask()).status).toBe(403);
    expect(host.asked).toEqual([]);
    await share("operate");
    expect(words((await ask()).conversation)).toContain(SAID);
  });

  it("[TC-PDAUTO-379] another organization hears that there is no such run, and the host's door alone opens nothing", async () => {
    const { ask, f, host } = await opened();
    f.as("stranger");
    expect(await ask()).toMatchObject({ status: 404, code: "RUN_NOT_FOUND" });
    // `other` may use the host's files, and was not given the run.
    await f.db.getRepository(ResourceShare).insert({ id: crypto.randomUUID(), resourceType: "host", hostId: HOST, sessionKey: null, workflowId: null, homeScope: OWNER_SCOPE, teamId: "t1", level: "operate", grantedBy: "owner", ownerTeamMemberId: "tm-owner-t1" } as never);
    f.as("other");
    expect(await ask()).toMatchObject({ status: 404, code: "RUN_NOT_FOUND" });
    expect(host.asked).toEqual([]);
  });

  it("[TC-PDAUTO-379] the audit record says who, which run and which step, once for a reading, and nothing of it is written or logged", async () => {
    const { ask, f, host, runId, stepId, path } = await opened();
    const logged: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => { logged.push(String(chunk)); return true; }) as typeof process.stdout.write;
    const told = console as unknown as Record<string, unknown>;
    const held = ["log", "warn", "error", "debug", "info"].map((name) => [name, told[name]] as const);
    for (const [name] of held) told[name] = (...parts: unknown[]) => void logged.push(parts.map(String).join(" "));
    try {
      f.audited.length = 0;
      const first = await ask();
      expect(first.body).toContain(SAID);
      later();
      await host.put(PLACE, answer(`${SAID} again`));
      expect((await ask(`${path}?since=${first.conversation?.version}`)).body).toContain("again");
      rmSync(join(host.home, PLACE));
      later();
      expect((await ask()).code).toBe("CONVERSATION_MISSING");
    } finally {
      process.stdout.write = write;
      for (const [name, was] of held) told[name] = was;
    }
    expect(f.audited).toEqual([{ action: "workflow.run.conversation", target: { type: "workflow-run", id: runId, metadata: { stepId } }, by: "owner" }]);
    const rows = JSON.stringify([await f.db.getRepository(WorkflowRun).find(), await f.db.getRepository(WorkflowStep).find()]);
    for (const kept of [rows, logged.join("\n"), JSON.stringify(f.audited)]) expect(kept).not.toContain(SAID);
    for (const kept of [logged.join("\n"), JSON.stringify(f.audited)]) expect(kept).not.toContain("1f0c");
  });

  it("[TC-PDAUTO-379] nothing is handed out when the audit record cannot be written", async () => {
    const host = await conversationHost();
    const place = await host.put(PLACE, answer(SAID));
    const reads = new StepConversations(host.files);
    const asked = { reader: "owner", step: { id: "s", nodeType: "agent.start", status: "succeeded", output: { transcriptPath: place } }, attempt: null, host: { scope: OWNER_SCOPE, id: HOST }, since: undefined } as const;
    await expect(reads.read(asked, () => Promise.reject(new Error("no database")))).rejects.toThrow("no database");
  });
});

describe("[TC-PDAUTO-380] a conversation that goes on, and one that cannot be read", () => {
  it("[TC-PDAUTO-380] a file that did not change is neither read nor sent again; one that grew is", async () => {
    const { ask, host, path } = await opened(undefined, { status: "waiting" });
    const first = (await ask()).conversation!;
    later();
    host.asked.length = 0;
    expect((await ask(`${path}?since=${first.version}`)).conversation).toEqual({ version: first.version, unchanged: true });
    expect(host.asked.filter((what) => what.startsWith("read"))).toEqual([]);
    appendFileSync(join(host.home, PLACE), `${answer("more")}{"type":"assis`);
    later();
    const next = (await ask(`${path}?since=${first.version}`)).conversation;
    expect(words(next)).toEqual(["What is in it?", SAID, "more"]);
    // Its last line is still being written: nothing is broken while the step runs.
    expect(next).toMatchObject({ broken: 0 });
  });

  it("[TC-PDAUTO-380] a file that grows between the look and the read is looked at again, and not without end", async () => {
    const { ask, host } = await opened(undefined, { status: "waiting" });
    let times = 0;
    host.before = (what) => {
      if (what === "read" && times++ < 2) appendFileSync(join(host.home, PLACE), answer(`more ${times}`));
    };
    expect(words((await ask()).conversation)).toEqual(["What is in it?", SAID, "more 1", "more 2"]);
    later();
    times = -100;
    host.asked.length = 0;
    expect(await ask()).toMatchObject({ status: 502, code: "CONVERSATION_UNREADABLE" });
    expect(host.asked.filter((what) => what.startsWith("read"))).toHaveLength(4);
  });

  it("[TC-PDAUTO-380] a host that is off, a file that is gone, a folder that is gone and an agent too old each say so", async () => {
    const said = async (prepare: (host: ConversationHost) => void) => {
      const { ask, host } = await opened();
      prepare(host);
      const { status, code } = await ask();
      return [status, code];
    };
    expect(await said((host) => (host.online = false))).toEqual([409, "HOST_OFFLINE"]);
    expect(await said((host) => rmSync(join(host.home, PLACE)))).toEqual([404, "CONVERSATION_MISSING"]);
    expect(await said((host) => rmSync(join(host.home, ".claude"), { recursive: true }))).toEqual([404, "CONVERSATION_MISSING"]);
    expect(await said((host) => { renameSync(join(host.home, ".claude"), join(host.home, "kept")); writeFileSync(join(host.home, ".claude"), "x"); })).toEqual([404, "CONVERSATION_MISSING"]);
    expect(await said((host) => (host.able = false))).toEqual([409, "HOST_FILES_TRANSFER_UNSUPPORTED"]);
  });

  it("[TC-PDAUTO-380] one question of a reader about a step at a time, with a floor between two; others are not held up", async () => {
    const host = await conversationHost();
    const place = await host.put(PLACE, answer("one"));
    let now = 1_000_000;
    const reads = new StepConversations(host.files, () => now);
    let audits = 0;
    const ask = (over: Partial<ConversationQuestion> = {}, id = "s") =>
      reads.read({ reader: "owner", step: { id, nodeType: "agent.start", status: "succeeded", output: { transcriptPath: place } }, attempt: null, host: { scope: OWNER_SCOPE, id: HOST }, since: undefined, ...over }, async () => void audits++);
    const first = ask();
    await expect(ask()).rejects.toMatchObject({ code: "CONVERSATION_SOON", statusCode: 429 });
    // A host that is slow to answer is not asked a second time meanwhile, however long it takes.
    now += 10 * CONVERSATION_FLOOR_MS;
    await expect(ask()).rejects.toMatchObject({ code: "CONVERSATION_SOON" });
    expect(words(await ask({ reader: "member" }))).toEqual(["one"]);
    expect(words(await ask({}, "another step"))).toEqual(["one"]);
    await first;
    now += CONVERSATION_FLOOR_MS - 1;
    await expect(ask()).rejects.toMatchObject({ code: "CONVERSATION_SOON" });
    now += 1;
    await ask();
    expect(audits).toBe(3);
    // A question that failed counts as well: a host that is off is not asked without end.
    now += CONVERSATION_FLOOR_MS;
    host.online = false;
    await expect(ask()).rejects.toMatchObject({ code: "HOST_OFFLINE" });
    await expect(ask()).rejects.toMatchObject({ code: "CONVERSATION_SOON" });
    host.online = true;
    // A reading that nobody went on with is forgotten, and opening it again is recorded again.
    now += 11 * 60_000;
    await ask();
    expect([audits, reads.size]).toEqual([4, 1]);
  });
});
