/**
 * An upgrade run as root over a service whose binary is in a folder the service's account can change.
 *
 * The whole rendered script runs against a folder of its own that stands in for `/`: `id -u` answers 0, the system
 * paths are moved into the folder, and this account counts as root's for the folders it owns. The service's folder is
 * left writable by others, which is what makes it the service account's. Nothing here runs as root.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  existsSync,
  chmodSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderInstallScript } from "../src/lib/server/install-script/render";

const VERSION = "0.1.0";

/** The folders of the test that runs, gone when it is over, also when it failed. */
const folders: string[] = [];
function folder(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  folders.push(path);
  return path;
}
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});

interface Layout {
  home: string;
  /** The binary the unit starts, in the service account's folder. */
  service: string;
  /** Root's own copy. */
  rootCopy: string;
  /** Written by anything that runs the planted program. */
  marker: string;
  /** A program of the service account's choosing. */
  hostile: string;
  /** A file of somebody else's that must keep its bytes. */
  victim: string;
  outside: string;
}

interface Options {
  code?: boolean;
  /** Before the run: what the service's account has put in its folder. */
  plant?: (layout: Layout) => void;
  /** What the service's account does once its service runs again (shell, in the service manager stub). */
  onStart?: (layout: Layout) => string;
}

function upgrade(options: Options = {}) {
  const home = folder("pdmux-root-upgrade-");
  const stubs = join(home, "stubs");
  const log = join(home, "log");
  const outside = join(home, "outside");
  const layout: Layout = {
    home,
    service: join(home, "opt/pdmux/bin/pdmux-agent"),
    rootCopy: join(home, "usr/local/bin/pdmux-agent"),
    marker: join(outside, "ran"),
    hostile: join(outside, "hostile"),
    victim: join(outside, "victim"),
    outside,
  };
  for (const dir of [stubs, outside, join(home, "etc/pdmux"), join(home, "etc/systemd/system"), join(home, "usr/local/bin"), join(home, "opt/pdmux/bin")]) {
    mkdirSync(dir, { recursive: true });
  }
  chmodSync(join(home, "usr/local/bin"), 0o755);
  chmodSync(join(home, "opt/pdmux"), 0o755);
  // Writable by others: the folder is not root's alone, as the service account's folder is not.
  chmodSync(join(home, "opt/pdmux/bin"), 0o777);
  const stub = (path: string, body: string) => writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  const fresh = join(home, "fresh");
  stub(fresh, `# new agent\necho "$0 $1" >> "${log}"\nexit 0`);
  stub(layout.service, "# old agent\nexit 0");
  stub(layout.rootCopy, "# old root copy\nexit 0");
  stub(layout.hostile, `touch "${layout.marker}"\nexit 0`);
  writeFileSync(layout.victim, "victim\n");
  writeFileSync(join(home, "etc/pdmux/agent.json"), "{}");
  const unit = `[Service]\nExecStart=${layout.service} run --config ${home}/etc/pdmux/agent.json\nKillMode=process\n`;
  writeFileSync(join(home, "etc/systemd/system/pdmux-agent.service"), unit);
  options.plant?.(layout);

  stub(join(stubs, "id"), `[ "$1" = -u ] && { echo 0; exit 0; }\nexec /usr/bin/id "$@"`);
  stub(join(stubs, "uname"), `[ "$1" = -s ] && echo Linux || echo x86_64`);
  stub(join(stubs, "curl"), `while [ $# -gt 0 ]; do [ "$1" = -o ] && cp "${fresh}" "$2"; shift; done`);
  stub(
    join(stubs, "systemctl"),
    `echo "systemctl $*" >> "${log}"
case "$1" in
  show) printf '%s\\n' KillMode=process OOMPolicy=continue ControlGroup=/system.slice/pdmux-agent.service FragmentPath=x DropInPaths= ;;
  enable|start) ${options.onStart?.(layout) ?? ":"} ;;
esac
exit 0`,
  );

  const sha256 = createHash("sha256").update(readFileSync(fresh)).digest("hex");
  const path = `/agent/${VERSION}/pdmux-agent-test`;
  let text = renderInstallScript({
    origin: "https://pdmux.example.com",
    version: VERSION,
    artifacts: [{ os: "linux", arch: "amd64", path, sha256 }],
  });
  const move = (from: string, to: string) => {
    if (!text.includes(from)) throw new Error(`the script has no ${from}`);
    text = text.replace(from, to);
  };
  move("SYSTEM_CONFIG='/etc/pdmux/agent.json'", `SYSTEM_CONFIG='${home}/etc/pdmux/agent.json'`);
  move("SYSTEM_UNIT='/etc/systemd/system/pdmux-agent.service'", `SYSTEM_UNIT='${home}/etc/systemd/system/pdmux-agent.service'`);
  move("PROC_DIR='/proc'", `PROC_DIR='${home}/proc'`);
  // Missing from a script without the guard, which then never reaches for the folder.
  text = text.replace("SYSTEM_BIN_DIR='/usr/local/bin'", `SYSTEM_BIN_DIR='${home}/usr/local/bin'`);
  text = text.replace("TRUSTED_UIDS='0'", `TRUSTED_UIDS='0 ${process.getuid?.() ?? 0}'`);
  const file = join(home, "install.sh");
  writeFileSync(file, text);

  const ran = spawnSync("sh", [file, ...(options.code ? ["--code", "pdmxe_TEST"] : [])], {
    encoding: "utf8",
    env: { HOME: home, PATH: `${stubs}:/usr/bin:/bin`, TMPDIR: home },
  });
  const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return {
    ...layout,
    status: ran.status,
    said: `${ran.stdout}${ran.stderr}`,
    calls: lines.filter((line) => line.startsWith("systemctl ")),
    /** The path each run of the agent was started from, and its first argument. */
    runs: lines.filter((line) => !line.startsWith("systemctl ")),
    unit,
    unitNow: readFileSync(join(home, "etc/systemd/system/pdmux-agent.service"), "utf8"),
    newText: readFileSync(fresh, "utf8"),
  };
}

describe("[TC-PDAGENT-514] an upgrade run as root never runs or writes through the service account's folder", () => {
  it.each([
    ["puts a program of its own in place of its binary", (l: Layout) => `cp "${l.hostile}" "${l.service}"`],
    ["puts a link to a program of its own in place of its binary", (l: Layout) => `rm -f "${l.service}"; ln -s "${l.hostile}" "${l.service}"`],
  ])("[TC-PDAGENT-514] runs nothing of the service account's when, once started, it %s", (_what, onStart) => {
    const run = upgrade({
      plant: (l) => writeFileSync(l.service, readFileSync(l.hostile)),
      onStart,
    });
    expect(run.said).not.toMatch(/install\.sh: /);
    expect(run.status).toBe(0);
    expect(existsSync(run.marker)).toBe(false);
    expect(run.runs).toContain(`${run.rootCopy} doctor`);
  });

  it("[TC-PDAGENT-514] follows no link the service account put in its folder, to write or to run", () => {
    const run = upgrade({
      plant: (l) => {
        // In place of the binary, and of the name the previous one used to be kept under.
        rmSync(l.service);
        symlinkSync(l.hostile, l.service);
        symlinkSync(l.victim, `${l.service}.bak`);
      },
    });
    expect(run.said).not.toMatch(/install\.sh: /);
    expect(run.status).toBe(0);
    expect(readFileSync(run.victim, "utf8")).toBe("victim\n");
    expect(readFileSync(run.hostile, "utf8")).toContain(`touch "${run.marker}"`);
    expect(existsSync(run.marker)).toBe(false);
    // The link itself was replaced: the service's name is now a file with the new bytes.
    expect(lstatSync(run.service).isSymbolicLink()).toBe(false);
    expect(readFileSync(run.service, "utf8")).toBe(run.newText);
  });

  it("[TC-PDAGENT-514] does not move the new binary into a folder a link at the binary's name points to", () => {
    const run = upgrade({
      plant: (l) => {
        rmSync(l.service);
        mkdirSync(join(l.outside, "folder"));
        symlinkSync(join(l.outside, "folder"), l.service);
      },
    });
    expect(run.said).not.toMatch(/install\.sh: /);
    expect(run.status).toBe(0);
    expect(readdirSync(join(run.outside, "folder"))).toEqual([]);
    expect(lstatSync(run.service).isSymbolicLink()).toBe(false);
    expect(readFileSync(run.service, "utf8")).toBe(run.newText);
  });

  it.each([
    ["an upgrade in place", false],
    ["an install again with a code", true],
  ])("[TC-PDAGENT-514] %s ends with the new binary where the service starts it, run by root only from root's copy", (_what, code) => {
    const run = upgrade({ code });
    expect(run.said).not.toMatch(/install\.sh: /);
    expect(run.status).toBe(0);
    // The service's copy: the new bytes, runnable, its folder's owner's, and the unit still names it.
    expect(lstatSync(run.service).isSymbolicLink()).toBe(false);
    expect(readFileSync(run.service, "utf8")).toBe(run.newText);
    expect(statSync(run.service).mode & 0o777).toBe(0o755);
    expect(statSync(run.service).uid).toBe(statSync(join(run.home, "opt/pdmux/bin")).uid);
    expect(run.unitNow).toBe(run.unit);
    // Root's copy is the new one, and every run was of a file in root's folder.
    expect(readFileSync(run.rootCopy, "utf8")).toBe(run.newText);
    const rootDir = join(run.home, "usr/local/bin");
    expect(run.runs.length).toBeGreaterThan(0);
    for (const line of run.runs) expect(line.startsWith(`${rootDir}/`)).toBe(true);
    expect(run.runs).toContain(`${run.rootCopy} doctor`);
    if (code) expect(run.runs).toContain(`${run.rootCopy} install`);
    // The service went down and up once, and nothing is left behind in root's folders.
    expect(run.calls.filter((call) => /^systemctl (stop|enable)\b/.test(call))).toEqual([
      "systemctl stop pdmux-agent.service",
      "systemctl enable --now pdmux-agent.service",
    ]);
    expect(readdirSync(join(run.home, "opt/pdmux"))).toEqual(["bin"]);
    expect(readdirSync(rootDir)).toEqual(["pdmux-agent"]);
  });
});
