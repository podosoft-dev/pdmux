import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/**
 * The agent as it is built, connected to the API as it runs: what each side's own tests answer for the other is here
 * said by the other. The agent has a home, a state folder and a `codex` of its own, and no variable of whoever runs this.
 */

const AGENT = join(__dirname, "../../../../agent");
const go = process.platform === "win32" ? null : Bun.which("go");
const TABLES = ["host_credentials", "host_credential_targets", "host_credential_states"];

let api: LiveApi;
let admin: Who;
let base: string;
let hostId: string;
let agent: Bun.Subprocess | null = null;
const inHome = (path: string): string => join(base, "home", path);
/** Where the agent keeps a file that has no path. */
const own = (name: string): string => join(base, "state", "credentials", name);
/** What the CLI was asked, oldest first: its arguments, what it was given and the variable it had. */
const signIns = (): string[] => text(inHome("codex.log"))?.trimEnd().split("\n") ?? [];
const text = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);

async function ok(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(admin, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
  return answer.body;
}

type Stand = { name: string; kind?: string | null; hosts: { state: string; code: string | null }[] };
/** Every credential with how it stands on the host; one being taken away has a `-` before its name. */
async function stands(): Promise<string[]> {
  const { credentials, withdrawing } = (await ok("GET", "/host-credentials")) as unknown as { credentials: Stand[]; withdrawing: Stand[] };
  const line = (mark: string) => ({ name, hosts }: Stand): string => `${mark}${name} ${hosts.map(({ state, code }) => (code ? `${state} ${code}` : state)).join()}`;
  return [...credentials.map(line("")), ...withdrawing.map(line("-"))].sort();
}
async function reaches(wanted: string[]): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && JSON.stringify(await stands()) !== JSON.stringify(wanted)) await Bun.sleep(50);
  expect(await stands()).toEqual(wanted);
}
async function make(name: string, kind: string, target: string): Promise<string> {
  return String((await ok("POST", "/host-credentials", { name, kind, target, value: `${name}-value-1`, targets: [{ hostId }] })).id);
}
const replace = (id: string, value: string): Promise<unknown> => ok("PUT", `/host-credentials/${id}`, { value, targets: [{ hostId }] });

function startAgent(): void {
  const log = Bun.file(join(base, "agent.log"));
  agent = Bun.spawn([join(base, "pdmux-agent"), "run", "--config", join(base, "config.json")], {
    cwd: inHome(""), stdin: "ignore", stdout: log, stderr: log,
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: "/bin/sh", HOME: inHome(""), TMUX_TMPDIR: join(base, "tmux"),
      PDMUX_STATE_DIR: join(base, "state"), PDMUX_CONFIG: join(base, "config.json"),
    },
  });
}
async function stopAgent(): Promise<void> {
  agent?.kill("SIGTERM");
  await agent?.exited;
  agent = null;
}

const real = go ? describe : describe.skip;
real("the real agent and the real API", () => {
  beforeAll(async () => {
    // Short: a socket's path has little room on macOS.
    base = realpathSync(mkdtempSync("/tmp/pdmux-real-"));
    for (const dir of ["home", "home/bin", "state", "tmux"]) mkdirSync(join(base, dir), { mode: 0o700 });
    // Before every other program of the name, whatever the machine has. The agent asks it for more than sign-ins.
    writeFileSync(inHome(".profile"), 'PATH="$HOME/bin:$PATH"; export PATH\n');
    writeFileSync(inHome("bin/codex"), '#!/bin/sh\ncase "$1" in login) given=$(cat);; logout) given=;; *) exit 1;; esac\necho "$*|$given|$REAL_TOKEN" >> "$HOME/codex.log"\n');
    chmodSync(inHome("bin/codex"), 0o755);
    const built = Bun.spawnSync([go!, "build", "-o", join(base, "pdmux-agent"), "./cmd/pdmux-agent"], { cwd: AGENT });
    if (built.exitCode !== 0) throw new Error(`go build: ${built.stderr.toString()}`);
    api = await startLiveApi();
    admin = (await api.signIn(LIVE_ADMIN)).who;
    hostId = String((await ok("POST", "/hosts", { label: "real" })).id);
    const { token } = await ok("POST", `/hosts/${hostId}/tokens`, { name: "test" });
    writeFileSync(join(base, "config.json"), JSON.stringify({ server: `http://127.0.0.1:${api.port}`, token, hooks: false }), { mode: 0o600 });
  }, 180_000);
  afterAll(async () => {
    await stopAgent();
    await api?.stop();
    rmSync(base, { recursive: true, force: true });
  }, 30_000);

  it("[TC-PDHOST-099] [TC-PDHOST-100] [TC-PDHOST-103] [TC-PDHOST-105] hands over, replaces, stops after a restore, takes away and forgets", async () => {
    const variable = await make("token", "env", "REAL_TOKEN");
    const file = await make("netrc", "file", ".config/netrc");
    await make("plain", "file", "");
    startAgent();
    await reaches(["netrc applied", "plain applied", "token applied"]);
    expect([text(inHome(".config/netrc")), text(own("plain"))]).toEqual(["netrc-value-1", "plain-value-1"]);
    expect([inHome(".config/netrc"), own("plain")].map((path) => statSync(path).mode & 0o777)).toEqual([0o600, 0o600]);

    // A sign-in is a command on the host, which has the variables.
    const login = await make("codex", "login", "codex-api-key");
    await reaches(["codex applied", "netrc applied", "plain applied", "token applied"]);
    expect(text(inHome("codex.log"))).toBe("login --with-api-key|codex-value-1|token-value-1\n");

    await replace(variable, "token-value-2");
    await replace(file, "netrc-value-2");
    await reaches(["codex applied", "netrc applied", "plain applied", "token applied"]);
    expect(text(inHome(".config/netrc"))).toBe("netrc-value-2");
    await ok("DELETE", `/host-credentials/${login}`);
    await reaches(["netrc applied", "plain applied", "token applied"]);
    expect(signIns().at(-1)).toBe("logout||token-value-2");
    const key = await make("key", "login", "codex-api-key");
    const old = await make("old", "file", ".old");
    await reaches(["key applied", "netrc applied", "old applied", "plain applied", "token applied"]);

    // The database of this moment is what is restored below.
    const database = new Database(api.databaseFile);
    database.exec("PRAGMA busy_timeout = 5000");
    const kept = TABLES.map((table) => ({ table, rows: database.query(`SELECT * FROM "${table}"`).all() as Record<string, string | number | null>[] }));

    // Replaced while the agent is away: an ordinary thing, and what it has is taken for what it was given.
    await stopAgent();
    await replace(file, "netrc-value-3");
    startAgent();
    await reaches(["key applied", "netrc applied", "old applied", "plain applied", "token applied"]);
    expect(text(inHome(".config/netrc"))).toBe("netrc-value-3");
    await make("later", "file", ".later");
    await replace(key, "key-value-2");
    await ok("DELETE", `/host-credentials/${old}`);
    await reaches(["key applied", "later applied", "netrc applied", "plain applied", "token applied"]);
    expect([signIns().at(-1), text(inHome(".old"))]).toEqual(["login --with-api-key|key-value-2|token-value-2", null]);

    await stopAgent();
    database.transaction(() => {
      for (const { table } of [...kept].reverse()) database.exec(`DELETE FROM "${table}"`);
      for (const { table, rows } of kept) {
        for (const row of rows) {
          const columns = Object.keys(row);
          database.query(`INSERT INTO "${table}" (${columns.map((name) => `"${name}"`).join()}) VALUES (${columns.map(() => "?").join()})`).run(...Object.values(row));
        }
      }
    })();
    database.close();
    startAgent();
    const unknown = expect.stringMatching(/^-unknown-[0-9a-f]{8} withdrawing CREDENTIAL_HELD_UNKNOWN$/);
    await untilStopped();
    // The file without a change is as it was. The variable is gone with the agent that had it, and is not sent; nor is the
    // file that was withdrawn after the backup. Whose key signed the CLI in, the host cannot say.
    expect(await stands()).toEqual([unknown, "key applied", "netrc failed CREDENTIAL_HELD_UNKNOWN", "old failed CREDENTIAL_HELD_UNKNOWN", "plain applied", "token failed CREDENTIAL_HELD_UNKNOWN"]);
    expect([text(inHome(".config/netrc")), text(inHome(".later"))]).toEqual(["netrc-value-3", "later-value-1"]);
    await ok("POST", `/host-credentials/${file}/apply`, { hostId });
    await reaches(["key applied", "netrc applied", "old applied", "plain applied", "token applied"]);
    expect([text(inHome(".config/netrc")), text(inHome(".later")), text(inHome(".old"))]).toEqual(["netrc-value-2", null, "old-value-1"]);
    expect(signIns().at(-1)).toMatch(/^login --with-api-key\|key-value-1\|/);

    await ok("DELETE", `/host-credentials/${file}`);
    await reaches(["key applied", "old applied", "plain applied", "token applied"]);
    expect(existsSync(inHome(".config/netrc"))).toBe(false);

    // Everything is given up before the host goes, so nothing is named as left.
    expect(await ok("DELETE", `/hosts/${hostId}`)).toEqual({ id: hostId, label: "real" });
    expect(existsSync(own("plain"))).toBe(false);
  }, 90_000);
});

async function untilStopped(): Promise<void> {
  for (let i = 0; i < 200 && !(await stands()).some((line) => line.startsWith("-unknown-")); i += 1) await Bun.sleep(50);
}
