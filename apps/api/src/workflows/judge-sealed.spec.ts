import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { codexTurn } from "./codex-judge.fixture";
import { CODEX_GUARD, codexJudgeArgs, codexJudgeExec, readCodexVerdict } from "./codex-judge";
import { JUDGE_SEALED, readSealedVerdict } from "./judge";
import { failureForReadKey } from "./run-redaction";

/**
 * A judge that names its AI sees the text it is given and nothing else of the host. What the real CLIs do with these arguments was looked at
 * by hand (`codex-judge.ts`, `JUDGE_SEALED`); here is that the arguments stay, and what happens on a host where they are not enough.
 */
const made: string[] = [];
afterEach(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const IDS = ["easy", "hard"];
const EASY = '{"choice":"easy","reason":"small"}';

/** A home with a `codex` that says `version`, and notes its folder and arguments when it is asked something. */
function host(version: string | null, files: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "judge-sealed-"));
  made.push(home);
  for (const folder of ["bin", ".codex", "etc"]) mkdirSync(join(home, folder));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(home, name), text);
  if (version !== null) {
    writeFileSync(join(home, "turn"), codexTurn(EASY));
    writeFileSync(join(home, "bin/codex"), `#!/bin/sh\nif [ "$1" = --version ]; then echo "${version}"; exit 0; fi\n{ pwd; ls -A | wc -l; cat; printf '%s\\n' "$@"; } > "${home}/asked"\ncat "${home}/turn"\n`);
    chmodSync(join(home, "bin/codex"), 0o755);
  }
  const { command, args } = codexJudgeExec("gpt-next", null, 30_000);
  const ran = Bun.spawnSync([command, ...args.map((arg) => (arg === CODEX_GUARD ? arg.replaceAll("/etc/codex", join(home, "etc")) : arg))], { stdin: Buffer.from("An issue 🚀\n"), env: { HOME: home, PATH: `${home}/bin:/usr/bin:/bin` }, cwd: home });
  const asked = existsSync(join(home, "asked")) ? readFileSync(join(home, "asked"), "utf8") : null;
  return { home, asked, verdict: readCodexVerdict({ exitCode: ran.exitCode, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() }, IDS) };
}

describe("[TC-PDAUTO-827] Codex as a judge", () => {
  it("[TC-PDAUTO-827] is offered no tool that runs a command, reads a file, or asks the web or another server", () => {
    const args = codexJudgeArgs(null, null);
    for (const name of ["shell_tool", "unified_exec", "view_image", "hooks", "apps", "plugins", "multi_agent", "memories", "browser_use", "computer_use"]) expect(args).toContain(`--disable=${name}`);
    for (const setting of ['web_search="disabled"', 'default_permissions="judge"', "permissions.judge.filesystem={}", "permissions.judge.network.enabled=false", "project_doc_max_bytes=0", "skills.include_instructions=false"]) expect(args).toContain(`--config=${setting}`);
    // A sandbox that is named takes the place of the profile, and `read-only` reads every file.
    expect(args.join(" ")).not.toContain("sandbox");
  });

  it("[TC-PDAUTO-827] is asked in an empty folder of its own, from the oldest version that was looked at", () => {
    for (const version of ["codex-cli 0.179.0", "codex-cli 0.180.0", "codex-cli 0.200.1-alpha.2"]) {
      const { home, asked, verdict } = host(version);
      const [folder, files, text, ...args] = asked!.trimEnd().split("\n");
      expect([folder === home, files!.trim(), text, args, verdict.ok], version).toEqual([false, "0", "An issue 🚀", codexJudgeArgs("gpt-next", null), true]);
      expect(existsSync(folder!)).toBe(false);
    }
  });

  it("[TC-PDAUTO-827] is not asked by an older version, or one that does not say which it is", () => {
    for (const version of ["codex-cli 0.178.9", "codex-cli 0.99.0", "codex-cli 1.0.0", "codex-cli", "", "0.x.1"]) {
      const { asked, verdict } = host(version);
      expect([asked, verdict.ok || verdict.code, verdict.ok || verdict.message.includes("0.179.0")], version).toEqual([null, "JUDGE_UNSAFE", true]);
    }
    expect(host(null).verdict).toMatchObject({ ok: false, code: "COMMAND_NOT_FOUND" });
  });

  it("[TC-PDAUTO-827] is not asked where instructions or settings would reach it that no option leaves out", () => {
    for (const file of [".codex/AGENTS.md", ".codex/AGENTS.override.md", "etc/config.toml", "etc/managed_config.toml", "etc/requirements.toml"]) {
      const { asked, verdict } = host("codex-cli 0.180.0", { [file]: "x" });
      expect([asked, verdict.ok || verdict.code], file).toEqual([null, "JUDGE_UNSAFE"]);
    }
    expect(host("codex-cli 0.180.0", { ".codex/AGENTS.md": "" }).verdict.ok).toBe(true);
  });

  it("[TC-PDAUTO-827] that does not know an option is said to be unfit, not to have failed", () => {
    // What 0.179.0 and 0.180.0 print, with an option that neither knows.
    for (const stderr of ["Error: Unknown feature flag: x\n", "Error loading config: unknown configuration field `x`\n", "error: unexpected argument '--x' found\n"]) {
      expect(readCodexVerdict({ exitCode: 1, stdout: "", stderr }, IDS)).toMatchObject({ ok: false, code: "JUDGE_UNSAFE" });
    }
  });

  it("[TC-PDAUTO-827] an answer after a call of a tool is not used and not shown, whatever came of the call", () => {
    const call = (item: Record<string, unknown>): string => codexTurn(JSON.stringify({ choice: "easy", reason: "SECRET" })).replace(/(\{"type":"turn.completed")/, `${JSON.stringify({ type: "item.completed", item: { id: "item_9", ...item } })}\n$1`);
    for (const item of [{ type: "tool_call", tool: "exec", status: "failed" }, { type: "command_execution", command: "cat x" }, { type: "mcp_tool_call", tool: "read" }, { type: "web_search" }, { type: "something_new" }]) {
      const verdict = readCodexVerdict({ exitCode: 0, stdout: call(item) }, IDS);
      expect([verdict.ok || verdict.code, JSON.stringify(verdict).includes("SECRET")], item.type).toEqual(["JUDGE_UNSAFE", false]);
    }
    expect(readCodexVerdict({ exitCode: 0, stdout: call({ type: "reasoning", text: "so" }) }, IDS).ok).toBe(true);
  });

  it("[TC-PDAUTO-827] one that its own time limit stopped ran out of time", () => {
    const begun = codexTurn().split("\n").slice(0, 3).join("\n");
    expect(readCodexVerdict({ exitCode: 143, stdout: begun }, IDS)).toMatchObject({ ok: false, code: "EXEC_TIMEOUT" });
  });
});

describe("[TC-PDAUTO-827] Claude Code as a judge that was chosen by name", () => {
  it("[TC-PDAUTO-827] has no tool, no server and no instructions of the host", () => {
    expect(JUDGE_SEALED).toEqual(["--tools", "", "--strict-mcp-config", "--safe-mode"]);
  });

  it("[TC-PDAUTO-827] that does not know those options is said to be unfit", () => {
    expect(readSealedVerdict({ exitCode: 1, stdout: "", stderr: "error: unknown option '--safe-mode'\n" }, IDS)).toMatchObject({ ok: false, code: "JUDGE_UNSAFE" });
    expect(readSealedVerdict({ exitCode: 1, stdout: "", stderr: "gone" }, IDS)).toMatchObject({ ok: false, code: "JUDGE_FAILED" });
  });
});

describe("[TC-PDAUTO-827] what is said of it", () => {
  it("[TC-PDAUTO-827] goes to people and not to a read-tier key, for it may hold words of the CLI", () => {
    const row: { code: string; message: string | null } = { code: "JUDGE_UNSAFE", message: "The model called shell" };
    expect(failureForReadKey(row)).toEqual({ ...row, message: null });
    // Another code of the server's own keeps its sentence.
    expect(failureForReadKey({ ...row, code: "AI_NONE_LEFT" })).toEqual({ ...row, code: "AI_NONE_LEFT" });
  });
});
