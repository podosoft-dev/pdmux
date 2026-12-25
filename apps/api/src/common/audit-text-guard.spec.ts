import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * [TC-PDFLOW-587] App code reaches the audit log in two ways, and both go through `common/audit-text.ts`:
 * the free functions (`recordAudit`, `recordAuditLater`) and the service of the registry (`guardedAudit`).
 * Files PodoKit manages are not ours to edit; they are listed in the lock and skipped here.
 */
const SRC = join(__dirname, "..");
const LOCK = JSON.parse(readFileSync(join(SRC, "..", "..", "..", ".podokit", "files.lock"), "utf8")) as { files?: Record<string, unknown> } & Record<string, unknown>;
const LOCKED = new Set(Object.keys(LOCK.files ?? LOCK));

function appFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) appFiles(path, out);
    else if (name.endsWith(".ts") && !name.endsWith(".spec.ts")) out.push(path);
  }
  return out;
}

const FILES = appFiles(SRC)
  .map((path) => ({ path, key: `apps/api/src/${relative(SRC, path)}` }))
  .filter(({ key }) => !LOCKED.has(key))
  .map(({ path, key }) => ({ key, source: readFileSync(path, "utf8") }));

describe("[TC-PDFLOW-587] every app-owned way into the audit log goes through the well-formed gate", () => {
  it("no app-owned file imports the free recording functions from the audit module, except the gate itself", () => {
    const direct = FILES.filter(({ key, source }) => key !== "apps/api/src/common/audit-text.ts" && /import\s*\{[^}]*\brecordAudit(Later)?\b[^}]*\}\s*from\s*"[^"]*audit\/audit-events"/.test(source)).map(({ key }) => key);
    expect(direct).toEqual([]);
  });

  it("lists the app-owned files that record, and each takes the function from the gate", () => {
    const users = FILES.filter(({ source }) => /\brecordAudit(Later)?\b/.test(source)).map(({ key }) => key).sort();
    expect(users).toEqual([
      "apps/api/src/automation/automation-slots.ts",
      "apps/api/src/common/audit-text.ts",
      "apps/api/src/conversations/conversations.service.ts",
      "apps/api/src/desktop/desktop.service.ts",
      "apps/api/src/hosts/stale-hosts.service.ts",
      "apps/api/src/key-permissions/key-permissions.service.ts",
      "apps/api/src/mcp/mcp.controller.ts",
      "apps/api/src/pdmux/pdmux.services.ts",
      "apps/api/src/people/key-invitations-server.ts",
      "apps/api/src/people/key-teams-server.ts",
      "apps/api/src/people/people.service.ts",
      "apps/api/src/terminal/terminal-relay.service.ts",
      "apps/api/src/vm/vm-operations.service.ts",
      "apps/api/src/workflows/workflow.module.ts",
    ]);
    for (const { key, source } of FILES.filter(({ key }) => users.includes(key) && key !== "apps/api/src/common/audit-text.ts")) {
      expect({ key, gated: /from\s*"(\.\.\/)+common\/audit-text"/.test(source) }).toEqual({ key, gated: true });
    }
  });

  it("the audit service of the registry is resolved to record in one app-owned place, and wrapped there", () => {
    const resolving = FILES.filter(({ source }) => /resolve\(AUDIT\)/.test(source)).map(({ key }) => key).sort();
    // The first one changes what a key reads of the log, and records nothing.
    expect(resolving).toEqual(["apps/api/src/auth/key-limits.ts", "apps/api/src/pdmux/pdmux.services.ts"]);
    const sourceOf = (file: string | undefined): string => FILES.find(({ key }) => key === file)?.source ?? "";
    expect(sourceOf(resolving[0])).not.toMatch(/\brecord\w*\b/);
    expect(sourceOf(resolving[1])).toMatch(/guardedAudit\(services\.resolve\(AUDIT\)\)/);
  });
});
