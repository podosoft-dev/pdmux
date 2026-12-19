import { afterAll, describe, expect, it } from "bun:test";
import { hasSkipFlag, SKIP_APPROVAL_FLAGS, type AiProgramSpec } from "@pdmux/core";
import { AI_PROFILES } from "@pdmux/protocol";

import { FakeRepository } from "../testing/fake-repository";
import { closeDatabase, ORG, waitFlow, waitHarness } from "../workflows/wait-background.fixture";
import { AiProgram } from "./ai-program.entity";
import { AiProgramsService } from "./ai-programs.service";
import type { AiProgramDto } from "./dto/ai-program.dto";

/** An organization's AI program with a flag that skips approvals under a milder mode's name: not saved, and not started without the permission to bypass. */

afterAll(closeDatabase);

const START = { id: "next", type: "agent.start", config: { program: "claude", permissionMode: "acceptEdits" } };
const stored = (acceptEditsArgs: string[]): AiProgramSpec => ({
  id: "claude", label: "Claude", command: "claude", modelArgs: ["--model", "{}"], effortArgs: [], efforts: [], models: [], acceptEditsArgs, bypassArgs: [], processNames: [], listModels: [], paste: true,
});

describe("a flag that skips approvals in an organization's AI program", () => {
  it("[TC-PDAUTO-443] the flags known are the built-in profiles' own", () => {
    for (const profile of AI_PROFILES) {
      const flags = SKIP_APPROVAL_FLAGS[profile.id] ?? [];
      const modes = profile.launch?.permission ?? [];
      const skips = modes.filter(({ mode }) => mode === "bypass" || mode === "planBypass");
      for (const { mode, args } of skips) expect(hasSkipFlag(args ?? [], flags), `${profile.id} ${mode}`).toBe(true);
      for (const { mode, args } of modes.filter((entry) => !skips.includes(entry))) expect(hasSkipFlag(args ?? [], flags), `${profile.id} ${mode}`).toBe(false);
      // None the profile does not have, but the one other spelling.
      for (const { flag, value } of flags) {
        if (value === "bypassPermissions") continue;
        expect(skips.some(({ args }) => (args ?? []).includes(flag) && (value === undefined || (args ?? []).includes(value))), `${profile.id} ${flag}`).toBe(true);
      }
    }
    expect(Object.keys(SKIP_APPROVAL_FLAGS).every((id) => AI_PROFILES.some((profile) => profile.id === id))).toBe(true);
  });

  it("[TC-PDAUTO-443] a new one and a changed one are refused, naming the place, and nothing is stored", async () => {
    const programs = new AiProgramsService(new FakeRepository<AiProgram>().asRepository());
    const input = (extra: Partial<AiProgramDto>): AiProgramDto => ({ id: "claude", label: "Claude", command: "claude", ...extra }) as AiProgramDto;
    const saved = await programs.create(ORG, input({ bypassArgs: ["--dangerously-skip-permissions"], planArgs: ["--permission-mode", "plan"] }));
    const refused = { code: "AI_PROGRAM_INVALID", details: { problems: [{ field: "planArgs", code: "AI_PROGRAM_ARGS_SKIP_APPROVALS" }] } };
    const wrong = { planArgs: ["--permission-mode=bypassPermissions"] };
    await expect(programs.update(ORG, saved.id, input(wrong))).rejects.toMatchObject(refused);
    await expect(programs.create("org-b", input(wrong))).rejects.toMatchObject({ ...refused, message: expect.stringContaining("planArgs") });
    expect((await programs.specs(ORG)).map((spec) => spec.planArgs)).toEqual([["--permission-mode", "plan"]]);
    expect(await programs.specs("org-b")).toEqual([]);
  });

  it("[TC-PDAUTO-443] one stored already does not start its CLI in a workflow that may not bypass, and does in one that may", async () => {
    const started = async (program: AiProgramSpec, allowBypass: boolean) => {
      const h = await waitHarness({ programs: [program] });
      const step = await h.step(await h.start({ ...waitFlow([START]), allowBypass }), "next");
      return [step?.status, step?.code, h.requests()];
    };
    expect(await started(stored(["--permission-mode", "acceptEdits"]), false)).toEqual(["waiting", null, ["sent"]]);
    // As it was stored before such a flag was refused.
    const skips = stored(["--dangerously-skip-permissions"]);
    expect(await started(skips, false)).toEqual(["failed", "BYPASS_NOT_ALLOWED", []]);
    expect(await started(skips, true)).toEqual(["waiting", null, ["sent"]]);
  });

  it("[TC-PDAUTO-443] in one run's copy, only a fleet administrator sets a step to such a mode", async () => {
    const h = await waitHarness({ programs: [{ ...stored(["--dangerously-skip-permissions"]), planArgs: ["--permission-mode", "plan"] }] });
    const runId = await h.start({ ...waitFlow([{ id: "say", type: "agent.prompt", config: { text: "Look around" } }, { ...START, config: { ...START.config, permissionMode: "plan" } }]), allowBypass: true });
    expect(await h.edit(runId, false, "next", START.config)).toBe("FLEET_ADMIN_REQUIRED");
    expect(await h.edit(runId, false, "next", { ...START.config, permissionMode: "plan", cwd: "~/src" })).toBeNull();
    expect(await h.edit(runId, true, "next", START.config)).toBeNull();
  });
});
