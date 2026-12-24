/**
 * The installer for a Windows host: `GET /install.ps1`, and the commands the dashboard shows.
 *
 * Where PowerShell is installed the script is also run, with the network and the agent
 * replaced, because what matters most is what it does with a wrong checksum.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installCommands } from "../src/lib/hosts/install-commands";
import { isPublicPath } from "../src/lib/server/guards";
import type { AgentReleaseLookup } from "../src/lib/server/install-script/manifest";
import { InstallScriptRenderError, renderWindowsInstallScript, type InstallScriptArtifact } from "../src/lib/server/install-script/render";

const lookup = vi.hoisted(() => ({ current: null as AgentReleaseLookup | null }));
vi.mock("$lib/server/install-script/manifest", () => ({
  loadAgentRelease: (): AgentReleaseLookup => lookup.current ?? { release: null, reason: "no release" },
}));

const { GET } = await import("../src/routes/install.ps1/+server");

const VERSION = "0.1.0";
// sha256 of "agent": what the stand-in download below writes.
const SHA256 = "d4f0bc5a29de06b510f9aa428f1eedba926012b591fef7a518e776a7c9bd1824";
const WINDOWS: InstallScriptArtifact = {
  os: "windows",
  arch: "amd64",
  path: `/agent/${VERSION}/pdmux-agent-windows-amd64.exe`,
  sha256: SHA256,
};
const LINUX: InstallScriptArtifact = { ...WINDOWS, os: "linux", path: `/agent/${VERSION}/pdmux-agent-linux-amd64` };
const ORIGIN = "https://pdmux.example.com";
const render = (artifacts: InstallScriptArtifact[] = [LINUX, WINDOWS]): string =>
  renderWindowsInstallScript({ origin: ORIGIN, version: VERSION, artifacts });

async function get(headers: Record<string, string>): Promise<Response> {
  const request = new Request("http://internal-listener:3000/install.ps1", { headers });
  return (await GET({ request } as Parameters<typeof GET>[0])) as Response;
}

describe("GET /install.ps1", () => {
  beforeEach(() => {
    lookup.current = { release: { version: VERSION, artifacts: [LINUX, WINDOWS] }, reason: null };
  });

  it("[TC-PDAGENT-583] needs no session, and answers text that no cache may keep or share", async () => {
    expect(isPublicPath("/install.ps1")).toBe(true);
    const response = await get({ "x-forwarded-proto": "https", "x-forwarded-host": "pdmux.example.com" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("vary")).toBe("X-Forwarded-Host, Host");
    const body = await response.text();
    expect(body).toContain(`$origin = '${ORIGIN}'`);
    expect(body).toContain(`$artifactPath = '${WINDOWS.path}'`);
    expect(body).toContain(`$artifactSha256 = '${SHA256}'`);
    expect(body).not.toContain("@@");
    expect(body).not.toContain("linux-amd64");
  });

  it.each(["x.com';calc;'", "x.com/$(id)", "user:pw@evil.example"])("[TC-PDAGENT-583] refuses a forged host (%s)", async (host) => {
    const body = await (await get({ "x-forwarded-host": host })).text();
    expect(body).not.toContain(host);
    expect(body).not.toContain("$origin");
    expect(body).toContain("throw 'install.ps1: ");
  });

  it("[TC-PDAGENT-583] says why when no Windows build is published or the manifest is not right", async () => {
    lookup.current = { release: null, reason: "This deployment's agent isn't built." };
    const body = await (await get({ host: "pdmux.example.com" })).text();
    expect(body).toContain("throw 'install.ps1: This deployment s agent isn t built.");
    for (const artifacts of [[LINUX], [WINDOWS, WINDOWS], [{ ...WINDOWS, sha256: "x" }], [{ ...WINDOWS, path: "/agent/9.9.9/a.exe" }]]) {
      expect(() => render(artifacts)).toThrow(InstallScriptRenderError);
    }
  });
});

const powershell = ["pwsh", "powershell"].find((name) => spawnSync(name, ["-NoProfile", "-Command", "exit 0"]).status === 0);

describe.skipIf(powershell === undefined)("install.ps1, run", () => {
  /** Runs the script as `iex` does, in a folder of its own, and reports what the agent was started with. */
  function run(env: Record<string, string>, download = "agent"): { out: string; status: number | null; left: string[] } {
    const folder = mkdtempSync(join(tmpdir(), "pdmux-ps1-"));
    try {
      const temp = join(folder, "temp");
      // The stand-ins: a download that writes a file, and an agent that prints its arguments.
      const script = render()
        .replace("& $file @arguments", "agent-stand-in @arguments")
        .replace("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value", "'S-1-5-21-1'")
        .replace('& "$env:SystemRoot\\System32\\icacls.exe"', "icacls-stand-in");
      expect(script).toContain("agent-stand-in");
      expect(script).toContain("icacls-stand-in $folder /inheritance:r");
      writeFileSync(join(folder, "install.ps1"), script);
      writeFileSync(
        join(folder, "run.ps1"),
        [
          `New-Item -ItemType Directory -Path '${temp}' | Out-Null`,
          `function Invoke-WebRequest { param([switch]$UseBasicParsing, $Uri, $OutFile) Write-Host "GET $Uri"; [IO.File]::WriteAllText($OutFile, '${download}') }`,
          `function icacls-stand-in { Write-Host ("ACL " + ($args[1..4] -join ' ')); $global:LASTEXITCODE = 0 }`,
          `function agent-stand-in { Write-Host ("RAN " + ($args -join ' ') + " code=[$env:PDMUX_CODE]"); $global:LASTEXITCODE = [int]$env:STAND_IN_EXIT }`,
          `Get-Content -Raw '${join(folder, "install.ps1")}' | Invoke-Expression`,
          `Write-Host "after: $ErrorActionPreference"`,
        ].join("\n"),
      );
      const result = spawnSync(powershell ?? "", ["-NoProfile", "-File", join(folder, "run.ps1")], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: folder,
          USERPROFILE: folder,
          OS: "Windows_NT",
          PROCESSOR_ARCHITECTURE: "AMD64",
          TMPDIR: temp,
          TEMP: temp,
          TMP: temp,
          STAND_IN_EXIT: "0",
          ...env,
        },
      });
      return { out: result.stdout + result.stderr, status: result.status, left: readdirSync(temp).filter((name) => name.startsWith("pdmux-install-")) };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  it("[TC-PDAGENT-583] checks the download, hands the code to the agent and leaves nothing behind", () => {
    const { out, left } = run({ PDMUX_CODE: "pdmxe_AAAAA", PDMUX_AT: "logon", PDMUX_INSTANCE: "spare" });
    expect(out).toMatch(/ACL \/inheritance:r \/grant:r \*S-1-5-21-1:\(OI\)\(CI\)F \*S-1-5-18:\(OI\)\(CI\)F\s[\s\S]*GET /);
    expect(out).toContain(`GET ${ORIGIN}${WINDOWS.path}`);
    expect(out).toContain(`RAN install --server ${ORIGIN} --code pdmxe_AAAAA --at logon --instance spare code=[]`);
    expect(out).toContain("after: Continue");
    expect(left).toEqual([]);
  }, 30_000);

  it("[TC-PDAGENT-583] runs nothing when the checksum is wrong, and says what an install that failed ended with", () => {
    const wrong = run({ PDMUX_CODE: "pdmxe_AAAAA" }, "something else");
    expect(wrong.out).toContain("does not match its checksum");
    expect(wrong.out).not.toContain("RAN");
    expect(wrong.left).toEqual([]);
    expect(run({ PDMUX_CODE: "pdmxe_AAAAA", STAND_IN_EXIT: "5" }).out).toContain("exit 5");
  }, 30_000);

  it("[TC-PDAGENT-583] downloads nothing without a code, on another system or for another processor", () => {
    for (const env of [{}, { PDMUX_CODE: "x", OS: "" }, { PDMUX_CODE: "x", PROCESSOR_ARCHITECTURE: "ARM64" }]) {
      const { out } = run(env);
      expect(out).toContain("install.ps1:");
      expect(out).not.toContain("GET ");
    }
  }, 30_000);
});

describe("install commands on the host screen", () => {
  it("[TC-PDAGENT-585] Windows gets PowerShell commands, with the code in the environment", () => {
    const commands = installCommands("windows", ORIGIN, "pdmxe_A");
    expect(commands.install).toBe(`$env:PDMUX_CODE='pdmxe_A'; irm ${ORIGIN}/install.ps1 | iex`);
    expect(commands.unprivileged).toBe(`$env:PDMUX_AT='logon'; ${commands.install}`);
    expect(commands.otherServer).toBeNull();
    expect(commands.verify).toContain("Get-FileHash");
  });

  it("[TC-PDAGENT-585] Linux and macOS keep the commands they had", () => {
    const install = `curl -fsSL ${ORIGIN}/install.sh | sh -s -- --code pdmxe_A`;
    for (const os of ["linux", "macos"] as const) {
      const commands = installCommands(os, ORIGIN, "pdmxe_A");
      expect(commands).toMatchObject({ install, unprivileged: `${install} --user`, otherServer: `${install} --server ${ORIGIN}` });
      expect(commands.verify).toContain(os === "macos" ? "shasum -a 256 -c" : "sha256sum -c");
    }
  });
});
