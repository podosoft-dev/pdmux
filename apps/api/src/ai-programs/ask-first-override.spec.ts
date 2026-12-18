import { describe, expect, it } from "bun:test";
import { agentStartIssues, type AiProgramSpec } from "@pdmux/core";
import { agentConfigSchema, AI_PROFILES } from "@pdmux/protocol";

import { buildAgentConfig } from "../agents/agent-config.service";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { startedModeOutput } from "../workflows/workflow-engine";
import { profileOfSpec, programCatalog } from "./ai-program-profiles";

/** An organization's own path for a built-in CLI, and nothing else of its own: no mode, no screen. */
function override(id: string, extra: Partial<AiProgramSpec> = {}): AiProgramSpec {
  return { id, label: `${id} (work)`, command: `/opt/${id}/bin/${id}`, modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: true, ...extra };
}

const askFirst = (id: string): readonly string[] | undefined =>
  AI_PROFILES.find((profile) => profile.id === id)?.launch?.permission?.find((entry) => entry.mode === "default")?.args;

describe("[TC-PDAUTO-297] an override of a built-in CLI still starts Ask first with the CLI's flag", () => {
  it("[TC-PDAUTO-297] sends the built-in's Ask first arguments for its own path, as the agent will read them", () => {
    const profile = profileOfSpec(override("claude"));
    const entry = profile.launch?.permission?.find((item) => item.mode === "default");
    expect(entry?.args).toEqual(["--permission-mode", "default"]);
    // The row that shows the CLI came up in that mode goes with it while the built-in's screen is kept.
    expect(entry?.shown).toBe(AI_PROFILES.find((item) => item.id === "claude")?.launch?.permission?.find((item) => item.mode === "default")?.shown);
    for (const id of ["codex", "gemini"]) {
      expect(askFirst(id)?.length ?? 0).toBeGreaterThan(0);
      expect(profileOfSpec(override(id)).launch?.permission?.find((item) => item.mode === "default")?.args).toEqual([...(askFirst(id) ?? [])]);
    }
    // opencode has no such flag, and a program of the organization's own has no built-in to take it from.
    expect(profileOfSpec(override("opencode")).launch?.permission ?? []).toEqual([]);
    expect(profileOfSpec(override("aider", { readyPattern: "^> " })).launch?.permission ?? []).toEqual([]);
    // The frame the server sends parses, flag and all.
    const config = agentConfigSchema.parse(buildAgentConfig(FLEET_SETTING_DEFAULTS, [], [], undefined, [profileOfSpec(override("claude"))]));
    expect(config.aiProfiles[0]?.launch?.permission?.find((item) => item.mode === "default")?.args).toEqual(["--permission-mode", "default"]);
  });

  it("[TC-PDAUTO-297] keeps the flag with screen rules of its own, without the built-in's row", () => {
    const entry = profileOfSpec(override("claude", { readyPattern: "^> " })).launch?.permission?.find((item) => item.mode === "default");
    expect(entry).toEqual({ mode: "default", args: ["--permission-mode", "default"] });
  });

  it("[TC-PDAUTO-297] the editor offers the override and takes an Ask first start for it, and the run says the mode it came up in", () => {
    const catalog = programCatalog([override("claude", { bypassArgs: ["--dangerously-skip-permissions"] })]);
    expect(catalog[0]).toMatchObject({ id: "claude", source: "override", startable: true, detects: true, permissions: ["bypass"] });
    const start = (permissionMode: string) => ({ nodes: [{ id: "launch", type: "agent.start", config: { program: "claude", permissionMode }, position: { x: 0, y: 0 } }] });
    expect(agentStartIssues(start("default"), catalog)).toEqual([]);
    expect(agentStartIssues(start("bypass"), catalog)).toEqual([]);
    // The agent reads the mode off the screen by the row the override carries; the run's output names it.
    expect(startedModeOutput("default", { state: "idle", permissionMode: "default" })).toEqual({ permissionModeShown: "default" });
  });
});
