import { afterEach, describe, expect, it } from "bun:test";

import { COMMAND_ARG_MAX, COMMAND_CWD_MAX } from "@pdmux/core";
import { agentExecSchema, agentJobStartSchema } from "@pdmux/protocol";

import { cleanEngineRuns, engineRun, flow, HOST, type EngineRun, type Json } from "./engine-run.fixture";

/** A value too long for a host's agent ends the step before it is sent: the agent would drop the command and say nothing. */
afterEach(cleanEngineRuns);

const UUID = "00000000-0000-4000-8000-000000000001";
const read = { id: "read", type: "host.exec", config: { hostId: HOST, command: "read" } };
const TEXT = "{{ nodes.read.output.stdout }}";

/** `work` reads what `read` printed; its failure edge leads to `mend`. */
const uses = (work: Json): Json =>
  flow([read, { id: "work", ...work }, { id: "mend", type: "host.exec", config: { hostId: HOST, command: "mend" } }], [["start", "read"], ["read", "work"], ["work", "mend", "failure"]]);
const sent = (f: EngineRun): unknown[] => f.out.filter((one) => one.kind === "exec").map((one) => one.what.command);

/** Runs `work` on `text`, at the host whose agent drops what does not fit. */
async function ran(work: Json, text: string, options: { dryRun?: boolean } = {}): Promise<{ f: EngineRun; step: Json; status: string; waited: number }> {
  const f = await engineRun();
  f.answers.set("read", { stdout: text });
  const before = f.clock.now;
  const run = await f.start(uses(work), {}, options);
  const { status, code, message, output } = (await f.steps(run.id)).get("work")!;
  return { f, step: { status, code, message, output }, status: run.status, waited: f.clock.now - before };
}

describe("a filled-in value that is too long for the host", () => {
  it("[TC-PDAUTO-492] an argument over the limit is not sent: the step fails at once, names it and its length, and takes its failure edge", async () => {
    const secret = "秘密文".repeat(2_000);
    const one = await ran({ type: "host.exec", config: { hostId: HOST, command: "work", args: ["--body", TEXT] } }, secret);
    expect(one.step).toMatchObject({ status: "failed", code: "SETTING_TOO_LONG", message: "Argument 2 (args.1) has 6000 characters once filled in, and a host takes at most 4096" });
    expect(JSON.stringify(one.step)).not.toContain("秘密文");
    expect(sent(one.f)).toEqual(["read", "mend"]);
    expect(one.waited).toBe(0);
    expect(one.status).toBe("succeeded");
  });

  it("[TC-PDAUTO-492] one character over is over, whatever the characters are", async () => {
    for (const character of ["a", "界", "😀"]) {
      const { step } = await ran({ type: "host.exec", config: { hostId: HOST, command: "work", args: [TEXT] } }, character.repeat(COMMAND_ARG_MAX + 1));
      expect(step).toMatchObject({ status: "failed", code: "SETTING_TOO_LONG" });
      expect(String(step.message)).toContain("Argument 1 (args.0) has 4097 characters");
    }
  });

  it("[TC-PDAUTO-493] a working folder over the limit is refused the same way for a command, a judge and Claude without a screen", async () => {
    const folder = `/${"界".repeat(COMMAND_CWD_MAX)}`;
    const kinds: Json[] = [
      { type: "host.exec", config: { hostId: HOST, command: "work", cwd: TEXT } },
      { type: "agent.judge", config: { hostId: HOST, prompt: "Is it done?", choices: [{ id: "yes", description: "It is" }, { id: "no", description: "It is not" }], cwd: TEXT } },
      { type: "agent.run", config: { hostId: HOST, prompt: "Do it", timeLimitMinutes: 60, cwd: TEXT } },
    ];
    for (const work of kinds) {
      const { f, step } = await ran(work, folder);
      expect({ type: work.type, ...step }).toMatchObject({ type: work.type, status: "failed", code: "SETTING_TOO_LONG", message: "The working folder (cwd) has 1025 characters once filled in, and a host takes at most 1024" });
      expect(sent(f)).toEqual(["read", "mend"]);
    }
  });

  it("[TC-PDAUTO-493] a dry run of Claude without a screen says the same, and shows what would run when the folder fits", async () => {
    const work = { type: "agent.run", config: { hostId: HOST, prompt: "Do it", timeLimitMinutes: 60, cwd: TEXT } };
    expect((await ran(work, `/${"f".repeat(COMMAND_CWD_MAX)}`, { dryRun: true })).step).toMatchObject({ status: "failed", code: "SETTING_TOO_LONG" });
    expect((await ran(work, `/${"f".repeat(COMMAND_CWD_MAX - 1)}`, { dryRun: true })).step).toMatchObject({ status: "succeeded", output: { sent: false } });
  });

  it("[TC-PDAUTO-494] exactly the limit, in wide characters and in emoji, reaches the host whole", async () => {
    for (const character of ["界", "😀"]) {
      const most = character.repeat(COMMAND_ARG_MAX);
      const folder = `/${character.repeat(COMMAND_CWD_MAX - 1)}`;
      const f = await engineRun();
      f.answers.set("read", { stdout: most });
      f.answers.set("where", { stdout: folder });
      const run = await f.start(flow([
        read, { id: "where", type: "host.exec", config: { hostId: HOST, command: "where" } },
        { id: "work", type: "host.exec", config: { hostId: HOST, command: "work", args: ["--body", TEXT], cwd: "{{ nodes.where.output.stdout }}" } },
      ], [["start", "read"], ["read", "where"], ["where", "work"]]));
      expect(run.status).toBe("succeeded");
      expect(f.out.at(-1)?.what).toEqual({ hostId: HOST, command: "work", args: ["--body", most], cwd: folder });
    }
  });

  it("[TC-PDAUTO-494] the limits are the agent contract's, counted as it counts", () => {
    const exec = (extra: Json): boolean => agentExecSchema.safeParse({ commandId: UUID, command: "x", args: [], cwd: null, timeoutMs: 1_000, ...extra }).success;
    const job = (extra: Json): boolean => agentJobStartSchema.safeParse({ jobId: UUID, command: "x", args: [], cwd: null, timeoutMs: 1_000, ...extra }).success;
    for (const fits of [exec, job]) {
      for (const character of ["a", "界", "😀"]) {
        expect(fits({ args: [character.repeat(COMMAND_ARG_MAX)], cwd: character.repeat(COMMAND_CWD_MAX) })).toBe(true);
        expect(fits({ args: [character.repeat(COMMAND_ARG_MAX + 1)] })).toBe(false);
        expect(fits({ cwd: character.repeat(COMMAND_CWD_MAX + 1) })).toBe(false);
      }
    }
  });
});
