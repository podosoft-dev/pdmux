import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "vitest";

/**
 * Every select of the app that shows a name a person typed goes through `SelectName`, which
 * truncates it in the box and wraps it in the open list. The select component is managed by
 * PodoKit, so nothing at the component stops a bare string from running under the chevron; this
 * is what does.
 *
 * A trigger is exempt only when it shows a word the product wrote (a role, a channel, a unit of
 * time, a kind). `FIXED_VOCABULARY` counts them per file: a NEW select anywhere makes the count
 * wrong until its author decides which kind it is, and a name-bearing one cannot be waved through
 * by raising the count without a reviewer seeing it.
 */
const SRC = join(import.meta.dirname, "../src");

function* svelteFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* svelteFiles(path);
    else if (path.endsWith(".svelte")) yield path;
  }
}

/** Triggers that print a name and do not use `SelectName` (or a `truncate` span of their own). */
function unprotected(source: string): string[] {
  const blocks = source.match(/<Select\.Trigger\b[\s\S]*?<\/Select\.Trigger>/g) ?? [];
  return blocks.filter((block) => !block.includes("<SelectName") && !block.includes("truncate"));
}

/** Files whose remaining triggers show product words only, with how many each has. */
const FIXED_VOCABULARY: Record<string, number> = {
  "lib/components/account-language.svelte": 1, // language names
  "lib/components/account-page.svelte": 1, // key tiers
  "lib/components/settings/notify-deliveries.svelte": 1, // delivery states
  "lib/components/settings/notify-targets.svelte": 2, // channel kinds, languages
  "lib/dashboard/components/host-agent-access.svelte": 2, // days, scope
  "lib/hosts/host-detail.svelte": 4, // exposure mode, scheme, probe, days
  "lib/settings/general-settings.svelte": 2, // language, theme
  "lib/settings/http-connection-dialog.svelte": 2, // kinds
  "lib/settings/panels/access.svelte": 2, // days, tier
  "lib/workflows/components/approvers-field.svelte": 1, // a fixed prompt
  "lib/workflows/components/check-rules-field.svelte": 3, // rule kinds
  "lib/workflows/components/concurrency-settings.svelte": 1, // lock group modes
  "lib/workflows/components/node-panel.svelte": 7, // values of fixed lists, step type, error mode
  "lib/workflows/components/schedule-editor.svelte": 5, // times
  "lib/workflows/components/workflow-settings.svelte": 3, // input type, step type, cancel mode
  "routes/(admin)/admin/settings/+page.svelte": 1, // identity providers
  "routes/(admin)/admin/settings/general-settings.svelte": 1, // language
  "routes/(admin)/admin/users/+page.svelte": 2, // roles
};

/**
 * Files PodoKit owns (`managed` in `.podokit/files.lock`). An edit here would be lost with the next
 * update, so the change that puts a name into `SelectName` goes to PodoKit's template and arrives
 * with its update. Until then each of these shows names in a bare trigger: one more than its
 * product words. When the update lands the counts drop, this test says so, and the file moves to
 * `FIXED_VOCABULARY` with what is left.
 */
const PODOKIT_OWNS: Record<string, number> = {
  "lib/components/organization-teams-dialog.svelte": 1, // a member's name and address
  "lib/components/settings/notify-rules.svelte": 2, // a notification target's name; severities
  "lib/components/table-toolbar.svelte": 2, // a filter's value, such as a host's name; the searchable fields
};

describe("selects that show a typed name [TC-PDWEB-460]", () => {
  const files = [...svelteFiles(SRC)].map((path) => ({ rel: relative(SRC, path), source: readFileSync(path, "utf8") }));

  test("every other trigger is a counted fixed-vocabulary one", () => {
    const counts: Record<string, number> = {};
    for (const { rel, source } of files) {
      const bare = unprotected(source).length;
      if (bare > 0) counts[rel] = bare;
    }
    expect(counts).toEqual({ ...FIXED_VOCABULARY, ...PODOKIT_OWNS });
  });

  test("a file is left to PodoKit only while PodoKit manages it", () => {
    const lock = readFileSync(join(SRC, "../../../.podokit/files.lock"), "utf8");
    const managed = (JSON.parse(lock) as { files: Record<string, { tier?: string }> }).files;
    for (const rel of Object.keys(PODOKIT_OWNS)) expect(managed[`apps/web/src/${rel}`]?.tier, rel).toBe("managed");
  });

  test("the selects of hosts, repositories, connections, targets, workflows and sessions use SelectName", () => {
    const named = [
      "lib/dashboard/components/commit-dock.svelte",
      "lib/dashboard/components/files-dock.svelte",
      "lib/vm/vm-create-form.svelte",
      "lib/vm/vm-host-card.svelte",
      "lib/settings/panels/connection.svelte",
      "lib/dashboard/components/cloudflare-integration-card.svelte",
      "lib/workflows/components/node-panel.svelte",
      "lib/workflows/components/workflow-settings.svelte",
      "lib/workflows/components/template-gallery.svelte",
      "lib/workflows/components/run-dialog.svelte",
      "routes/(admin)/admin/organizations/+page.svelte",
    ];
    for (const rel of named) {
      const source = files.find((file) => file.rel === rel)?.source ?? "";
      expect(source, rel).toContain("<SelectName");
      expect(source, rel).toContain('import SelectName from "#lib/components/select-name.svelte"');
    }
  });

  test("SelectName ends a name in an ellipsis in the trigger and breaks it in the list", () => {
    const source = readFileSync(join(SRC, "lib/components/select-name.svelte"), "utf8");
    expect(source).toMatch(/min-w-0[^"]*truncate/);
    expect(source).toMatch(/break-all[^"]*whitespace-normal/);
  });
});
