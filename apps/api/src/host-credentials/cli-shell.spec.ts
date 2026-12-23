import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { barePath } from "./bare-path.fixture";
import { DEVICE_SIGN_INS, loginOf } from "./cli-commands";
import { withoutVariables } from "./cli-shell";
import { SignInOutput } from "./sign-in-output";

/** The shell around a CLI, run for real. Its gh refuses as the real one does (2.108.0). */
const GH = `#!/bin/sh
for v in GH_TOKEN GITHUB_TOKEN; do
  eval "x=\\\${$v-}"
  if [ -n "$x" ]; then echo "The value of the $v environment variable is being used for authentication." >&2; exit 1; fi
done
[ "$KEPT" = yes ] || exit 9
echo "$*"
case "$*" in *--with-token) read -r value; echo "read:$value" ;; esac
exit "\${GH_ENDS:-0}"
`;

let home: string;
let path: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pdmux-cli-shell-"));
  path = await barePath(home);
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await writeFile(join(home, ".local/bin/gh"), GH);
  await chmod(join(home, ".local/bin/gh"), 0o755);
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

async function run({ command, args, stdin = "" }: { command: string; args: readonly string[]; stdin?: string }, env: Record<string, string> = {}, shell = "sh"): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([command === "sh" ? shell : command, ...args], { env: { HOME: home, PATH: path, KEPT: "yes", ...env }, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}
const BOTH = { GH_TOKEN: "one", GITHUB_TOKEN: "two" };

describe("a CLI whose own variables the host has", () => {
  it("[TC-PDHOST-125] signs in with standard input and signs out without them, in every shell a host's sh can be", async () => {
    const { cli, args, logout, forget } = loginOf("gh-token")!;
    for (const shell of ["sh", "/bin/dash", "/bin/bash", "/bin/ksh"]) {
      if (shell !== "sh" && !(await Bun.file(shell).exists())) continue;
      for (const env of [{}, { GH_TOKEN: "one" }, { GITHUB_TOKEN: "two" }, BOTH] as Record<string, string>[]) {
        expect(await run({ ...withoutVariables(forget, cli, args), stdin: "the value\n" }, env, shell)).toEqual({ code: 0, out: "auth login --hostname github.com --with-token\nread:the value\n", err: "" });
        expect(await run(withoutVariables(forget, cli, logout.args), env, shell)).toEqual({ code: 0, out: "auth logout --hostname github.com --no-revoke\n", err: "" });
      }
    }
    // It ends as the CLI does, and with 127 where there is none.
    expect((await run(withoutVariables(forget, cli, args), { ...BOTH, GH_ENDS: "4" })).code).toBe(4);
    expect((await run(withoutVariables(forget, "no-such-cli", args), BOTH)).code).toBe(127);
  });

  it("[TC-PDHOST-125] signs in with a device code without them", async () => {
    const output = new SignInOutput();
    const { code, out } = await run(output.command(DEVICE_SIGN_INS.gh), BOTH);
    output.take(0, out);
    expect([code, output.lines()[0]]).toEqual([0, "auth login --hostname github.com --git-protocol https --web"]);
  });
});
