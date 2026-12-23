import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { HOST_CREDENTIAL_LOGINS } from "@pdmux/core";
import { deliveryHarness, FakeAgent, type DeliveryHarness } from "./host-credential-delivery.fixture";
import { databaseBytes, leaksOf, ORG, refusal, SENTINEL } from "./host-credentials.fixture";

/** Signing CLIs in with a value, and out again. */

const MINUTE = 60_000;
let h: DeliveryHarness;
beforeEach(async () => { h = await deliveryHarness(); });
afterEach(async () => { await h.close(); });

async function login(name: string, target: string, hostIds: string[], value = `value of ${name}`): Promise<string> {
  const { id } = await h.service.create(ORG, { name, kind: "login", target, value, targets: hostIds.map((hostId) => ({ hostId })) }, "u1");
  await h.settle();
  return id;
}
const ready = async (host: string): Promise<string> => (await h.deliveries.notReady(ORG, [host])).get(host) ?? "ready";
const withdrawing = async (): Promise<string[]> => (await h.service.list(ORG)).withdrawing.flatMap(({ name, hosts }) => hosts.map(({ state, code }) => `${name} ${state} ${code ?? "-"}`));

describe("signing in with a value", () => {
  it("[TC-PDHOST-111] runs the table's command with the value on standard input, once, and the host is then ready", async () => {
    const lines = {
      "codex-api-key": "codex login --with-api-key",
      "codex-access-token": "codex login --with-access-token",
      "gh-token": "gh auth login --hostname github.com --with-token",
    };
    expect(Object.keys(lines).sort()).toEqual(Object.keys(HOST_CREDENTIAL_LOGINS).sort());
    for (const [target, line] of Object.entries(lines)) {
      const host = await h.host();
      const agent = await h.up(host);
      h.clis.calls.length = 0;
      const id = await login(`one-${target}`, target, [host], SENTINEL);
      expect(h.clis.calls.map(({ command, args, stdin }) => [[command, ...args].join(" "), stdin])).toEqual([[line, SENTINEL]]);
      expect([await h.stands(host, `one-${target}`), await ready(host)]).toEqual(["applied -", "ready"]);
      // Not in the agent's list, which is for variables and files.
      expect(agent.lists.flatMap(({ items }) => items)).toEqual([]);
      // Another connection does not sign it in again; a new value and a person do.
      await h.down(host);
      await h.up(host, undefined, agent);
      expect([h.clis.calls.length, await ready(host)]).toEqual([1, "ready"]);
      await h.service.update(ORG, id, { value: "another value", targets: [{ hostId: host }] });
      await h.settle();
      expect(h.clis.calls.at(-1)?.stdin).toBe("another value");
      await h.service.apply(ORG, id);
      await h.settle();
      expect(h.clis.calls.length).toBe(3);
    }
  });

  it("[TC-PDHOST-111] neither the value nor what the CLI printed is kept anywhere, whatever becomes of it", async () => {
    const [good, bad, none] = [await h.host(), await h.host(), await h.host()];
    for (const host of [good, bad, none]) await h.up(host);
    // The fake says the value back, as a CLI might in an error.
    await login("good", "codex-api-key", [good], SENTINEL);
    h.clis.answers.set("codex", { exitCode: 1, stdout: SENTINEL, stderr: `bad key ${SENTINEL}`, message: SENTINEL });
    await login("bad", "codex-api-key", [bad], SENTINEL);
    h.clis.answers.set("codex", async () => { throw Object.assign(new Error(SENTINEL), { code: "EXEC_BROKE" }); });
    await login("none", "codex-api-key", [none], SENTINEL);
    expect([await h.stands(good, "good"), await h.stands(bad, "bad"), await h.stands(none, "none")]).toEqual(["applied -", "failed CREDENTIAL_LOGIN_FAILED", "failed CREDENTIAL_FAILED"]);
    expect(leaksOf(JSON.stringify([h.audits, await h.service.list(ORG), await h.states()]))).toEqual([]);
    expect(leaksOf(await databaseBytes(h.root))).toEqual([]);
  });

  it("[TC-PDHOST-111] a session waits for a host until its sign-in is done", async () => {
    const host = await h.host();
    await login("one", "codex-api-key", [host]);
    expect([await h.stands(host, "one"), await ready(host), h.clis.calls.length]).toEqual(["waiting -", "CREDENTIALS_PENDING", 0]);
    let answer!: () => void;
    h.clis.held = true;
    h.clis.answers.set("codex login", () => new Promise((resolve) => { answer = () => resolve({}); }));
    await h.up(host);
    expect([await ready(host), h.clis.calls.length]).toEqual(["CREDENTIALS_PENDING", 1]);
    answer();
    await Bun.sleep(5);
    await h.settle();
    expect(await ready(host)).toBe("ready");
    // Together with a variable, it is as ready as both.
    await h.service.create(ORG, { name: "two", kind: "env", target: "TWO", value: "value of two", targets: [{ hostId: host }] }, "u1");
    await h.settle();
    expect(await ready(host)).toBe("ready");
    await h.down(host);
    expect(await ready(host)).toBe("CREDENTIALS_PENDING");
  });
});

describe("a sign-in that fails", () => {
  it("[TC-PDHOST-112] says why: no such CLI, a refused value, no answer, an old agent", async () => {
    const cases: [string, Parameters<typeof h.clis.answers.set>[1], string][] = [
      ["missing", { exitCode: -1, code: "COMMAND_NOT_FOUND" }, "COMMAND_NOT_FOUND"],
      ["refused", { exitCode: 1, stderr: "Bad credentials" }, "CREDENTIAL_LOGIN_FAILED"],
      ["silent", { exitCode: -1, timedOut: true, code: "AGENT_SILENT" }, "CREDENTIAL_NO_ANSWER"],
    ];
    for (const [name, answer, code] of cases) {
      const host = await h.host();
      await h.up(host);
      h.clis.answers.set("gh auth login", answer);
      await login(name, "gh-token", [host]);
      expect([await h.stands(host, name), await ready(host)]).toEqual([`failed ${code}`, "CREDENTIALS_FAILED"]);
    }
    h.clis.calls.length = 0;
    const old = new FakeAgent(await h.host(), { env: true, file: true });
    old.version = "0.1.46";
    await h.up(old.hostId, undefined, old);
    const id = await login("old", "gh-token", [old.hostId]);
    // An old one would run the command and drop its input.
    expect([await h.stands(old.hostId, "old"), h.clis.calls.length]).toEqual(["failed AGENT_UPDATE_REQUIRED", 0]);
    // Updated, it comes back and is signed in.
    old.version = "9.9.9";
    h.clis.answers.clear();
    await h.down(old.hostId);
    await h.up(old.hostId, undefined, old);
    expect(await h.stands(old.hostId, "old")).toBe("applied -");
    expect((await h.service.apply(ORG, id)).hosts).toMatchObject([{ state: "applied" }]);
    await h.settle();
  });

  it("[TC-PDHOST-112] is tried again after 1, 5 and 30 minutes, and then by a connection or a person only", async () => {
    const host = await h.host();
    const agent = await h.up(host);
    h.clis.answers.set("codex login", { exitCode: 1 });
    const id = await login("one", "codex-api-key", [host]);
    const seen: number[] = [h.clis.calls.length];
    for (const minutes of [1, 5, 30, 600]) { await h.pass(minutes * MINUTE); seen.push(h.clis.calls.length); }
    expect(seen).toEqual([1, 2, 3, 4, 4]);
    await h.service.apply(ORG, id);
    await h.settle();
    expect(h.clis.calls.length).toBe(5);
    h.clis.answers.clear();
    await h.down(host);
    await h.up(host, undefined, agent);
    expect([h.clis.calls.length, await h.stands(host, "one")]).toEqual([6, "applied -"]);
    expect((await h.states()).length).toBe(1);
  });

  it("[TC-PDHOST-112] a busy host is asked again and is not called failed; one that left is asked when it is back", async () => {
    const host = await h.host();
    const agent = await h.up(host);
    h.clis.answers.set("codex login", { exitCode: -1, code: "EXEC_BUSY" });
    await login("one", "codex-api-key", [host]);
    expect(await h.stands(host, "one")).toBe("waiting -");
    // Busy for longer than the tries of a failure last: whoever waits for the host is not left waiting for good.
    await h.pass(300 * MINUTE);
    expect(await h.stands(host, "one")).toBe("waiting -");
    h.clis.answers.clear();
    await h.pass(30 * MINUTE);
    expect(await h.stands(host, "one")).toBe("applied -");
    await h.down(host);
    await login("two", "gh-token", [host]);
    expect(await h.stands(host, "two")).toBe("waiting -");
    await h.up(host, undefined, agent);
    expect(await h.stands(host, "two")).toBe("applied -");
  });

  it("[TC-PDHOST-112] one command at a time on a host, a sign-in with a device code included, and hosts beside each other", async () => {
    const [one, two] = [await h.host(), await h.host()];
    await login("codex", "codex-api-key", [one, two]);
    await login("gh", "gh-token", [one, two]);
    let open = 0;
    let most = 0;
    h.clis.answers.set("", async () => { open += 1; most = Math.max(most, open); await Bun.sleep(5); open -= 1; return {}; });
    h.letIn(one);
    h.letIn(two);
    await h.settle();
    expect([h.clis.calls.length, h.clis.most, most]).toEqual([4, 1, 2]);
    // While somebody has the host's turn, nothing runs; its end starts what waited.
    const release = h.turns.take(one)!;
    const id = await login("again", "codex-access-token", []);
    await h.service.apply(ORG, (await h.row(one, "gh"))!.credentialId, one);
    await h.settle();
    expect([id.length, h.clis.calls.length]).toEqual([36, 4]);
    release();
    await h.settle();
    expect(h.clis.calls.length).toBe(5);
  });
});

describe("taking a sign-in back", () => {
  it("[TC-PDHOST-116] deleted or no longer assigned, the CLI is signed out and then the host has none", async () => {
    const host = await h.host();
    await h.up(host);
    const codex = await login("codex", "codex-api-key", [host]);
    const gh = await login("gh", "gh-token", [host]);
    h.clis.calls.length = 0;
    await h.service.remove(ORG, codex);
    await h.settle();
    await h.service.update(ORG, gh, { targets: [] });
    await h.settle();
    // `--no-revoke`: the token is on other hosts too.
    expect(h.clis.lines()).toEqual(["codex logout", "gh auth logout --hostname github.com --no-revoke"]);
    expect([h.clis.signedIn.size, await h.states(), await withdrawing()]).toEqual([0, [], []]);
    expect(h.audits.filter(({ metadata }) => metadata?.state === "withdrawn").map(({ targetLabel }) => targetLabel)).toEqual(["codex", "gh"]);
  });

  it("[TC-PDHOST-116] signed out already is signed out, and an older gh is asked without the option it does not know", async () => {
    const host = await h.host();
    await h.up(host);
    const one = await login("one", "gh-token", [host]);
    h.clis.signedIn.clear();
    await h.service.remove(ORG, one);
    await h.settle();
    expect(await h.states()).toEqual([]);
    const two = await login("two", "gh-token", [host]);
    h.clis.answers.set("gh auth logout --hostname github.com --no-revoke", { exitCode: 1, stderr: "unknown flag: --no-revoke\n\nUsage:  gh auth logout [flags]\n" });
    h.clis.calls.length = 0;
    await h.service.remove(ORG, two);
    await h.settle();
    expect([h.clis.lines().at(-1), h.clis.signedIn.size, await h.states()]).toEqual(["gh auth logout --hostname github.com", 0, []]);
  });

  it("[TC-PDHOST-116] a sign-out that fails stays, says why, and no new sign-in of that CLI is made over it", async () => {
    const host = await h.host();
    await h.up(host);
    const old = await login("old", "codex-api-key", [host]);
    h.clis.answers.set("codex logout", { exitCode: 1 });
    await h.service.remove(ORG, old);
    await h.settle();
    expect(await withdrawing()).toEqual(["old withdrawing CREDENTIAL_LOGOUT_FAILED"]);
    await login("new", "codex-access-token", [host]);
    await login("other", "gh-token", [host]);
    expect([await h.stands(host, "new"), await h.stands(host, "other")]).toEqual(["failed CREDENTIAL_LOGOUT_FAILED", "applied -"]);
    h.clis.answers.clear();
    await h.pass(MINUTE);
    expect([await withdrawing(), await h.stands(host, "new"), h.clis.signedIn.get("codex")]).toEqual([[], "applied -", "value of new"]);
  });

  it("[TC-PDHOST-116] a sign-in that never came to be is not signed out of: that would be a person's own", async () => {
    const host = await h.host();
    await h.up(host);
    h.clis.signedIn.set("codex", "a person's own");
    h.clis.answers.set("codex login", { exitCode: 1 });
    const refused = await login("refused", "codex-api-key", [host]);
    await h.service.remove(ORG, refused);
    await h.settle();
    expect([await h.states(), h.clis.lines(), h.clis.signedIn.get("codex")]).toEqual([[], ["codex login --with-api-key"], "a person's own"]);
    // Without an answer it may have come to be.
    h.clis.answers.set("codex login", { exitCode: -1, timedOut: true, code: "AGENT_SILENT" });
    const silent = await login("silent", "codex-api-key", [host]);
    await h.service.remove(ORG, silent);
    await h.settle();
    expect([h.clis.lines().at(-1), await h.states()]).toEqual(["codex logout", []]);
  });

  it("[TC-PDHOST-116] taken back while it signs in, or by a server that then starts again, it is signed out", async () => {
    const host = await h.host();
    const agent = await h.up(host);
    let answer!: () => void;
    h.clis.held = true;
    h.clis.answers.set("codex login", () => new Promise((resolve) => { answer = () => { h.clis.signedIn.set("codex", "x"); resolve({}); }; }));
    const one = await login("one", "codex-api-key", [host]);
    await h.service.remove(ORG, one);
    await h.settle();
    expect(await withdrawing()).toEqual(["one withdrawing -"]);
    answer();
    await Bun.sleep(5);
    await h.settle();
    expect([h.clis.lines(), h.clis.signedIn.size, await h.states()]).toEqual([["codex login --with-api-key", "codex logout"], 0, []]);
    h.clis.held = false;
    h.clis.answers.clear();
    const two = await login("two", "codex-api-key", [host]);
    await h.down(host);
    await h.service.remove(ORG, two);
    await h.restart();
    expect(await withdrawing()).toEqual(["two withdrawing -"]);
    await h.up(host, undefined, agent);
    expect([h.clis.lines().at(-1), await h.states()]).toEqual(["codex logout", []]);
  });

  it("[TC-PDHOST-116] a host that is deleted is signed out first; away, or when it does not answer in time, what stays is named", async () => {
    const [near, away, slow] = [await h.host(), await h.host(), await h.host()];
    for (const host of [near, away, slow]) await h.up(host);
    await login("one", "codex-api-key", [near, away, slow]);
    expect((await h.hosts.remove(ORG, near)).credentialsLeft).toBeUndefined();
    expect(h.clis.calls.filter(({ hostId }) => hostId === near).at(-1)?.args).toEqual(["logout"]);
    await h.down(away);
    expect((await h.hosts.remove(ORG, away)).credentialsLeft).toEqual(["one"]);
    h.clis.held = true;
    h.clis.answers.set("codex logout", () => new Promise(() => {}));
    const removed = h.hosts.remove(ORG, slow);
    await Bun.sleep(20);
    await h.pass(10_000);
    expect((await removed).credentialsLeft).toEqual(["one"]);
  });

  it("[TC-PDHOST-116] a host that is not deleted after all is signed in again", async () => {
    const host = await h.host();
    await h.up(host);
    await login("one", "codex-api-key", [host]);
    h.hosts.addRemovingListener(() => { throw new Error("The tunnel stays"); });
    await refusal(h.hosts.remove(ORG, host)).catch(() => {});
    await h.settle();
    expect([h.clis.lines(), await h.stands(host, "one")]).toEqual([["codex login --with-api-key", "codex logout", "codex login --with-api-key"], "applied -"]);
  });
});

describe("a host whose own variables are the CLI's too", () => {
  it("[TC-PDHOST-125] is signed in and out all the same, by a value of its own", async () => {
    for (const variable of ["GH_TOKEN", "GITHUB_TOKEN"]) {
      const host = await h.host();
      const agent = await h.up(host);
      await h.service.create(ORG, { name: `env-${variable.toLowerCase().replace("_", "-")}`, kind: "env", target: variable, value: "a variable's value", targets: [{ hostId: host }] }, "u1");
      await h.settle();
      expect([...agent.kept.values()]).toMatchObject([{ variable }]);
      const id = await login(`gh-${variable.length}`, "gh-token", [host], "the sign-in's value");
      expect([await h.stands(host, `gh-${variable.length}`), h.clis.signedIn.get("gh")]).toEqual(["applied -", "the sign-in's value"]);
      await h.service.remove(ORG, id);
      await h.settle();
      expect([await withdrawing(), h.clis.signedIn.size]).toEqual([[], 0]);
    }
  });
});

describe("a host that is registered again", () => {
  it("[TC-PDHOST-126] is signed in at its next connection, and not on the one that is there", async () => {
    const host = await h.host();
    const agent = await h.up(host);
    const id = await login("one", "codex-api-key", [host]);
    await login("two", "gh-token", [host]);
    await h.service.create(ORG, { name: "three", kind: "env", target: "THREE", value: "value of three", targets: [{ hostId: host }] }, "u1");
    await h.settle();
    h.clis.calls.length = 0;
    await h.deliveries.registeredAgain(host);
    h.deliveries.changed([host]);
    await h.settle();
    expect([await h.stands(host, "one"), await h.stands(host, "two"), await h.stands(host, "three"), await ready(host), h.clis.calls.length]).toEqual(["waiting -", "waiting -", "applied -", "CREDENTIALS_PENDING", 0]);
    expect((await h.service.list(ORG)).credentials.find((one) => one.id === id)?.hosts).toMatchObject([{ applied: "none" }]);
    // A new machine: nobody is signed in there.
    h.clis.signedIn.clear();
    await h.down(host);
    await h.up(host);
    expect([[...h.clis.signedIn.keys()].sort(), await ready(host)]).toEqual([["codex", "gh"], "ready"]);
    await h.down(host);
    await h.up(host, undefined, agent);
    expect(h.clis.calls.length).toBe(2);
  });

  it("[TC-PDHOST-126] is not taken for signed in by an answer from before; withdrawn meanwhile, it is still signed out", async () => {
    const host = await h.host();
    await h.up(host);
    let answer!: () => void;
    h.clis.held = true;
    h.clis.answers.set("codex login", () => new Promise((resolve) => { answer = () => resolve({}); }));
    const id = await login("one", "codex-api-key", [host]);
    await h.deliveries.registeredAgain(host);
    answer();
    await Bun.sleep(5);
    await h.settle();
    expect(await h.stands(host, "one")).toBe("waiting -");
    h.clis.held = false;
    h.clis.answers.clear();
    await h.service.remove(ORG, id);
    await h.down(host);
    await h.up(host);
    expect([h.clis.lines().at(-1), await h.states()]).toEqual(["codex logout", []]);
  });
});
