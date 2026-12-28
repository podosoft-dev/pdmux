import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { auditActionLabel, BUILT_IN_AUDIT_ACTIONS } from "../src/lib/admin/audit-actions";
import adminEnglish from "../src/lib/i18n/catalogs/admin-dashboard/en.json";
import adminKorean from "../src/lib/i18n/catalogs/admin-dashboard/ko.json";
import appEnglish from "../src/lib/i18n/catalogs/app/en.json";
import appKorean from "../src/lib/i18n/catalogs/app/ko.json";

// The audit page looks a name up by the recorded code with its dots as underscores, and
// shows the code itself when there is none. The app's catalogue wins over the module's.
const ENGLISH: Readonly<Record<string, string>> = { ...adminEnglish.auditActions, ...appEnglish.auditActions };
const KOREAN: Readonly<Record<string, string>> = { ...adminKorean.auditActions, ...appKorean.auditActions };

function unnamed(codes: readonly string[]): string[] {
  return codes.filter((code) => {
    const english = auditActionLabel(code, ENGLISH);
    const korean = auditActionLabel(code, KOREAN);
    return english === code || korean === code || korean === english;
  });
}

type Source = { path: string; text: string };

const API_SOURCE = fileURLToPath(new URL("../../api/src", import.meta.url));

function apiSources(): Source[] {
  return readdirSync(API_SOURCE, { recursive: true, encoding: "utf8" })
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => path.endsWith(".ts") && !/\.(spec|test|fixture)\.ts$|(^|\/)testing\//.test(path))
    // Whole-line comments give examples of codes that nothing records.
    .map((path) => ({ path, text: readFileSync(join(API_SOURCE, path), "utf8").replace(/^\s*(\/\/|\/?\*).*$/gm, "") }));
}

/** Dotted strings under an audit namespace that name something else than an audit action. */
const NOT_AUDIT = new Set([
  // Fleet and notification events.
  "claim.overlap", "host.ai-clis-changed", "host.automation-changed", "host.created", "host.credentials-changed",
  "host.edited", "host.heartbeat", "host.hello", "host.moved", "host.offline", "host.removed", "host.reordered",
  "host.repos", "host.session-renamed", "host.vm", "note.waiting", "session.finished", "session.notification",
  "session.restarted", "session.waiting", "workflow.approval.decided", "workflow.approval.requested",
  "workflow.issue.not-given-back", "workflow.notify", "workflow.run.started", "workflow.step.failed",
  // Workflow node types: a run that does one records it under its own code.
  "agent.answer", "agent.judge", "agent.prompt", "agent.run", "agent.start", "agent.stop", "agent.task", "agent.wait",
  "claim.check", "host.exec", "lease.release", "session.check", "session.look", "session.pick", "session.screen",
  // Queue names, hosts and query columns.
  "notifier.deliver", "notifier.notify", "notifier.sweep", "notifier.telegram", "notifier.test", "auth.openai.com",
  "auth.sqlite", "note.backend", "workflow.enabled", "workflow.id", "workflow.name",
]);

/** The members of a string union, or of the list in a decorator, as the API declares it. */
function declared(sources: readonly Source[], path: string, declaration: RegExp): string[] {
  const body = declaration.exec(sources.find((source) => source.path === path)?.text ?? "")?.[1] ?? "";
  const members = [...body.matchAll(/"([a-z-]+)"/g)].map((match) => match[1]!);
  if (members.length === 0) throw new Error(`no members read from ${path}: ${declaration.source}`);
  return members;
}

const without = (members: readonly string[], never: readonly string[]): string[] => members.filter((member) => !never.includes(member));

/** What each code built from a prefix can end in. */
function builtFrom(sources: readonly Source[], tools: readonly string[]): Record<string, string[]> {
  const dispatch = "automation/session-dispatch";
  const actions = declared(sources, `${dispatch}.service.ts`, /type DispatchAction =([^;]*);/);
  const outcomes = declared(sources, `${dispatch}.entity.ts`, /type DispatchStatus =([^;]*);/);
  const edits = declared(sources, "workflows/dto/workflow.dto.ts", /@IsIn\(\[([^\]]*)\]\)\s*action!: "update"/);
  const ends = declared(sources, "workflows/workflow.entity.ts", /type WorkflowRunStatus =([^;]*);/);
  const vm = ["power", ...declared(sources, "vm/host-vm.entity.ts", /type HostVmOperation =([^;]*);/)];
  return {
    // No route that is audited interrupts, and a queued or sent row has no outcome yet.
    "session.dispatch.": [...without(actions, ["interrupt"]), ...without(outcomes, ["queued", "sent"])],
    // A run is recorded when it ends, not while it waits or works.
    "workflow.run.": [...edits, ...without(ends, ["pending", "queued", "running", "paused"])],
    "vm.": vm.flatMap((kind) => [`${kind}.completed`, `${kind}.failed`]),
    "mcp.tool.": [...tools],
  };
}

const DOTTED = /"([a-z0-9_-]+(?:\.[a-z0-9_-]+)+)"/g;
// `host.${string}` is a type, not a code that is built.
const TEMPLATE = /`((?:[a-z0-9_-]+\.)+)\$\{(?!string\})/g;
const SNAKE = /"([a-z]+(?:_[a-z0-9]+)+)"/g;
/** Where a code is written for the audit log: an `action` field, or the fourth argument of `audit`. */
const SITES = [/\baction:\s*([^,\n}]*)/g, /\baudit\(\s*\w+,\s*request,\s*session,\s*([^,]*),/g];
/** Where an MCP tool is named for its audit row: a `tool` field, or a helper's first argument. */
const TOOL_SITES = [
  /\btool:\s*([^,\n}]*)/g,
  /\bthis\.\w+(?:<[^>(]*>)?\(\s*((?:[^,()"]*\?\s*)?"[a-z0-9_]+"(?:\s*:\s*"[a-z0-9_]+")?)/g,
];

const captured = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((match) => match[1]!);

/** Every audit code the sources can record, and the built prefixes nothing here can expand. */
function collect(sources: readonly Source[], builtBy: (tools: readonly string[]) => Record<string, string[]>) {
  const written = sources.flatMap((source) => SITES.flatMap((site) => captured(source.text, site)));
  const atSites = written.flatMap((expression) => captured(expression, DOTTED));
  const heads = new Set([...atSites, ...BUILT_IN_AUDIT_ACTIONS].map((code) => code.split(".")[0]!));
  for (const key of Object.keys(ENGLISH)) heads.add(key.split("_")[0]!);
  const audited = (code: string): boolean => heads.has(code.split(".")[0]!);

  const literal = sources.flatMap((source) => captured(source.text, DOTTED)).filter((code) => audited(code) && !NOT_AUDIT.has(code));
  const tools = sources
    .filter((source) => source.path.startsWith("mcp/"))
    .flatMap((source) => TOOL_SITES.flatMap((site) => captured(source.text, site)))
    .flatMap((expression) => captured(expression, SNAKE));
  const prefixes = new Set([
    ...sources.flatMap((source) => captured(source.text, TEMPLATE)).filter(audited),
    ...written.flatMap((expression) => captured(expression, TEMPLATE)),
  ]);
  const table = builtBy([...new Set(tools)]);
  const built = [...prefixes].flatMap((prefix) => (table[prefix] ?? []).map((end) => `${prefix}${end}`));
  return {
    codes: [...new Set([...atSites, ...literal, ...built])].sort(),
    unknown: [...prefixes].filter((prefix) => table[prefix] === undefined),
  };
}

describe("audit action names", () => {
  it("[TC-PDADMIN-071] names the host credential actions under the codes their rows hold, in both languages", () => {
    const codes = ["create", "update", "replace", "apply", "state", "left", "delete"].map((action) => `host-credential.${action}`);
    expect(unnamed(codes)).toEqual([]);
    expect(auditActionLabel("host-credential.update", ENGLISH)).toBe("Changed where a host credential goes");
  });

  it("[TC-PDADMIN-072] names the AI program install actions in both languages", () => {
    expect(unnamed(["ai-cli.set", "ai-cli.remove", "ai-cli.apply", "ai-cli.state"])).toEqual([]);
  });

  it("[TC-PDADMIN-073] names the AI program, HTTP connection and host sign-in actions in both languages", () => {
    expect(unnamed([
      "ai-program.create", "ai-program.update", "ai-program.delete",
      "identity-icon.set", "identity-icon.remove",
      "http-connection.create", "http-connection.update", "http-connection.delete",
      "host.sign-in.start", "host.sign-in.end",
    ])).toEqual([]);
  });

  it("[TC-PDADMIN-074] names a session picture, a session permission and sent keys in both languages", () => {
    expect(unnamed(["terminal.picture", "lease.grant.attached", "lease.grant.ended", "session.dispatch.keys"])).toEqual([]);
  });

  it("[TC-PDADMIN-075] names the other MCP tool actions as MCP's in both languages", () => {
    const codes = [
      "ai_cli_install_set", "ai_cli_install_remove", "ai_cli_install_apply",
      "host_ai_sign_in_start", "host_ai_sign_in_cancel", "session_note_send", "workflow_node_run",
    ].map((tool) => `mcp.tool.${tool}`);
    expect(unnamed(codes)).toEqual([]);
    for (const code of codes) {
      expect(auditActionLabel(code, ENGLISH), code).toMatch(/^MCP /);
      expect(auditActionLabel(code, KOREAN), code).toMatch(/^MCP /);
    }
  });

  const sources = apiSources();
  const recorded = collect(sources, (tools) => builtFrom(sources, tools));

  it("[TC-PDADMIN-076] has an English and a Korean name for every action code the API records", () => {
    expect(unnamed(recorded.codes)).toEqual([]);
  });

  it("[TC-PDADMIN-077] reads every way a code is written, and reports a built prefix it cannot expand", () => {
    expect(recorded.codes).toEqual(expect.arrayContaining([
      "host.create", // a literal argument
      "host-credential.replace", // the second half of a ternary
      "claim.set", // an argument of a helper
      "lease.grant.ended", // an `action` field
      "session.dispatch.refused", "workflow.run.insert", "vm.enroll.failed", // built from a prefix
      "mcp.tool.host_create", "mcp.tool.session_note_send", "mcp.tool.share_revoke", "mcp.tool.conversation_send", // MCP tools
    ]));
    expect(recorded.unknown).toEqual([]);
    const added = { path: "added.ts", text: "this.deps.audit({ action: `host.added.${kind}` });" };
    expect(collect([added], () => ({})).unknown).toEqual(["host.added."]);
  });
});
