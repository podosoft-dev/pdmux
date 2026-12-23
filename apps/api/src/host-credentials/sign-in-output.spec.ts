import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentJobStartSchema } from "@pdmux/protocol";
import { barePath } from "./bare-path.fixture";
import { DEVICE_SIGN_INS, type DeviceSignIn, type SignInProgram } from "./cli-commands";
import { deviceCodeIn, SignInOutput } from "./sign-in-output";

/** What the real CLIs printed (codex 0.179.0, gh 2.106.1), with other codes. */
const E = "\u001b";
const CODEX = `
Welcome to Codex [v${E}[90m0.179.0${E}[0m]
${E}[90mOpenAI's command-line coding agent${E}[0m

Follow these steps to sign in with ChatGPT using device code authorization:

1. Open this link in your browser and sign in to your account
   ${E}[94mhttps://auth.openai.com/codex/device${E}[0m

2. Enter this one-time code ${E}[90m(expires in 15 minutes)${E}[0m
   ${E}[94mQWER-7Z9XK${E}[0m

${E}[90mContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.${E}[0m
`;
const GH = `
! First copy your one-time code: 4F2A-9BC1
Open this URL to continue in your web browser: https://github.com/login/device
`;

let home: string;
let path: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "pdmux-sign-in-")); path = await barePath(home); await mkdir(join(home, ".local/bin"), { recursive: true }); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

/** A CLI in one of the folders an agent looks in, which is not on the PATH. */
async function cli(name: string, script: string): Promise<void> {
  const file = join(home, ".local/bin", name);
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
}

/** Runs a sign-in as an agent does: its output into a file, the pad to its standard input. */
async function signIn(program: SignInProgram, shell = "sh", how: DeviceSignIn = DEVICE_SIGN_INS[program]): Promise<{ code: number; printed: string; output: SignInOutput }> {
  const output = new SignInOutput();
  const { command, args, stdin } = output.command(how);
  expect(agentJobStartSchema.safeParse({ jobId: crypto.randomUUID(), command, args, stdin, timeoutMs: 1_000 }).success).toBe(true);
  const child = Bun.spawn([shell === "sh" ? command : shell, ...args], { env: { HOME: home, PATH: path }, stdin: new Blob([stdin]), stdout: Bun.file(join(home, "stdout.log")), stderr: Bun.file(join(home, "stderr.log")) });
  const code = await child.exited;
  const printed = await readFile(join(home, "stdout.log"), "utf8");
  const errors = await readFile(join(home, "stderr.log"), "utf8").catch(() => "");
  output.take(0, printed);
  return { code, printed: printed + errors, output };
}

describe("reading a device code", () => {
  it("[TC-PDHOST-113] finds the code and the address in what codex and gh print, on either stream and through colours", async () => {
    await writeFile(join(home, "codex.txt"), CODEX);
    await writeFile(join(home, "gh.txt"), GH);
    await cli("codex", `cat "$HOME/codex.txt"`);
    await cli("gh", `cat "$HOME/gh.txt" >&2`);
    const [codex, gh] = [await signIn("codex"), await signIn("gh")];
    expect(deviceCodeIn(codex.output.lines(), "auth.openai.com")).toEqual({ userCode: "QWER-7Z9XK", url: "https://auth.openai.com/codex/device" });
    expect(deviceCodeIn(gh.output.lines(), "github.com")).toEqual({ userCode: "4F2A-9BC1", url: "https://github.com/login/device" });
    expect(codex.output.lines()).toEqual(CODEX.split("\n"));
    expect([codex.code, gh.code]).toEqual([0, 0]);
  });

  it("[TC-PDHOST-115] what the host's log file gets has neither the code nor the address", async () => {
    await cli("codex", `echo 'code QWER-7Z9XK at https://auth.openai.com/codex/device'; echo 'again QWER-7Z9XK' >&2`);
    const [one, two] = [await signIn("codex"), await signIn("codex")];
    for (const { printed } of [one, two]) for (const part of ["QWER", "7Z9XK", "auth.openai", "code"]) expect(printed).not.toContain(part);
    // The same words, another pad.
    expect(one.printed).not.toBe(two.printed);
    expect(one.output.lines().join("\n")).toBe(two.output.lines().join("\n"));
    // Neither is it in the command line, with what would read it.
    const { args, stdin } = new SignInOutput().command(DEVICE_SIGN_INS.codex);
    expect(args.join(" ")).not.toContain(stdin.slice(0, 20));
  });

  it("[TC-PDHOST-113] an address is shown only when it is the program's own, over https and without anything added", () => {
    const urlOf = (text: string): string | null => deviceCodeIn([text], "github.com").url;
    for (const other of ["http://github.com/login/device", "https://github.com.example.net/login", "https://example.net/github.com", "https://github.com@example.net/x", "https://user:pw@github.com/login", "https://github.com:8443/login", "https://gist.github.com/x", "javascript:alert(1)//github.com", "github.com/login/device"]) {
      expect([other, urlOf(`Open ${other}`)]).toEqual([other, null]);
    }
    expect(urlOf("Open https://example.net/a and https://github.com/login/device?to=https://example.net#x")).toBe("https://github.com/login/device");
    // The code is shown all the same: the person can go to the page they know.
    expect(deviceCodeIn(["code: 4F2A-9BC1 at https://example.net/device"], "github.com")).toEqual({ userCode: "4F2A-9BC1", url: null });
  });

  it("[TC-PDHOST-113] takes no part of something else for a code", () => {
    const codeOf = (...lines: string[]): string | null => deviceCodeIn(lines, "github.com").userCode;
    for (const text of ["id 1B2C-3D4E-5F60", "ABCDE-12345", "ABCD-123456", "abcd-12345", "https://github.com/ABCD-12345", "ABC-1234"]) expect([text, codeOf(text)]).toEqual([text, null]);
    expect([codeOf("(ABCD-12345)"), codeOf("ABCD-1234"), codeOf(`${E}[94mABCD-12345${E}[0m`)]).toEqual(["ABCD-12345", "ABCD-1234", "ABCD-12345"]);
  });

  it("[TC-PDHOST-113] reads a code only once its line is whole, in pieces, after a gap and from the start again", async () => {
    await cli("codex", `echo first; echo 'code: QWER-7Z9XK'; echo last`);
    const { printed, output } = await signIn("codex");
    const read = (...parts: [number, string][]): string[] => { for (const [seq, text] of parts) output.take(seq, text); return output.lines(); };
    const end = printed.indexOf("\n", printed.indexOf("\n") + 1);
    expect(read([0, printed.slice(0, end - 2)])).toEqual(["first"]);
    expect(read([1, printed.slice(end - 2)])).toEqual(["first", "code: QWER-7Z9XK", "last", ""]);
    // The start is missing: what comes whole is still read by its own line of the pad.
    expect(read([0, printed.slice(3)])).toEqual(["code: QWER-7Z9XK", "last", ""]);
    expect(read([0, printed])).toEqual(["first", "code: QWER-7Z9XK", "last", ""]);
    // A host that prints what it likes breaks nothing.
    expect(read([0, "999:0101\n0:9\n-1:01\n0:9999\nwords\n"]).length).toBe(1);
  });

  it("[TC-PDHOST-113] ends as the CLI does, says when there is none, and lets it read nothing", async () => {
    expect((await signIn("codex", "sh", { ...DEVICE_SIGN_INS.codex, command: ["no-such-cli"] })).code).toBe(127);
    await cli("codex", `read -r x; echo "read:$x"; printf 'no newline'; exit 7`);
    const { code, output } = await signIn("codex");
    expect([code, output.lines()]).toEqual([7, ["read:", "no newline"]]);
    await cli("codex", `i=0; while [ $i -lt 90 ]; do echo 'a line'; i=$((i+1)); done; exit 3`);
    const long = await signIn("codex");
    expect([long.code, long.output.lines().length]).toEqual([3, 60]);
  });

  it("[TC-PDHOST-113] keeps gh from the host's clipboard where it has that option, and only there", async () => {
    await cli("gh", `case "$*" in *--help*) echo '  -c, --clipboard  Copy the code';; *) echo "$*";; esac`);
    expect((await signIn("gh")).output.lines()[0]).toBe("auth login --hostname github.com --git-protocol https --web --clipboard=false");
    await cli("gh", `case "$*" in *--help*) echo '  -w, --web';; *) echo "$*";; esac`);
    expect((await signIn("gh")).output.lines()[0]).toBe("auth login --hostname github.com --git-protocol https --web");
  });

  it("[TC-PDHOST-113] works in every shell a host's sh can be", async () => {
    await writeFile(join(home, "codex.txt"), CODEX);
    await cli("codex", `cat "$HOME/codex.txt"; echo 'Größe * \`x\` "y" \\z $HOME'`);
    for (const shell of ["sh", "/bin/dash", "/bin/bash", "/bin/ksh"]) {
      if (shell !== "sh" && !(await Bun.file(shell).exists())) continue;
      const { code, output } = await signIn("codex", shell);
      expect([shell, code, deviceCodeIn(output.lines(), "auth.openai.com").userCode]).toEqual([shell, 0, "QWER-7Z9XK"]);
      expect(output.lines().at(-2)).toMatch(/^Gr +e \* `x` "y" \\z \$HOME$/);
    }
  });
});
