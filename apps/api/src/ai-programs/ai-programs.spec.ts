import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { agentConfigSchema, AI_PROFILES } from "@pdmux/protocol";
import type { QueryRunner } from "typeorm";
import { getMetadataArgsStorage } from "typeorm";
import { buildAgentConfig } from "../agents/agent-config.service";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { AddAiPrograms1792640000000 } from "../migrations/1792640000000-AddAiPrograms";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FakeRepository } from "../testing/fake-repository";
import type { WorkflowEngine } from "../workflows/workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "../workflows/workflow.entity";
import { WorkflowsService } from "../workflows/workflows.service";
import { agentProfilesOf, profileOfSpec, programCatalog } from "./ai-program-profiles";
import { AiProgram } from "./ai-program.entity";
import { AiProgramsService } from "./ai-programs.service";
import type { AiProgramDto } from "./dto/ai-program.dto";

const ORG = "org-a";

function input(overrides: Partial<AiProgramDto> = {}): AiProgramDto {
  return {
    id: "aider",
    label: "Aider",
    command: "aider",
    modelArgs: ["--model", "{}"],
    bypassArgs: ["--yes-always"],
    readyPattern: "^> ",
    ...overrides,
  } as AiProgramDto;
}

function service(): { programs: AiProgramsService; pushed: string[] } {
  const programs = new AiProgramsService(new FakeRepository<AiProgram>().asRepository());
  const pushed: string[] = [];
  programs.setChangeListener((organizationId) => {
    pushed.push(organizationId);
  });
  return { programs, pushed };
}

describe("[TC-PDFLOW-027] an organization's AI programs reach its agents", () => {
  it("[TC-PDFLOW-027] maps a definition onto the profile the agent reads", async () => {
    const { programs } = service();
    await programs.create(ORG, input({ processNames: [], paste: true, waitingPattern: "Allow\\?" }));
    const [profile] = await programs.profiles(ORG);
    expect(profile).toEqual({
      id: "aider",
      names: ["aider"],
      commands: ["aider"],
      listModels: [],
      rules: [{ state: "waiting", pattern: "Allow\\?" }, { state: "idle", pattern: "^> " }],
      launch: { command: "aider", model: ["--model", "{}"], effort: [], permission: [{ mode: "bypass", args: ["--yes-always"] }], enterDelayMs: 250, paste: true },
    });
    // The frame the server sends parses, with the profile in it.
    const config = buildAgentConfig(FLEET_SETTING_DEFAULTS, [], [], undefined, await programs.profiles(ORG));
    expect(agentConfigSchema.parse(config).aiProfiles.map((item) => item.id)).toEqual(["aider"]);
  });

  it("[TC-PDFLOW-027] keeps a built-in's screen rules when a definition only changes how it starts", () => {
    const claude = AI_PROFILES.find((profile) => profile.id === "claude");
    const profile = profileOfSpec({ id: "claude", label: "Claude (work)", command: "/opt/claude/bin/claude", modelArgs: ["--model", "{}"], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: true });
    expect(profile.rules).toEqual(claude?.rules);
    expect(profile.prompt).toBe(claude?.prompt);
    expect(profile.names).toEqual(claude?.names);
    // Its only mode is the built-in's Ask first (`[TC-PDAUTO-297]`): it has no arguments for any other.
    expect(profile.launch).toMatchObject({ command: "/opt/claude/bin/claude", effort: [] });
    expect(profile.launch?.permission?.map((entry) => entry.mode)).toEqual(["default"]);
  });

  it("[TC-PDFLOW-027] lists the built-ins, replaced in place, then the scope's own", () => {
    const catalog = programCatalog([
      { id: "zed-ai", label: "Zed", command: "zed-ai", modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: false },
      { id: "codex", label: "Codex (pinned)", command: "codex", modelArgs: ["-m", "{}"], effortArgs: [], efforts: [], models: ["o3"], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: true },
    ]);
    expect(catalog.map((program) => [program.id, program.source])).toEqual([["claude", "builtin"], ["codex", "override"], ["opencode", "builtin"], ["gemini", "builtin"], ["zed-ai", "custom"]]);
    expect(catalog[1]).toMatchObject({ label: "Codex (pinned)", effort: false, models: ["o3"], detects: true });
    expect(catalog[0]).toMatchObject({ effort: true, efforts: ["low", "medium", "high", "xhigh", "max"], permissions: ["acceptEdits", "plan", "bypass", "planBypass", "auto"] });
    expect(catalog[3]).toMatchObject({ id: "gemini", startable: true, detects: true, model: true, effort: false, permissions: ["acceptEdits", "plan", "bypass"] });
    expect(catalog[4]).toMatchObject({ detects: false, startable: true });
  });

  it("[TC-PDFLOW-027] refuses a bad definition, a taken id and a renamed one, and pushes every change", async () => {
    const { programs, pushed } = service();
    await expect(programs.create(ORG, input({ command: "aider --yes" }))).rejects.toMatchObject({ code: "AI_PROGRAM_INVALID" });
    const created = await programs.create(ORG, input());
    await expect(programs.create(ORG, input())).rejects.toMatchObject({ code: "AI_PROGRAM_ID_TAKEN" });
    await expect(programs.update(ORG, created.id, input({ id: "aider2" }))).rejects.toMatchObject({ code: "AI_PROGRAM_ID_IMMUTABLE" });
    await expect(programs.update("org-b", created.id, input())).rejects.toMatchObject({ code: "AI_PROGRAM_NOT_FOUND" });
    const updated = await programs.update(ORG, created.id, input({ label: "Aider 2", modelArgs: [], efforts: [" "] }));
    expect(updated.spec).toMatchObject({ label: "Aider 2", modelArgs: [], efforts: [] });
    await programs.remove(ORG, created.id);
    expect(await programs.list(ORG)).toEqual([]);
    expect(pushed).toEqual([ORG, ORG, ORG]);
    expect(agentProfilesOf([])).toEqual([]);
  });

  it("[TC-PDFLOW-984] stores a program's exit command, drops a blank one, refuses a bad one and sends it to no agent", async () => {
    const { programs } = service();
    const created = await programs.create(ORG, input({ exitText: ":quit now" }));
    expect((await programs.specs(ORG))[0]?.exitText).toBe(":quit now");
    expect(JSON.stringify(await programs.profiles(ORG))).not.toContain(":quit now");
    await expect(programs.update(ORG, created.id, input({ exitText: "a\nb" }))).rejects.toMatchObject({ code: "AI_PROGRAM_INVALID" });
    const cleared = await programs.update(ORG, created.id, input({ exitText: " " }));
    expect(cleared.spec).not.toHaveProperty("exitText");
  });

  it("[TC-PDFLOW-027] creates the table under the index the entity declares", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new AddAiPrograms1792640000000().up(runner);
    const created = [...queries.join("\n").matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g)].map((match) => match[1]);
    const declared = getMetadataArgsStorage().indices.filter((index) => index.target === AiProgram).map((index) => index.name);
    expect(declared).toEqual(created);
    await new AddAiPrograms1792640000000().down(runner);
    expect(queries.at(-1)).toBe('DROP TABLE "ai_programs"');
  });
});

describe("[TC-PDFLOW-028] a start the program cannot take is refused when the workflow is saved", () => {
  it("[TC-PDFLOW-028] checks every agent.start against the scope's programs", async () => {
    const root = await mkdtemp(join(tmpdir(), "pdmux-ai-programs-"));
    const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
    await db.initialize();
    try {
      const programs = new AiProgramsService(db.getRepository(AiProgram));
      const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep) };
      const engine = { applySchedule: async () => undefined } as unknown as WorkflowEngine;
      const workflows = new WorkflowsService(repos, engine, Date.now, (organizationId) => programs.catalog(organizationId));
      const owner = { id: "owner", name: "Owner", canManage: true };
      const save = (config: Record<string, unknown>): Promise<unknown> => workflows.create(ORG, owner, {
        schema: WORKFLOW_SCHEMA,
        name: "Start",
        nodes: [
          { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
          { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 0 } },
          { id: "launch", type: "agent.start", config, position: { x: 0, y: 0 } },
        ],
        edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "launch", when: "success" }],
      });
      const codes = async (config: Record<string, unknown>): Promise<string[]> => {
        try {
          await save(config);
          return [];
        } catch (error) {
          const details = (error as { details?: { issues?: { code: string }[] } }).details;
          return (details?.issues ?? []).map((issue) => issue.code);
        }
      };
      // Nothing chosen: the program's own model, effort and permissions.
      expect(await codes({ program: "claude" })).toEqual([]);
      expect(await codes({ program: "codex", model: "o3", effort: "high", permissionMode: "acceptEdits" })).toEqual([]);
      expect(await codes({ program: "opencode", effort: "high", permissionMode: "acceptEdits" })).toEqual(["PROGRAM_EFFORT_UNSUPPORTED", "PROGRAM_PERMISSION_UNSUPPORTED"]);
      expect(await codes({ program: "gemini", model: "gemini-2.5-pro", permissionMode: "plan" })).toEqual([]);
      expect(await codes({ program: "gemini", effort: "high" })).toEqual(["PROGRAM_EFFORT_UNSUPPORTED"]);
      expect(await codes({ program: "aider" })).toEqual(["PROGRAM_UNKNOWN"]);
      const created = await programs.create(ORG, input());
      // The definition survives the desktop's SQLite as it does PostgreSQL's jsonb.
      expect((await programs.list(ORG))[0]?.spec.modelArgs).toEqual(["--model", "{}"]);
      expect(await codes({ program: "aider", model: "gpt-x" })).toEqual([]);
      expect(await codes({ program: "aider", effort: "high" })).toEqual(["PROGRAM_EFFORT_UNSUPPORTED"]);
      await programs.remove(ORG, created.id);
      expect(await codes({ program: "aider" })).toEqual(["PROGRAM_UNKNOWN"]);
    } finally {
      await db.destroy();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("[TC-PDFLOW-073] plan first with bypass on offer reaches the agent as a mode of its own", () => {
  it("[TC-PDFLOW-073] sends a definition's arguments for it, and the built-in Claude's", async () => {
    const { programs } = service();
    await programs.create(ORG, input({ planArgs: ["--plan"], planBypassArgs: ["--plan", "--may-bypass"] }));
    const config = buildAgentConfig(FLEET_SETTING_DEFAULTS, [], [], undefined, await programs.profiles(ORG));
    expect(agentConfigSchema.parse(config).aiProfiles[0]?.launch?.permission).toContainEqual({ mode: "planBypass", args: ["--plan", "--may-bypass"] });
    const [aider] = programCatalog((await programs.list(ORG)).map((row) => row.spec)).filter((program) => program.id === "aider");
    expect(aider?.permissions).toEqual(["plan", "bypass", "planBypass"]);
    const claude = AI_PROFILES.find((profile) => profile.id === "claude");
    expect(claude?.launch?.permission?.find((entry) => entry.mode === "planBypass")?.args).toEqual(["--permission-mode", "plan", "--allow-dangerously-skip-permissions"]);
  });
});

describe("[TC-PDFLOW-105] a definition that replaces Claude keeps its bypass warning while it keeps its screen", () => {
  it("[TC-PDFLOW-105] carries the built-in warning with the built-in screen rules, and drops it with rules of its own", () => {
    const claude = AI_PROFILES.find((profile) => profile.id === "claude");
    const override = { id: "claude", label: "Claude", command: "/opt/claude/bin/claude", modelArgs: ["--model", "{}"], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: ["--dangerously-skip-permissions"], processNames: [], listModels: [], paste: true };
    expect(profileOfSpec(override).bypassWarning).toEqual(claude?.bypassWarning);
    // Its own screen rules say it is drawn differently: the agent will not answer a warning it was not told about.
    expect(profileOfSpec({ ...override, readyPattern: "^> " })).not.toHaveProperty("bypassWarning");
    expect(profileOfSpec({ ...override, id: "aider", command: "aider" })).not.toHaveProperty("bypassWarning");
  });
});

describe("[TC-PDFLOW-153] a definition that replaces Claude keeps its folder-trust question while it keeps its screen", () => {
  it("[TC-PDFLOW-153] carries the built-in question with the built-in screen rules, and drops it with rules of its own", () => {
    const claude = AI_PROFILES.find((profile) => profile.id === "claude");
    const override = { id: "claude", label: "Claude", command: "/opt/claude/bin/claude", modelArgs: ["--model", "{}"], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: ["--dangerously-skip-permissions"], processNames: [], listModels: [], paste: true };
    expect(profileOfSpec(override).folderTrust).toEqual(claude?.folderTrust);
    expect(profileOfSpec({ ...override, readyPattern: "^> " })).not.toHaveProperty("folderTrust");
    expect(profileOfSpec({ ...override, id: "aider", command: "aider" })).not.toHaveProperty("folderTrust");
  });
});

describe("[TC-PDAUTO-466] a definition that replaces Claude keeps the frame of its input box while it keeps its patterns", () => {
  it("[TC-PDAUTO-466] carries the built-in frame with the built-in patterns, and drops it with a screen or prompt pattern of its own", () => {
    const claude = AI_PROFILES.find((profile) => profile.id === "claude");
    const override = { id: "claude", label: "Claude", command: "/opt/claude/bin/claude", modelArgs: ["--model", "{}"], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: true };
    expect(claude?.box).toBeDefined();
    expect(profileOfSpec(override).box).toEqual(claude?.box);
    expect(profileOfSpec({ ...override, readyPattern: "^> " })).not.toHaveProperty("box");
    expect(profileOfSpec({ ...override, promptPattern: "^> " })).not.toHaveProperty("box");
    expect(profileOfSpec({ ...override, id: "aider", command: "aider" })).not.toHaveProperty("box");
  });
});

describe("[TC-PDFLOW-056] a program starts in plan mode only with arguments for it", () => {
  it("[TC-PDFLOW-056] sends the plan arguments to the agent and offers plan only to a program that has them", async () => {
    const { programs } = service();
    await programs.create(ORG, input({ planArgs: ["--plan"], acceptEditsArgs: ["--edits"] }));
    const [profile] = await programs.profiles(ORG);
    expect(profile?.launch?.permission).toEqual([{ mode: "acceptEdits", args: ["--edits"] }, { mode: "plan", args: ["--plan"] }, { mode: "bypass", args: ["--yes-always"] }]);
    const config = buildAgentConfig(FLEET_SETTING_DEFAULTS, [], [], undefined, await programs.profiles(ORG));
    expect(agentConfigSchema.parse(config).aiProfiles[0]?.launch?.permission.map((entry) => entry.mode)).toEqual(["acceptEdits", "plan", "bypass"]);
    const [withPlan] = programCatalog((await programs.list(ORG)).map((row) => row.spec)).filter((program) => program.id === "aider");
    expect(withPlan?.permissions).toEqual(["acceptEdits", "plan", "bypass"]);
    // A definition saved before plan mode existed has no planArgs at all, and no plan.
    const old = { id: "aider", label: "Aider", command: "aider", modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: false };
    expect(programCatalog([old]).find((program) => program.id === "aider")?.permissions).toEqual([]);
    expect(profileOfSpec(old).launch?.permission).toEqual([]);
  });

  it("[TC-PDFLOW-056] refuses a plan start for a program without plan arguments when the workflow is saved", async () => {
    const root = await mkdtemp(join(tmpdir(), "pdmux-ai-programs-"));
    const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
    await db.initialize();
    try {
      const programs = new AiProgramsService(db.getRepository(AiProgram));
      const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep) };
      const engine = { applySchedule: async () => undefined } as unknown as WorkflowEngine;
      const workflows = new WorkflowsService(repos, engine, Date.now, (organizationId) => programs.catalog(organizationId));
      const codes = async (program: string): Promise<string[]> => {
        try {
          await workflows.create(ORG, { id: "owner", name: "Owner", canManage: true }, {
            schema: WORKFLOW_SCHEMA,
            name: `Plan ${program}`,
            nodes: [
              { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
              { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 0 } },
              { id: "launch", type: "agent.start", config: { program, permissionMode: "plan" }, position: { x: 0, y: 0 } },
            ],
            edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "launch", when: "success" }],
          });
          return [];
        } catch (error) {
          const details = (error as { details?: { issues?: { code: string }[] } }).details;
          return (details?.issues ?? []).map((issue) => issue.code);
        }
      };
      await programs.create(ORG, input());
      expect(await codes("aider")).toEqual(["PROGRAM_PERMISSION_UNSUPPORTED"]);
      await programs.create(ORG, input({ id: "aider-plan", planArgs: ["--plan"] }));
      expect(await codes("aider-plan")).toEqual([]);
    } finally {
      await db.destroy();
      await rm(root, { recursive: true, force: true });
    }
  });
});
