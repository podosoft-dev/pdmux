// The checks that start their own PostgreSQL and Redis take them down again, with the unnamed
// volumes those images declare. Here they run against a stand-in `docker` that keeps a container's
// unnamed volume on `rm --force` and drops it on `--volumes`, as the real one does. The real
// containers are in `bun run test:database-recovery`, `test:redis-recovery` and `test:migrations`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(__dirname, "../../..");
const HELPER = join(ROOT, "tools/disposable-container.mjs");
const CHECKS = ["tools/test-database-recovery.mjs", "tools/test-redis-recovery.mjs", "tools/test-migration-upgrade.mjs"];
const NAMED = "kept-by-name";

/** State: `containers/<id>` holds name, label and volumes, one a line; `volumes/<name>` exists or not. */
const FAKE_DOCKER = `#!${process.execPath}
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
const state = process.env.FAKE_DOCKER_STATE;
let args = process.argv.slice(2);
if (args[0] === "--context") args = args.slice(2);
appendFileSync(state + "/calls", JSON.stringify(args) + "\\n");
const refuse = (message, code = 1) => { console.error(message); process.exit(code); };
const containers = () => readdirSync(state + "/containers").map((id) => {
  const [name, label, ...volumes] = readFileSync(state + "/containers/" + id, "utf8").split("\\n");
  return { id, name, label, volumes };
});
const after = (flag) => args[args.indexOf(flag) + 1];
const [command] = args;
if (command === "run" || command === "create") {
  if (process.env.FAKE_DOCKER_NO_CONTAINER) refuse("no such image", 125);
  const id = randomBytes(32).toString("hex");
  const volumes = [randomBytes(32).toString("hex"), "${NAMED}"];
  for (const volume of volumes) writeFileSync(state + "/volumes/" + volume, "");
  writeFileSync(state + "/containers/" + id, [after("--name"), after("--label"), ...volumes].join("\\n"));
  // The container exists although it did not start, as when its port is taken.
  if (process.env.FAKE_DOCKER_FAILS_ON === command) refuse("port is already allocated", 125);
  console.log(id);
} else if (command === "ps") {
  for (const { id, name, label } of containers()) {
    if (args.includes("name=^/" + name + "$") && args.includes("label=" + label)) console.log(id.slice(0, 12));
  }
} else if (command === "inspect" || command === "rm") {
  const given = command === "inspect" ? args[1] : args.at(-1);
  const found = containers().find(({ id, name }) => id.startsWith(given) || name === given);
  if (!found) refuse("No such container: " + given);
  if (command === "inspect") console.log(found.volumes.map((volume) => volume + " ").join(""));
  else {
    if (process.env.FAKE_DOCKER_KEEPS_CONTAINER === found.name) refuse("removal is already in progress");
    rmSync(state + "/containers/" + found.id);
    if (args.includes("--volumes") && !process.env.FAKE_DOCKER_KEEPS_VOLUMES) {
      for (const volume of found.volumes) if (volume !== "${NAMED}") rmSync(state + "/volumes/" + volume);
    }
  }
} else if (command === "volume" && args[1] === "inspect") {
  if (!existsSync(state + "/volumes/" + args[2])) refuse("no such volume");
} else if (command !== "exec") refuse("the stand-in has no " + args.join(" "));
`;

let scratch: string;
let state: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "pdmux-disposable-"));
  state = join(scratch, "state");
  for (const folder of ["bin", "state/containers", "state/volumes"]) mkdirSync(join(scratch, folder), { recursive: true });
  writeFileSync(join(scratch, "bin/docker"), FAKE_DOCKER);
  chmodSync(join(scratch, "bin/docker"), 0o755);
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

interface Ended { code: number; errors: string }

function bun(args: string[], env: Record<string, string> = {}): Ended {
  const ended = Bun.spawnSync([process.execPath, ...args], {
    cwd: ROOT, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...env, PATH: `${join(scratch, "bin")}:${process.env.PATH ?? ""}`, FAKE_DOCKER_STATE: state },
  });
  return { code: ended.exitCode, errors: ended.stderr.toString() };
}

/** The end of a check that started `names`, run in a process of its own because it sets the exit code. */
function endOfCheck(names: string[], code: number, env: Record<string, string> = {}): Ended {
  return bun(["-e", `
    import { execFileSync } from "node:child_process";
    import { removeContainersOfCheck } from ${JSON.stringify(HELPER)};
    const docker = (args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    for (const name of ${JSON.stringify(names)}) docker(["run", "--name", name, "--label", "check=one"]);
    process.exitCode = ${code};
    removeContainersOfCheck(docker, ${JSON.stringify(names)}, "check=one");
  `], env);
}

const containers = (): string[] => readdirSync(join(state, "containers"));
const unnamedVolumes = (): string[] => readdirSync(join(state, "volumes")).filter((volume) => volume !== NAMED);
const calls = (): string[][] => readFileSync(join(state, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
const started = (): number => calls().filter(([command]) => command === "run" || command === "create").length;

describe("the containers a check starts", () => {
  test("[TC-PDHOST-075] the database recovery check leaves neither container nor unnamed volume when it fails", () => {
    const ended = bun(["tools/test-database-recovery.mjs"], { FAKE_DOCKER_FAILS_ON: "run" });
    expect(ended.code).not.toBe(0);
    expect(started()).toBe(1);
    expect(containers()).toEqual([]);
    expect(unnamedVolumes()).toEqual([]);
  });

  test("[TC-PDHOST-076] the Redis recovery check leaves neither of its two containers nor their unnamed volumes when it fails", () => {
    // `create` is the Redis container: PostgreSQL already runs when it fails.
    const ended = bun(["tools/test-redis-recovery.mjs"], { FAKE_DOCKER_FAILS_ON: "create" });
    expect(ended.code).not.toBe(0);
    expect(started()).toBe(2);
    expect(containers()).toEqual([]);
    expect(unnamedVolumes()).toEqual([]);
  });

  test("[TC-PDHOST-076] a container that cannot be removed does not keep the other one", () => {
    const ended = endOfCheck(["first", "second"], 0, { FAKE_DOCKER_KEEPS_CONTAINER: "first" });
    expect(ended.code).not.toBe(0);
    expect(ended.errors).toContain("removal is already in progress");
    expect(containers()).toHaveLength(1);
    expect(unnamedVolumes()).toHaveLength(1);
  });

  test("[TC-PDHOST-079] removing names one container of the check and no volume", () => {
    bun(["-e", `
      import { execFileSync } from "node:child_process";
      execFileSync("docker", ["run", "--name", "somebody-else", "--label", "check=one"]);
    `]);
    const [other] = containers();
    const [otherVolume] = unnamedVolumes();
    expect(endOfCheck(["mine"], 0)).toEqual({ code: 0, errors: "" });

    expect(containers()).toEqual([other as string]);
    expect(unnamedVolumes()).toEqual([otherVolume as string]);
    expect(existsSync(join(state, "volumes", NAMED))).toBe(true);
    const removals = calls().filter(([command]) => command === "rm");
    expect(removals).toEqual([["rm", "--force", "--volumes", expect.stringMatching(/^[0-9a-f]{12}$/)]]);
    expect(other?.startsWith(removals[0]?.[3] ?? "")).toBe(false);
    expect(calls().flat()).not.toContain("prune");
    expect(calls().filter(([command, action]) => command === "volume" && action !== "inspect")).toEqual([]);
  });

  test("[TC-PDHOST-080] an unnamed volume that is still there is named and fails a check that passed", () => {
    const ended = endOfCheck(["mine"], 0, { FAKE_DOCKER_KEEPS_VOLUMES: "1" });
    const [volume] = unnamedVolumes();
    expect(ended.code).toBe(1);
    expect(ended.errors).toContain(volume as string);
    expect(ended.errors).not.toContain(NAMED);
  });

  test("[TC-PDHOST-080] a check that already failed keeps its exit code", () => {
    expect(endOfCheck(["mine"], 7, { FAKE_DOCKER_KEEPS_VOLUMES: "1" }).code).toBe(7);
  });

  test.each(CHECKS)("[TC-PDHOST-080] %s names a volume it left", (tool) => {
    const ended = bun([tool], { FAKE_DOCKER_FAILS_ON: "run", FAKE_DOCKER_KEEPS_VOLUMES: "1" });
    const [volume] = unnamedVolumes();
    expect(ended.code).not.toBe(0);
    expect(ended.errors).toContain(`left unnamed volumes behind: ${volume}`);
  });

  test.each(CHECKS)("[TC-PDHOST-081] %s removes nothing when no container was made, and says why it did not start", (tool) => {
    const ended = bun([tool], { FAKE_DOCKER_NO_CONTAINER: "1" });
    expect(ended.code).not.toBe(0);
    expect(ended.errors).toContain("no such image");
    expect(calls().map(([command]) => command)).not.toContain("rm");
  });
});

describe("the readiness run", () => {
  interface Leftovers {
    execute: (command: string, args: string[]) => Promise<unknown>;
    container: string;
    postgresContainer?: string;
    disposeContexts: () => Promise<unknown>;
    stopStack: () => Promise<unknown>;
    removeFiles: () => Promise<unknown>;
  }
  const STEPS = ["disposeContexts", "stopStack", "removeFiles"] as const;

  async function cleanUp(failing: string | undefined, postgresContainer?: string): Promise<{ done: string[]; error: unknown }> {
    // A path in a variable: the file is outside this package's `rootDir`.
    const path = join(ROOT, "tests/readiness/cleanup.ts");
    const { cleanUpReadiness } = await import(path) as { cleanUpReadiness: (run: Leftovers) => Promise<void> };
    const done: string[] = [];
    const step = (name: string) => async (): Promise<void> => {
      done.push(name);
      if (name === failing) throw new Error(`${name} failed`);
    };
    const error: unknown = await cleanUpReadiness({
      execute: (command, args) => step([command, ...args].join(" "))(),
      container: "agent", postgresContainer,
      disposeContexts: step("disposeContexts"), stopStack: step("stopStack"), removeFiles: step("removeFiles"),
    }).then(() => undefined, (reason: unknown) => reason);
    return { done, error };
  }

  test.each([undefined, ...STEPS])("[TC-PDHOST-078] PostgreSQL and its unnamed volume go when this step fails: %s", async (failing) => {
    const { done, error } = await cleanUp(failing, "database");
    expect(done).toEqual([
      "docker rm --force --volumes agent", "disposeContexts", "stopStack", "docker rm --force --volumes database", "removeFiles",
    ]);
    if (failing) expect(error).toEqual(new Error(`${failing} failed`));
    else expect(error).toBeUndefined();
  });

  test("[TC-PDHOST-078] a container that was never made is no failure, and SQLite has no database container", async () => {
    const { done, error } = await cleanUp("docker rm --force --volumes agent");
    expect(error).toBeUndefined();
    expect(done).toEqual(["docker rm --force --volumes agent", ...STEPS]);
  });
});

describe("every place that removes a container", () => {
  /** The lines of `source` that remove a container and keep its unnamed volumes, and how many places remove one. */
  function removals(source: string): { places: number; keepVolumes: number[] } {
    // `["rm", …]`, `docker("rm", …)` and `"docker", "rm", …`, up to the bracket that closes them; `docker rm …` in a shell script.
    const written = /(?:[[(]|["']docker["'],)\s*["']rm["']\s*,[^\])]*|^[^#\n]*\bdocker (?:container )?rm\b[^\n;|&]*/gm;
    const places = [...source.matchAll(written)];
    return {
      places: places.length,
      keepVolumes: places.filter(([text]) => !/--volumes\b|["'\s]-[a-z]*v[a-z]*\b/.test(text))
        .map((place) => source.slice(0, place.index).split("\n").length),
    };
  }

  test("[TC-PDHOST-082] the search sees each way to write a removal", () => {
    for (const kept of ['docker(["rm", "--force", id]);', 'docker("rm", "-f", name)', 'spawn(["docker", "rm", "--force", name])',
      'execute("docker", [\n  "rm",\n  "--force", name])', "  docker rm -f \"$cid\" >/dev/null"]) {
      expect(removals(`\n${kept}`), kept).toEqual({ places: 1, keepVolumes: [expect.any(Number)] });
    }
    for (const gone of ['docker(["rm", "--force", "--volumes", id]);', 'docker("rm", "-fv", name)', "docker rm -f -v \"$cid\""]) {
      expect(removals(gone), gone).toEqual({ places: 1, keepVolumes: [] });
    }
    expect(removals('spawn(["docker", "image", "rm", image]); // docker(["run", "--rm", image])')).toEqual({ places: 0, keepVolumes: [] });
    expect(removals('const a = 1;\ndocker(["rm", id]);').keepVolumes).toEqual([2]);
  });

  test("[TC-PDHOST-082] the repository's tools and tests remove the unnamed volumes with it", async () => {
    const removing: string[] = [];
    const keeping: string[] = [];
    for (const folder of ["tools", "tests", "apps/api/integration"]) {
      for await (const path of new Bun.Glob("**/*.{ts,mjs,js,cjs,sh}").scan({ cwd: join(ROOT, folder), absolute: true })) {
        if (path.includes("/node_modules/")) continue;
        const file = relative(ROOT, path);
        const { places, keepVolumes } = removals(readFileSync(path, "utf8"));
        if (places > 0) removing.push(file);
        keeping.push(...keepVolumes.map((line) => `${file}:${line}`));
      }
    }
    expect(keeping).toEqual([]);
    expect(removing).toContain("tools/disposable-container.mjs");
    expect(removing).toContain("tests/readiness/cleanup.ts");
  });
});
