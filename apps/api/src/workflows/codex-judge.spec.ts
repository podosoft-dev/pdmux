import { describe, expect, it } from "bun:test";

import { CODEX_AGENT_CUT, codexTurn, FAILED_401, FAILED_429 } from "./codex-judge.fixture";
import { codexJudgeArgs, codexJudgeStdin, readCodexVerdict } from "./codex-judge";

const IDS = ["easy", "hard"];
const read = (stdout: string, over: Record<string, unknown> = {}) => readCodexVerdict({ exitCode: 0, stdout, ...over }, IDS);

describe("[TC-PDAUTO-822] what the Codex CLI is asked", () => {
  it("[TC-PDAUTO-822] is asked with its model and effort, and with nothing of the account's own started", () => {
    const args = codexJudgeArgs("gpt-next", "high");
    expect([args[0], args.slice(-3)]).toEqual(["exec", ["-m", "gpt-next", "-"]]);
    for (const flag of ["--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "--no-subagents", '--config=model_reasoning_effort="high"']) expect(args).toContain(flag);
    expect(args.join(" ")).not.toMatch(/bypass|full-access|workspace-write|--full-auto|--add-dir/);
    expect(codexJudgeArgs(null, null).join(" ")).not.toMatch(/ -m |reasoning/);
  });

  it("[TC-PDAUTO-822] the text goes on standard input alone, with the choices and the shape of the answer", () => {
    const stdin = codexJudgeStdin("An issue 🚀", [{ id: "easy", description: "Small" }], "A note") ?? "";
    for (const part of ["An issue 🚀", "- easy: Small", "A note", '{"choice":']) expect(stdin).toContain(part);
    expect(codexJudgeStdin("x".repeat(2_000_000), [])).toBeNull();
  });
});

describe("[TC-PDAUTO-822] what the Codex CLI answers", () => {
  it("[TC-PDAUTO-822] the last message decides, bare or in one fenced block; its cost is not known", () => {
    const easy = '{"choice":"easy","reason":"small"}';
    for (const message of [easy, `\`\`\`json\n${easy}\n\`\`\``, ` ${easy}\n`]) expect(read(codexTurn('{"choice":"hard","reason":"first thought"}', message))).toEqual({ ok: true, choice: "easy", reason: "small", costUsd: null, durationMs: null });
    const long = read(codexTurn(JSON.stringify({ choice: "hard", reason: `${"x".repeat(599)}🚀🚀` })));
    expect(long.ok && long.reason.endsWith("x🚀")).toBe(true);
  });

  it("[TC-PDAUTO-822] a sentence, another choice or no message is no answer", () => {
    for (const messages of [["I think it is easy."], ['Sure: {"choice":"easy","reason":"small"}'], ['{"choice":"other","reason":"?"}'], []]) {
      expect(read(codexTurn(...messages)), String(messages)).toMatchObject({ ok: false, code: "JUDGE_NO_ANSWER", costUsd: null, failure: { exitCode: 0, isError: false } });
    }
    expect(read("")).toMatchObject({ ok: false, code: "JUDGE_NO_ANSWER", message: "The command did not answer in JSON" });
  });

  it("[TC-PDAUTO-822] a turn that failed is a failure in the CLI's words, also after an answer", () => {
    expect(read(FAILED_401, { exitCode: 1 })).toMatchObject({ code: "JUDGE_FAILED", message: "unexpected status 401 Unauthorized: bad key, url: http://127.0.0.1/v1/responses", failure: { exitCode: 1, isError: true } });
    expect(read(FAILED_429, { exitCode: 1 })).toMatchObject({ code: "JUDGE_FAILED", message: expect.stringContaining("usage limit") });
    expect(read("", { exitCode: 1, stderr: "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n" })).toMatchObject({ code: "JUDGE_FAILED", message: "Error: Not logged in. Run `codex login` or set CODEX_API_KEY." });
    const answered = codexTurn('{"choice":"easy","reason":"small"}').replace(/\{"type":"turn.completed".*/, '{"type":"turn.failed","error":{"message":"gone"}}');
    expect(read(answered, { exitCode: 1 })).toMatchObject({ ok: false, code: "JUDGE_FAILED", message: "gone", failure: { answer: { choice: "easy" } } });
  });

  it("[TC-PDAUTO-822] of an output the host cut, no answer is used", () => {
    const [first, ...rest] = codexTurn('{"choice":"easy","reason":"small"}').split("\n");
    const cut = `${[first, ...rest.slice(0, 3)].join("\n")}${CODEX_AGENT_CUT}${rest.slice(3).join("\n")}`;
    // An early cut leaves the last message whole, and may have taken the call of a tool away.
    for (const stdout of [cut, `${first}${CODEX_AGENT_CUT}${rest.join("\n")}`]) expect(read(stdout, { truncated: true })).toMatchObject({ ok: false, code: "JUDGE_NO_ANSWER", message: "The host cut the command's output, so its answer could not be read", failure: { truncated: true } });
  });
});
