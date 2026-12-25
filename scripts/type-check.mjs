// Runs a type checker of this app (`tsc`, `svelte-check`), as
// `bun <this file> <checker> <arguments>`. A large app needs far less memory for
// this on Node.js than on Bun, so the checker runs on the `node` on PATH when
// that is new enough, and on Bun in every other case: no Node.js, an older one,
// or one that does not tell its version. An old `node` must never run it.
import { spawn, spawnSync } from "node:child_process";

// SvelteKit 3 asks for this; svelte-check and TypeScript accept older releases.
const MINIMUM_NODE = "22.17";

function nodeVersion() {
  // Inside `bun run` without Node.js, `node` is Bun's own stand-in.
  const probe = spawnSync("node", ["-p", "process.versions.bun ? '' : process.versions.node"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return probe.status === 0 ? /^(\d+)\.(\d+)\.\d+/.exec(probe.stdout.trim()) : null;
}

const checker = process.argv.slice(2);
const version = nodeVersion();
const [major, minor] = MINIMUM_NODE.split(".").map(Number);
const useNode =
  version !== null &&
  (Number(version[1]) > major || (Number(version[1]) === major && Number(version[2]) >= minor));
if (version !== null && !useNode) {
  process.stderr.write(
    `Node.js ${version[0]} is older than ${MINIMUM_NODE}: running ${checker[0]} on Bun.\n`,
  );
}

const child = spawn(process.execPath, ["x", ...(useNode ? [] : ["--bun"]), ...checker], {
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => {
  process.stderr.write(`Could not start ${checker[0]}: ${error.message}\n`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal === null) process.exit(code ?? 1);
  // End the way the checker ended, so that a killed check never reads as passed.
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  setTimeout(() => process.exit(1), 1000);
});
