import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { dirname } from "node:path";
import { LIVE_ADMIN, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";
import { FakeAgent } from "./host-credential-delivery.fixture";
import { databaseBytes, leaksOf, SENTINEL } from "./host-credentials.fixture";

/** Signing a host's CLIs in through the running API, with a real `sh` on the host's side. */

const CODE = "QWER-7Z9XK";
let api: LiveApi;
let admin: Who;
let second: Who;
let member: Who;
let key: Who;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
  return answer.body;
}

type Job = { jobId: string; command: string; args: string[]; stdin: string };
/** A host whose `codex` prints a code and then waits, and whose commands say back what they are given. */
async function host(label: string) {
  const id = String((await ok(admin, "POST", "/hosts", { label })).id);
  const token = String((await ok(admin, "POST", `/hosts/${id}/tokens`, { name: "test" })).token);
  const jobs = new Map<string, ReturnType<typeof Bun.spawn>>();
  const execs: { command: string; args: string[]; stdin?: string }[] = [];
  const agent = new FakeAgent(id, { env: true, file: true });
  const runs = (frame: Record<string, unknown>, answer: (frame: Record<string, unknown>) => void): void => {
    if (frame.type === "exec") {
      const exec = frame.exec as { commandId: string; command: string; args: string[]; stdin?: string };
      execs.push(exec);
      answer({ type: "execResult", result: { commandId: exec.commandId, exitCode: 0, stdout: exec.stdin ?? "", stderr: exec.stdin ?? "" } });
    }
    if (frame.type === "jobStart") {
      const job = frame.job as Job;
      // The CLI in place of codex: the last three arguments are the command.
      const child = Bun.spawn([job.command, ...job.args.slice(0, -3), "sh", "-c", `echo 'https://auth.openai.com/codex/device'; echo '${CODE}'; exec sleep 60`], { stdin: new Blob([job.stdin]), stdout: "pipe", stderr: "ignore", detached: true });
      jobs.set(job.jobId, child);
      answer({ type: "jobState", job: { jobId: job.jobId, state: "running" } });
      void (async () => {
        let seq = 0;
        for await (const chunk of child.stdout) answer({ type: "execOutput", output: { commandId: job.jobId, seq: seq++, stdout: new TextDecoder().decode(chunk) } });
      })();
    }
    if (frame.type === "jobStop") {
      const jobId = String(frame.jobId);
      const child = jobs.get(jobId);
      if (child) process.kill(-child.pid, "SIGKILL");
      jobs.delete(jobId);
      answer({ type: "jobState", job: { jobId, state: child ? "stopped" : "unknown" } });
    }
  };
  const socket = await api.connectAgent(token, { ability: agent.ability!, take: (list) => agent.take(list), runs });
  return { id, jobs, execs, close: () => socket.close() };
}

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "debug", SHUTDOWN_TIMEOUT: "2" });
  admin = (await api.signIn(LIVE_ADMIN)).who;
  await ok(admin, "PUT", "/account/settings", { teams: true });
  const org = String((await ok(admin, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).id);
  await ok(admin, "POST", "/api/auth/organization/set-active", { organizationId: org });
  const join = async (email: string, role: "admin" | "member"): Promise<Who> => {
    const { who, id } = await api.signIn(email);
    // Who may change the fleet is an administrator of the server.
    if (role === "admin") await ok(admin, "POST", "/api/auth/admin/set-role", { userId: id, role });
    await ok(admin, "POST", "/account/org-member", { organizationId: org, userId: id, role });
    await ok(who, "POST", "/api/auth/organization/set-active", { organizationId: org });
    return who;
  };
  second = await join("second@example.com", "admin");
  member = await join("member@example.com", "member");
  key = { "x-api-key": String((await ok(admin, "POST", "/account/api-keys", { name: "admin key", tier: "admin", scopes: [] })).key) };
}, 30_000);
afterAll(async () => { await api?.stop(); });

describe("signing in over a real connection", () => {
  it("[TC-PDHOST-111] a value reaches the command's standard input and nothing else", async () => {
    const at = await host("one");
    const made = await ok(admin, "POST", "/host-credentials", { name: "live-codex", kind: "login", target: "codex-api-key", value: SENTINEL, targets: [{ hostId: at.id }] });
    const stands = async (): Promise<unknown> => ((await ok(admin, "GET", `/hosts/${at.id}/credentials`)).credentials as { state: string }[]).map(({ state }) => state);
    for (let i = 0; i < 100 && JSON.stringify(await stands()) !== '["applied"]'; i += 1) await Bun.sleep(20);
    expect(await stands()).toEqual(["applied"]);
    expect(at.execs.map(({ command, args, stdin }) => [command, args, stdin])).toEqual([["codex", ["login", "--with-api-key"], SENTINEL]]);
    await ok(admin, "DELETE", `/host-credentials/${String(made.id)}`);
    expect(await until(() => at.execs.at(-1)?.args[0] === "logout")).toBe(true);
    const answers = [made, await ok(admin, "GET", "/host-credentials"), await ok(admin, "GET", `/hosts/${at.id}/credentials`)];
    expect([leaksOf(JSON.stringify(answers)), leaksOf(api.logs()), leaksOf(await databaseBytes(dirname(api.databaseFile)))]).toEqual([[], [], []]);
    at.close();
  });

  it("[TC-PDHOST-126] a host that spends a new code is signed in at its next connection", async () => {
    const at = await host("again");
    await ok(admin, "POST", "/host-credentials", { name: "live-again", kind: "login", target: "codex-api-key", value: SENTINEL, targets: [{ hostId: at.id }] });
    const stands = async (): Promise<unknown> => ((await ok(admin, "GET", `/hosts/${at.id}/credentials`)).credentials as { state: string }[])[0]?.state;
    for (let i = 0; i < 100 && await stands() !== "applied"; i += 1) await Bun.sleep(20);
    const { code } = await ok(admin, "POST", `/hosts/${at.id}/enrollments`, {});
    expect(await stands()).toBe("applied");
    const { token } = await ok(admin, "POST", "/agent/enroll", { code });
    expect([await stands(), at.execs.length]).toEqual(["waiting", 1]);
    const execs: unknown[] = [];
    const socket = await api.connectAgent(String(token), { ability: { env: true, file: true }, take: () => null, runs: (frame, answer) => {
      if (frame.type !== "exec") return;
      const { commandId, args } = frame.exec as { commandId: string; args: string[] };
      execs.push(args);
      answer({ type: "execResult", result: { commandId, exitCode: 0, stdout: "", stderr: "" } });
    } });
    for (let i = 0; i < 100 && await stands() !== "applied"; i += 1) await Bun.sleep(20);
    expect([await stands(), execs]).toEqual(["applied", [["login", "--with-api-key"]]]);
    socket.close();
    at.close();
  });

  it("[TC-PDHOST-115] a code is for the administrator who asked, and is in no log, no audit entry and not in the database", async () => {
    const at = await host("two");
    const path = `/hosts/${at.id}/sign-ins`;
    const started = await api.ask(admin, "POST", path, { program: "codex" });
    expect([started.status, started.body]).toEqual([201, { id: started.body.id, hostId: at.id, program: "codex", state: "preparing", userCode: null, url: null, expiresAt: started.body.expiresAt, code: null }]);
    const mine = `${path}/${String(started.body.id)}`;
    let now = await ok(admin, "GET", mine);
    for (let i = 0; i < 150 && now.state !== "waiting"; i += 1) { await Bun.sleep(20); now = await ok(admin, "GET", mine); }
    expect(now).toMatchObject({ state: "waiting", userCode: CODE, url: "https://auth.openai.com/codex/device" });

    const others = [await api.ask(second, "GET", mine), await api.ask(second, "DELETE", mine), await api.ask(second, "POST", path, { program: "gh" }), await api.ask(member, "GET", mine), await api.ask(member, "POST", path, { program: "codex" }), await api.ask(key, "GET", mine), await api.ask(key, "POST", path, { program: "codex" })];
    expect(others.map(({ code }) => code)).toEqual(["SIGN_IN_NOT_FOUND", "SIGN_IN_NOT_FOUND", "SIGN_IN_BUSY", "FLEET_ADMIN_REQUIRED", "FLEET_ADMIN_REQUIRED", "CREDENTIAL_PERSON_REQUIRED", "CREDENTIAL_PERSON_REQUIRED"]);
    expect((await api.ask(admin, "POST", path, { program: "bash" })).status).toBe(400);
    expect(at.jobs.size).toBe(1);

    expect(await ok(admin, "DELETE", mine)).toMatchObject({ state: "failed", code: "SIGN_IN_CANCELLED", userCode: null });
    expect(await until(() => at.jobs.size === 0)).toBe(true);
    await Bun.sleep(400);
    const database = await databaseBytes(dirname(api.databaseFile));
    // The trail has the start and the end, and what is searched is really what was written.
    expect([database.includes("host.sign-in.start"), database.includes("host.sign-in.end")]).toEqual([true, true]);
    for (const [where, text] of [["others", JSON.stringify(others)], ["logs", api.logs()], ["database", database]] as const) expect([where, text.includes(CODE), text.includes("7Z9XK")]).toEqual([where, false, false]);
    at.close();
  });

  it("[TC-PDHOST-114] a server that stops has its hosts stop theirs", async () => {
    const at = await host("three");
    await ok(admin, "POST", `/hosts/${at.id}/sign-ins`, { program: "codex" });
    expect(await until(() => at.jobs.size === 1)).toBe(true);
    await api.end();
    expect(await until(() => at.jobs.size === 0)).toBe(true);
  });
});
