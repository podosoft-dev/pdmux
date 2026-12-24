import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AiCliId } from "@pdmux/core";
import { DEVICE_SIGN_INS, loginOf, SIGN_IN_QUESTIONS } from "../host-credentials/cli-commands";
import { deliveryHarness, type DeliveryHarness } from "../host-credentials/host-credential-delivery.fixture";
import { databaseBytes, leaksOf, ORG, SENTINEL } from "../host-credentials/host-credentials.fixture";
import { AiCliInstallStateRow } from "./ai-cli-install.entity";
import { LISTED_WITHIN_MS, SIGNED_IN_KEPT_MS } from "./ai-cli-readiness";
import { AI_CLI_RECIPES } from "./ai-cli-recipes";

/** Whether the AI CLIs whose version is set are there and signed in, over the real sign-ins of `login` credentials. */

let h: DeliveryHarness;
let there: Map<string, string[] | null>;
beforeEach(async () => { h = await deliveryHarness(); there = new Map(); });
afterEach(async () => { await h.close(); });

const rows = () => h.db.getRepository(AiCliInstallStateRow);
/** The version of `programId` is set for this host, and it stands so. */
async function set(hostId: string, programId: AiCliId, row: Partial<AiCliInstallStateRow> = {}): Promise<void> {
  await rows().delete({ hostId, programId });
  await rows().insert({ hostId, programId, wantedRevision: crypto.randomUUID(), appliedVersion: null, state: "waiting", code: null, tries: 1, inUse: null, changedAt: new Date(h.clock.now()), ...row });
}
/** The host has it now, and the delivery says so. */
async function arrives(hostId: string, programId: AiCliId): Promise<void> {
  await set(hostId, programId, { state: "installed", appliedVersion: "1.0.0" });
  there.set(hostId, [programId]);
  h.readiness.installed(hostId, programId);
  await h.settle();
}
const why = async (hostId: string, programId: AiCliId): Promise<string> => {
  const said = (await h.readiness.notReady(ORG, programId, [hostId], (id) => there.get(id) ?? null)).get(hostId) ?? "ready";
  await h.settle();
  return said;
};
const asked = (): string[] => h.clis.lines().filter((line) => line.endsWith("status"));

describe("an AI CLI that is not there yet", () => {
  it("[TC-PDAUTO-825] keeps its host out while it is fetched or will be tried again, and not where another version is", async () => {
    const host = await h.host();
    await h.up(host);
    there.set(host, []);
    h.clis.signedIn.set("claude", "somebody");
    const cases: [Partial<AiCliInstallStateRow>, string][] = [
      [{ state: "waiting" }, "program-installing"],
      [{ state: "downloading" }, "program-installing"],
      [{ state: "failed", code: "AI_CLI_DOWNLOAD", tries: 1 }, "program-installing"],
      // Nothing will happen by itself: the list of its CLIs says that it has none.
      [{ state: "failed", code: "AI_CLI_DOWNLOAD", tries: 5 }, "ready"],
      [{ state: "failed", code: "AI_CLI_PLATFORM", tries: 1 }, "ready"],
      [{ state: "failed", code: "AGENT_UPDATE_REQUIRED", tries: 1 }, "ready"],
      // The agent says that it is installed before its list of CLIs has it.
      [{ state: "installed", appliedVersion: "1.0.0" }, "program-installing"],
      [{ state: "installed", appliedVersion: "1.0.0", changedAt: new Date(h.clock.now() - LISTED_WITHIN_MS) }, "ready"],
      [{ state: "removing", wantedRevision: null }, "ready"],
    ];
    for (const [row, said] of cases) {
      await set(host, "claude", row);
      expect([row, await why(host, "claude")]).toEqual([row, said]);
    }
    await set(host, "claude", { state: "downloading" });
    there.set(host, ["claude"]);
    expect(await why(host, "claude")).toBe("ready");
    // A host that never said what it has: what it said of the install counts.
    there.set(host, null);
    expect(await why(host, "claude")).toBe("program-installing");
    await set(host, "claude", { state: "downloading", appliedVersion: "1.0.0" });
    expect(await why(host, "claude")).toBe("ready");
  });

  it("[TC-PDAUTO-824] a host whose version nobody set is never asked and never kept out", async () => {
    const host = await h.host();
    await h.up(host);
    there.set(host, ["claude", "codex"]);
    for (const programId of ["claude", "codex", "opencode"] as const) expect(await why(host, programId)).toBe("ready");
    h.readiness.look(host);
    await h.settle();
    expect(h.clis.calls).toEqual([]);
  });
});

describe("an AI CLI that nobody signed in", () => {
  it("[TC-PDAUTO-825] keeps its host out until it is signed in, which is seen without anybody saying so", async () => {
    const host = await h.host();
    await h.up(host);
    await arrives(host, "claude");
    expect([await why(host, "claude"), h.readyChanged]).toEqual(["program-signed-out", [host]]);
    // A waiting pick looks with every report of the host: the CLI is asked once a minute, not each time.
    const before = asked().length;
    for (let look = 0; look < 5; look += 1) await why(host, "claude");
    expect(asked().length).toBe(before);
    // A person signs in, in a terminal.
    h.clis.signedIn.set("claude", SENTINEL);
    h.clock.time += SIGNED_IN_KEPT_MS;
    expect(await why(host, "claude")).toBe("program-signed-out");
    expect([await why(host, "claude"), h.readyChanged.length]).toEqual(["ready", 2]);
  });

  it("[TC-PDAUTO-825] is asked at every connection, and one that cannot say keeps its host in", async () => {
    const host = await h.host();
    await set(host, "claude", { state: "installed", appliedVersion: "1.0.0" });
    await set(host, "opencode", { state: "installed", appliedVersion: "1.0.0" });
    there.set(host, ["claude", "opencode"]);
    // Null: nothing is delivered there, which would be another reason to ask.
    const agent = await h.up(host, null);
    expect([[...new Set(asked())], await why(host, "claude"), await why(host, "opencode")]).toEqual([["claude auth status"], "program-signed-out", "ready"]);
    for (const answer of [{ exitCode: 1, stdout: "not json" }, { exitCode: 1, stdout: "{}" }, { exitCode: -1, code: "COMMAND_NOT_FOUND" }, { exitCode: -1, timedOut: true, stdout: '{"loggedIn":false}' }]) {
      h.clis.answers.set("claude auth status", answer);
      await h.down(host);
      await h.up(host, null, agent);
      expect([answer, await why(host, "claude")]).toEqual([answer, "ready"]);
    }
  });

  it("[TC-PDAUTO-825] Codex with a key from a variable is not called signed out, which it says of itself", async () => {
    const [host, other] = [await h.host(), await h.host()];
    for (const one of [host, other]) await h.up(one);
    await h.service.create(ORG, { name: "key", kind: "env", target: "CODEX_API_KEY", value: "value of key", targets: [{ hostId: host }] }, "u1");
    await h.settle();
    for (const one of [host, other]) await arrives(one, "codex");
    expect([await why(host, "codex"), await why(other, "codex")]).toEqual(["ready", "program-signed-out"]);
  });
});

describe("after an install", () => {
  const login = async (hostId: string): Promise<void> => {
    await h.service.create(ORG, { name: "key", kind: "login", target: "codex-api-key", value: SENTINEL, targets: [{ hostId }] }, "u1");
    await h.settle();
  };
  const signIns = (): number => h.clis.lines().filter((line) => line === "codex login --with-api-key").length;

  it("[TC-PDAUTO-826] a sign-in that failed for want of the CLI is done at once, also when its tries were used up", async () => {
    const host = await h.host();
    await h.up(host);
    h.clis.answers.set("codex", { exitCode: -1, code: "COMMAND_NOT_FOUND" });
    await login(host);
    await h.pass(24 * 60 * 60_000);
    expect([await h.stands(host, "key"), signIns()]).toEqual(["failed COMMAND_NOT_FOUND", 4]);
    h.clis.answers.clear();
    await arrives(host, "codex");
    expect([await h.stands(host, "key"), signIns(), await why(host, "codex")]).toEqual(["applied -", 5, "ready"]);
  });

  it("[TC-PDAUTO-826] one whose sign-in is gone is given it again, once, and one that is signed in is left alone", async () => {
    const host = await h.host();
    await h.up(host);
    await login(host);
    await arrives(host, "codex");
    // Perhaps a person's own by now, which the value would replace.
    expect(signIns()).toBe(1);
    h.clis.signedIn.clear();
    await arrives(host, "codex");
    expect([signIns(), h.clis.signedIn.get("codex")]).toEqual([2, SENTINEL]);
    // The CLI goes on saying no: it is not given the value over and over.
    h.clis.answers.set("codex login status", { exitCode: 1, stderr: "Not logged in\n" });
    await arrives(host, "codex");
    expect(signIns()).toBe(3);
    await h.pass(24 * 60 * 60_000);
    expect(signIns()).toBe(3);
  });

  it("[TC-PDAUTO-826] keeps its host out until it said whether it is signed in, and until the sign-in it is given is done", async () => {
    const host = await h.host();
    await h.up(host);
    h.clis.answers.set("codex", { exitCode: -1, code: "COMMAND_NOT_FOUND" });
    await login(host);
    h.clis.answers.clear();
    const seen = new Set<string>();
    await set(host, "codex", { state: "installed", appliedVersion: "1.0.0" });
    there.set(host, ["codex"]);
    const before = h.readyChanged.length;
    h.readiness.installed(host, "codex");
    // As a pick that waits does: again and again, from the moment that the files are there.
    for (let look = 0; look < 400; look += 1) {
      const said = await h.readiness.notReady(ORG, "codex", [host], (id) => there.get(id) ?? null);
      seen.add(`${said.get(host) ?? "ready"}, ${h.clis.signedIn.has("codex") ? "signed in" : "not signed in"}`);
      if (!said.has(host)) break;
      await Bun.sleep(0);
    }
    await h.settle();
    expect([[...seen].at(-1), [...seen].filter((one) => /^(ready, not|program-signed-out)/.test(one)), h.readyChanged.length > before]).toEqual(["ready, signed in", [], true]);
    // One that cannot be asked is there at once, and one that is replaced by another version stays in play.
    await set(host, "opencode", { state: "installed", appliedVersion: "1.0.0" });
    there.set(host, ["codex", "opencode"]);
    for (const programId of ["opencode", "codex"] as const) {
      h.readiness.installed(host, programId);
      expect([programId, (await h.readiness.notReady(ORG, programId, [host], (id) => there.get(id) ?? null)).get(host)]).toEqual([programId, undefined]);
    }
    await h.settle();
  });

  it("[TC-PDAUTO-826] of an account nothing is kept: not in the database, not in what is said or written down", async () => {
    const host = await h.host();
    await h.up(host);
    h.clis.signedIn.set("claude", SENTINEL).set("codex", SENTINEL);
    for (const programId of ["claude", "codex"] as const) {
      await arrives(host, programId);
      expect(await why(host, programId)).toBe("ready");
    }
    expect(asked()).toEqual(expect.arrayContaining(["claude auth status", "codex login status"]));
    expect(leaksOf(JSON.stringify([h.audits, h.readyChanged, h.changed, await rows().find()]))).toEqual([]);
    expect(leaksOf(await databaseBytes(h.root))).toEqual([]);
  });

  it("[TC-PDAUTO-826] nothing the server has a host run approves Codex's hooks", () => {
    const lines = [
      ...Object.values(SIGN_IN_QUESTIONS).map((one) => one.args), ...Object.values(DEVICE_SIGN_INS).map(({ command }) => command),
      ...["codex-api-key", "codex-access-token"].map((target) => loginOf(target)!).flatMap(({ args, logout }) => [args, logout.args]),
    ].map((args) => args.join(" "));
    for (const line of lines) expect(line).not.toMatch(/hook|trust|bypass|yolo/i);
    expect(AI_CLI_RECIPES.codex.launcher).toEqual({ args: ["-c", "check_for_update_on_startup=false"], env: [] });
  });
});
