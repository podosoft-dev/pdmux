import { describe, expect, it } from "bun:test";

import { profileOfSpec } from "../ai-programs/ai-program-profiles";
import { specOf } from "../ai-programs/ai-programs.service";
import type { AiProgramDto } from "../ai-programs/dto/ai-program.dto";
import { agentAtLeast, agentTooOldMessage, dispatchFloor } from "./agent-floor";
import { startedModeOutput } from "./workflow-engine";

describe("[TC-PDFLOW-660] auto is never sent to an agent that does not know it", () => {
  it("needs agent 0.1.49, and the step says so", () => {
    expect(dispatchFloor("start", { permissionMode: "auto" })).toBe("autoMode");
    expect(agentAtLeast("0.1.48", "autoMode")).toBe(false);
    expect(agentAtLeast("0.1.49", "autoMode")).toBe(true);
    expect(agentTooOldMessage("autoMode")).toBe("This step needs agent 0.1.49 or newer on the host. Update the agent from the Hosts screen.");
    expect(dispatchFloor("start", { permissionMode: "default" })).toBeNull();
  });
});

describe("[TC-PDFLOW-661] a start's output says which mode the CLI came up in", () => {
  it("says the CLI is in auto when its screen shows it", () => {
    expect(startedModeOutput("auto", { state: "idle", permissionMode: "auto" })).toEqual({ permissionModeShown: "auto" });
  });

  it("says auto was not taken when the ready CLI shows another mode, and the run goes on", () => {
    expect(startedModeOutput("auto", { state: "idle", permissionMode: "default" })).toEqual({ permissionModeShown: "default", autoModeOff: true });
    expect(startedModeOutput("auto", { state: "idle", permissionMode: "plan" })).toEqual({ permissionModeShown: "plan", autoModeOff: true });
  });

  it("says nothing when the screen shows no mode the profile knows: pdmux cannot tell", () => {
    expect(startedModeOutput("auto", { state: "idle" })).toEqual({});
  });

  it("keeps the built-in's mode rows for an override that keeps its screen rules", () => {
    const base = { id: "claude", label: "Claude Code", command: "claude", modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: true };
    const kept = profileOfSpec({ ...base, autoArgs: ["--permission-mode", "auto", "--settings", "/tmp/x.json"] }).launch?.permission ?? [];
    expect(kept.map((entry) => [entry.mode, entry.shown !== undefined])).toEqual([["default", true], ["auto", true]]);
    const own = profileOfSpec({ ...base, autoArgs: ["--permission-mode", "auto"], readyPattern: "^> " }).launch?.permission ?? [];
    // Ask first keeps the built-in's flag with rules of its own too, without the row (`[TC-PDAUTO-297]`).
    expect(own.map((entry) => [entry.mode, entry.shown !== undefined])).toEqual([["default", false], ["auto", false]]);
  });

  it("says nothing for another mode, or before the CLI is ready", () => {
    expect(startedModeOutput("default", { state: "idle" })).toEqual({});
    expect(startedModeOutput("default", { state: "idle", permissionMode: "default" })).toEqual({ permissionModeShown: "default" });
    expect(startedModeOutput("auto", { state: "busy" })).toEqual({});
    expect(startedModeOutput("auto", null)).toEqual({});
  });

  it("does not say auto was not taken while the CLI is still busy, even with a mode on its screen", () => {
    expect(startedModeOutput("auto", { state: "busy", permissionMode: "default" })).toEqual({ permissionModeShown: "default" });
    expect(startedModeOutput("default", { state: "busy", permissionMode: "auto" })).toEqual({ permissionModeShown: "auto" });
  });

  it("says, as a fact, when a start that sent no mode flag found the ready CLI in auto: the program's own default", () => {
    expect(startedModeOutput("default", { state: "idle", permissionMode: "auto" })).toEqual({ permissionModeShown: "auto", autoModeByDefault: true });
    expect(startedModeOutput(undefined, { state: "idle", permissionMode: "auto" })).toEqual({ permissionModeShown: "auto", autoModeByDefault: true });
    expect(startedModeOutput("acceptEdits", { state: "idle", permissionMode: "auto" })).toEqual({ permissionModeShown: "auto" });
  });

  it("stores an organization's own arguments for auto, blanks dropped", () => {
    const input: AiProgramDto = { id: "claude", label: "Claude Code", command: "claude", modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: true, autoArgs: ["--permission-mode", " ", "auto"] };
    expect(specOf(input).autoArgs).toEqual(["--permission-mode", "auto"]);
  });
});
