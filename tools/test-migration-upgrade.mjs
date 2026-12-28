import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { removeContainersOfCheck } from "./disposable-container.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const name = `pdmux-migration-test-${randomUUID()}`;
const label = "io.pdmux.test=migration-upgrade";
const password = randomUUID();
const image = process.argv[2];
if (image && (image.startsWith("-") || /\s/.test(image))) throw new Error("Invalid API image reference");
const testEnv = {
  PATH: process.env.PATH ?? "",
  POSTGRES_USER: "podokit",
  POSTGRES_DB: "podokit",
  POSTGRES_PASSWORD: password,
  POSTGRES_HOST: "127.0.0.1",
  BETTER_AUTH_SECRET: randomUUID(),
  BETTER_AUTH_URL: "https://localhost",
  CORS_ORIGIN: "https://localhost",
  NODE_ENV: "production",
  PDMUX_MIGRATION_TEST_ISOLATED: "1",
  ...(image ? { PDMUX_MIGRATION_TEST_IMAGE: image, PDMUX_MIGRATION_TEST_CONTAINER: name } : {}),
};

function docker(args) {
  return execFileSync("docker", ["--context", "default", ...args], {
    encoding: "utf8",
    env: { ...process.env, POSTGRES_PASSWORD: password },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

try {
  docker([
    "run", "--detach", "--rm", "--name", name,
    "--label", label,
    "--publish", "127.0.0.1::5432",
    "--env", "POSTGRES_USER=podokit", "--env", "POSTGRES_DB=podokit",
    "--env", "POSTGRES_PASSWORD",
    "postgres:16.10-alpine@sha256:029660641a0cfc575b14f336ba448fb8a75fd595d42e1fa316b9fb4378742297",
  ]);
  const ports = JSON.parse(docker(["inspect", name, "--format", '{{json .NetworkSettings.Ports}}']));
  testEnv.POSTGRES_PORT = ports["5432/tcp"][0].HostPort;
  // Specs that run on SQLite too have their PostgreSQL cases skipped without this.
  testEnv.PDMUX_TEST_POSTGRES_URL = `postgres://${testEnv.POSTGRES_USER}:${password}@127.0.0.1:${testEnv.POSTGRES_PORT}/${testEnv.POSTGRES_DB}`;
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      // Over TCP: the image's first start runs a socket-only server for initdb, stops it
      // and starts the real one, so a socket check passes before the port is served.
      docker(["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "podokit", "-d", "podokit"]);
      ready = true;
      break;
    } catch {
      await Bun.sleep(500);
    }
  }
  if (!ready) throw new Error("Isolated PostgreSQL did not become ready");
  // The upgrade path, then (from source only, not against a built image) the workflow engine on the same
  // server: the paths SQLite cannot see. That spec makes a database of its own from the migrations.
  const specs = ["integration/migration-upgrade.spec.ts", ...(image ? [] : ["integration/migration-first-start.spec.ts", "integration/layout-revision-migration.spec.ts", "integration/workflow-postgres.spec.ts", "integration/job-locks-postgres.spec.ts", "src/people/key-teams.postgres.spec.ts", "src/people/key-invitations.postgres.spec.ts", "integration/isolation-postgres.spec.ts", "integration/session-notes-postgres.spec.ts", "integration/chat-seen-postgres.spec.ts", "integration/note-calls-postgres.spec.ts", "integration/automation-default-postgres.spec.ts", "integration/claim-lifetime-postgres.spec.ts", "integration/workflow-starters.spec.ts", "integration/workflow-drain-postgres.spec.ts", "src/host-credentials/host-credentials.migration.spec.ts", "src/key-permissions/key-permissions.migration.spec.ts", "src/host-credentials/host-credential-delivery.spec.ts", "src/workflows/schedule-fill.postgres.spec.ts", "src/workflows/session-open.postgres.spec.ts", "src/workflows/issue-projects.postgres.spec.ts", "src/workflows/issue-memory.postgres.spec.ts", "src/workflows/pick-ai.postgres.spec.ts", "src/fleet/resource-shares.postgres.spec.ts", "src/people/user-approval.spec.ts", "src/integrations/exposure-names.postgres.spec.ts", "src/mail/smtp-address.spec.ts", "src/notifications/target-address.spec.ts", "src/identity-icons/identity-icons.migration.spec.ts"])];
  if (!image) specs.push("src/secret-requests/secret-requests.postgres.spec.ts");
  if (!image) specs.push("src/secret-requests/secret-items.postgres.spec.ts");
  if (!image) specs.push("src/secret-requests/secret-request-kinds.postgres.spec.ts");
  let failed = 0;
  for (const spec of specs) {
    const result = spawnSync(process.execPath, ["test", spec, "--timeout", "60000"], {
      cwd: `${root}apps/api`, env: testEnv, stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) failed = result.status ?? 1;
  }
  process.exitCode = failed;
} finally {
  // This unique container and its data volume are the only disposable data owned by this check.
  removeContainersOfCheck(docker, [name], label);
}
