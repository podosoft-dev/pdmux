import { describe, expect, it, spyOn } from "bun:test";

import { agentDownstreamSchema, execOutputSchema, type AgentExec, type ExecOutput } from "@pdmux/protocol";

import type { HostsService } from "../hosts/hosts.service";
import { AgentDisconnectService } from "./agent-disconnect.service";
import { AgentExecService } from "./agent-exec.service";
import { AgentRegistryService } from "./agent-registry.service";
import { LIVE_COMMANDS_KEPT, LIVE_OUTPUT_KEPT, LiveOutputs, type LivePart } from "./live-output";

/** What running commands print is kept in memory, for the step that waits for it and from the host it was sent to. */

const HOST = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const COMMAND = "00000000-0000-4000-8000-0000000000c1";
const STEP = "00000000-0000-4000-8000-0000000000d1";

/** A frame as the agent sends it: through the contract. */
const frame = (seq: number, stdout: string, over: Partial<ExecOutput> = {}): ExecOutput => execOutputSchema.parse({ commandId: COMMAND, seq, stdout, ...over });
const bytes = (parts: readonly LivePart[]): number => parts.reduce((sum, part) => sum + Buffer.byteLength(part.text, "utf8"), 0);
const textOf = (live: LiveOutputs, commandId = COMMAND) => live.read(commandId).text;

function asked(): LiveOutputs {
  const live = new LiveOutputs();
  live.begin(COMMAND, HOST, STEP, true);
  return live;
}

describe("[TC-PDAUTO-371] what a running command printed", () => {
  it("[TC-PDAUTO-371] is added up in the order it was sent, each stream by itself", async () => {
    const live = asked();
    expect(await live.take(HOST, frame(0, "one\n", { stderr: "warn\n" }))).toBe(true);
    expect(await live.take(HOST, frame(1, "two\n"))).toBe(true);
    expect(textOf(live)).toMatchObject({ stdout: [{ text: "one\ntwo\n", missing: false }], stderr: [{ text: "warn\n", missing: false }] });
  });

  it("[TC-PDAUTO-371] is taken from the host the command went to and from no other", async () => {
    const live = asked();
    expect(await live.take(OTHER, frame(0, "forged\n"))).toBe(false);
    // Nor does another host end it.
    live.forget(OTHER, COMMAND);
    expect(await live.take(HOST, frame(0, "own\n"))).toBe(true);
    expect(textOf(live)?.stdout).toEqual([{ text: "own\n", missing: false }]);
  });

  it("[TC-PDAUTO-371] seq 0 begins again, and a frame that is older than the newest is not taken", async () => {
    const live = asked();
    await live.take(HOST, frame(0, "old\n", { stderr: "old\n" }));
    await live.take(HOST, frame(1, "older\n"));
    expect(await live.take(HOST, frame(0, "new\n"))).toBe(true);
    expect(textOf(live)).toMatchObject({ stdout: [{ text: "new\n", missing: false }], stderr: [] });
    await live.take(HOST, frame(1, "next\n"));
    expect(await live.take(HOST, frame(1, "again\n"))).toBe(false);
    expect(textOf(live)?.stdout).toEqual([{ text: "new\nnext\n", missing: false }]);
  });

  it("[TC-PDAUTO-371] text that did not arrive, or that the agent dropped, is said to be missing where it was", async () => {
    const live = asked();
    await live.take(HOST, frame(0, "a"));
    await live.take(HOST, frame(2, "c"));
    await live.take(HOST, frame(3, "e", { stdoutCut: true }));
    expect(textOf(live)?.stdout).toEqual([{ text: "a", missing: false }, { text: "c", missing: true }, { text: "e", missing: true }]);
    // The lost frame may have held text of either stream.
    expect(textOf(live)?.stderr).toEqual([{ text: "", missing: true }]);
  });

  it("[TC-PDAUTO-371] the newest 64 KiB of a stream are kept, and the cut falls between two characters", async () => {
    const live = asked();
    const emoji = "😀";
    // One byte, then four-byte characters: the cut would fall inside one.
    await live.take(HOST, frame(0, `x${emoji.repeat(15_000)}`));
    await live.take(HOST, frame(1, `${emoji.repeat(3_000)}yz`));
    const parts = textOf(live)?.stdout ?? [];
    expect(bytes(parts)).toBeLessThanOrEqual(LIVE_OUTPUT_KEPT);
    expect(bytes(parts)).toBeGreaterThan(LIVE_OUTPUT_KEPT - 4);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.missing).toBe(true);
    expect(parts[0]?.text.replaceAll(emoji, "")).toBe("yz");
  });

  it("[TC-PDAUTO-371] holds no more pieces than it says, whatever is missing between them", async () => {
    const live = asked();
    for (let seq = 1; seq < 400; seq += 2) await live.take(HOST, frame(seq, `${seq}\n`));
    const parts = textOf(live)?.stdout ?? [];
    expect(parts).toHaveLength(64);
    expect(parts.at(-1)?.text).toBe("399\n");
  });

  it("[TC-PDAUTO-371] holds no more commands than it says: the one heard from longest ago goes", async () => {
    const live = new LiveOutputs();
    const id = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    for (let index = 0; index < LIVE_COMMANDS_KEPT; index++) live.begin(id(index), HOST, `step-${index}`, true);
    await live.take(HOST, { ...frame(0, "still here\n"), commandId: id(0) });
    live.begin(id(LIVE_COMMANDS_KEPT), HOST, "one more", true);
    expect(live.size).toBe(LIVE_COMMANDS_KEPT);
    expect(textOf(live, id(0))?.stdout[0]?.text).toBe("still here\n");
    expect(live.read(id(1)).text).toBeNull();
  });

  it("[TC-PDAUTO-371] goes with the step and with the host", async () => {
    for (const end of [(live: LiveOutputs) => live.forgetStep(STEP), (live: LiveOutputs) => live.forgetHost(HOST), (live: LiveOutputs) => live.forget(HOST, COMMAND)]) {
      const live = asked();
      live.onUnknown(async () => STEP);
      await live.take(HOST, frame(0, "secret\n"));
      end(live);
      expect(live.size).toBe(0);
      // A frame that was on its way brings nothing back.
      expect(await live.take(HOST, frame(1, "late\n"))).toBe(false);
      expect(live.size).toBe(0);
    }
    const kept = asked();
    kept.forgetStep("another");
    kept.forgetHost(OTHER);
    expect(kept.size).toBe(1);
  });
});

describe("[TC-PDAUTO-371] a command this process did not send: the server started again", () => {
  it("[TC-PDAUTO-371] its output is taken once a step is found that waits for it, and what came before is said to be missing", async () => {
    const live = new LiveOutputs();
    const looked: string[] = [];
    live.onUnknown(async (hostId, commandId) => {
      looked.push(`${hostId}:${commandId}`);
      await Bun.sleep(1);
      return hostId === HOST ? STEP : null;
    });
    // Two frames while the first look is under way: one look, and both in their order.
    expect(await Promise.all([live.take(HOST, frame(57, "a\n")), live.take(HOST, frame(58, "b\n"))])).toEqual([true, true]);
    expect(looked).toEqual([`${HOST}:${COMMAND}`]);
    expect(textOf(live)?.stdout).toEqual([{ text: "a\nb\n", missing: true, unheard: true }]);
  });

  it("[TC-PDAUTO-432] a start this process never had is told from one that was dropped for its length, or that a connection lost", async () => {
    const late = async (seq: number): Promise<LiveOutputs> => {
      const live = new LiveOutputs();
      live.onUnknown(async () => STEP);
      await live.take(HOST, frame(seq, "a\n"));
      return live;
    };
    const live = await late(57);
    await live.take(HOST, frame(60, "c\n", { stderr: "warn\n" }));
    expect(textOf(live)).toMatchObject({ stdout: [{ text: "a\n", missing: true, unheard: true }, { text: "c\n", missing: true }], stderr: [{ text: "warn\n", missing: true }] });
    expect(textOf(live)?.stdout[1]).not.toHaveProperty("unheard");
    // Long by now: what is gone of it is gone for its length.
    for (const seq of [61, 62]) await live.take(HOST, frame(seq, "x".repeat(LIVE_OUTPUT_KEPT / 2)));
    expect(textOf(live)?.stdout).toEqual([{ text: "x".repeat(LIVE_OUTPUT_KEPT), missing: true }]);
    // Heard from its first frame on, or sent by this process: nothing of it was missed for a restart.
    expect(textOf(await late(0))?.stdout).toEqual([{ text: "a\n", missing: false }]);
    const own = asked();
    await own.take(HOST, frame(3, "d\n"));
    expect(textOf(own)?.stdout).toEqual([{ text: "d\n", missing: true }]);
  });

  it("[TC-PDAUTO-371] nobody waits for it: it is not kept and not looked up for every frame", async () => {
    const live = new LiveOutputs();
    let looks = 0;
    live.onUnknown(async () => { looks++; return null; });
    for (let seq = 0; seq < 5; seq++) expect(await live.take(HOST, frame(seq, "x"))).toBe(false);
    expect([looks, live.size]).toEqual([1, 0]);
  });

  it("[TC-PDAUTO-371] its result comes while it is looked up: nothing of it is kept", async () => {
    const live = new LiveOutputs();
    const found = Promise.withResolvers<string | null>();
    live.onUnknown(() => found.promise);
    const taken = live.take(HOST, frame(9, "x"));
    live.forget(HOST, COMMAND);
    found.resolve(STEP);
    expect([await taken, live.size]).toEqual([false, 0]);
  });

  it("[TC-PDAUTO-371] a look that failed is tried again, and one host's are bounded", async () => {
    const live = new LiveOutputs();
    let fails = true;
    live.onUnknown(async () => { if (fails) throw new Error("away"); return STEP; });
    expect(await live.take(HOST, frame(3, "x"))).toBe(false);
    fails = false;
    expect(await live.take(HOST, frame(4, "y"))).toBe(true);

    const busy = new LiveOutputs();
    let looks = 0;
    const never = Promise.withResolvers<string | null>();
    busy.onUnknown(() => { looks++; return never.promise; });
    const many = Array.from({ length: 50 }, (_, index) => busy.take(HOST, { ...frame(1, "x"), commandId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}` }));
    expect(looks).toBe(8);
    never.resolve(null);
    await Promise.all(many);
  });
});

/** The command service over a registry with one connected agent that says `execOutput` of itself, or is too old to. `strict`: it takes a frame only if the contract does. */
function service(execOutput: boolean | null, strict = true) {
  const sent: AgentExec[] = [];
  let connected = true;
  const registry = new AgentRegistryService();
  registry.register(HOST, { send: (text: string) => {
    if (!strict) return;
    const parsed = agentDownstreamSchema.parse(JSON.parse(text));
    if (parsed.type === "exec") sent.push(parsed.exec);
  }, close: () => { connected = false; } } as unknown as Parameters<AgentRegistryService["register"]>[1], "token");
  if (execOutput !== null) registry.setCommandAbility(HOST, { execOutput, jobs: false });
  const hosts = { get: async () => ({ id: HOST, enabled: true, capabilities: ["exec"] }) } as unknown as HostsService;
  return { exec: new AgentExecService(registry, hosts), registry, hosts, sent, isOpen: () => connected };
}
const result = (over: Record<string, unknown> = {}) => ({ commandId: COMMAND, exitCode: 0, stdout: "done", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...over });

describe("[TC-PDAUTO-374] a command's output is asked for of an agent that can send it", () => {
  it.each([[true, true], [false, undefined], [null, undefined]])("[TC-PDAUTO-374] an agent that says execOutput %p is asked %p", async (says, stream) => {
    const { exec, sent } = service(says);
    const answer = exec.run("org", HOST, { command: "make", commandId: COMMAND, liveFor: STEP });
    await Bun.sleep(0);
    expect(sent.map((one) => one.stream)).toEqual([stream]);
    expect(exec.live.read(COMMAND).asked).toBe(stream === true);
    // What an agent that was not asked sends is not taken.
    expect(await exec.live.take(HOST, frame(0, "x"))).toBe(stream === true);
    exec.settle(result(), HOST);
    await answer;
  });

  it("[TC-PDAUTO-374] a command that is no step's (a judge's, a person's, MCP's) is never asked for it", async () => {
    const { exec, sent } = service(true);
    const answer = exec.run("org", HOST, { command: "make", commandId: COMMAND });
    await Bun.sleep(0);
    expect(sent.map((one) => "stream" in one)).toEqual([false]);
    expect(exec.live.size).toBe(0);
    exec.settle(result(), HOST);
    await answer;
  });
});

describe("[TC-PDAUTO-371] what a command printed is forgotten however it ends", () => {
  it("[TC-PDAUTO-371] with its result", async () => {
    const { exec } = service(true);
    const answer = exec.run("org", HOST, { command: "make", commandId: COMMAND, liveFor: STEP });
    await Bun.sleep(0);
    await exec.live.take(HOST, frame(0, "x"));
    expect(exec.live.size).toBe(1);
    exec.settle(result(), HOST);
    await answer;
    expect(exec.live.size).toBe(0);
  });

  it("[TC-PDAUTO-371] with a result that comes after the server started again", async () => {
    const { exec } = service(true);
    exec.live.onUnknown(async () => STEP);
    await exec.live.take(HOST, frame(4, "x"));
    expect(exec.live.size).toBe(1);
    exec.settle(result(), HOST);
    expect(exec.live.size).toBe(0);
  });

  it("[TC-PDAUTO-371] with its time, when the agent went away", async () => {
    // The command's second and the server's own five pass at once: only that one timer is shortened.
    const real = globalThis.setTimeout;
    const clock = spyOn(globalThis, "setTimeout").mockImplementation(Object.assign((run: () => void, ms?: number) => real(run, ms === 6_000 ? 20 : ms), real));
    const { exec } = service(true, false);
    const answer = exec.run("org", HOST, { command: "make", commandId: COMMAND, timeoutMs: 1_000, liveFor: STEP });
    await Bun.sleep(0);
    clock.mockRestore();
    await exec.live.take(HOST, frame(0, "x"));
    expect(exec.live.size).toBe(1);
    expect((await answer).code).toBe("AGENT_SILENT");
    expect(exec.live.size).toBe(0);
  });

  it("[TC-PDAUTO-371] when it could not be sent, and when its host is deleted", async () => {
    const gone = service(true);
    gone.registry.closeHost(HOST, 4000, "gone");
    expect(await gone.exec.run("org", HOST, { command: "make", commandId: COMMAND, liveFor: STEP }).catch((error: { code?: string }) => error.code)).toBe("HOST_OFFLINE");
    expect(gone.exec.live.size).toBe(0);

    const { exec, registry, hosts } = service(true);
    void exec.run("org", HOST, { command: "make", commandId: COMMAND, liveFor: STEP });
    await Bun.sleep(0);
    await exec.live.take(HOST, frame(0, "x"));
    new AgentDisconnectService(hosts, registry, exec.live).applyRemoved(HOST);
    expect(exec.live.size).toBe(0);
  });
});
