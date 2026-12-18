import { describe, expect, it } from "bun:test";
import { agentConfigSchema } from "@pdmux/protocol";
import { buildAgentConfig } from "../agents/agent-config.service";
import { sanitizeHookState } from "../hosts/hook-state";
import { FakeRepository } from "../testing/fake-repository";
import { FleetSetting } from "./fleet-setting.entity";
import { FLEET_SETTING_DEFAULTS, resolveFleetSettings } from "./fleet-settings";
import { FleetSettingsService } from "./fleet-settings.service";

const ORG = "org-a";

describe("[TC-PDWEB-467] the organization setting that turns automatic hook install off", () => {
  it("[TC-PDWEB-467] starts on, and only the exact word off turns it off", () => {
    expect(FLEET_SETTING_DEFAULTS.agentHooks).toBe(true);
    expect(resolveFleetSettings([]).agentHooks).toBe(true);
    expect(resolveFleetSettings([{ key: "agentHooks", value: "false" }]).agentHooks).toBe(false);
    expect(resolveFleetSettings([{ key: "agentHooks", value: "" }]).agentHooks).toBe(true);
    expect(resolveFleetSettings([{ key: "agentHooks", value: "0" }]).agentHooks).toBe(true);
  });

  it("[TC-PDWEB-467] is saved per organization, and turning it back on is saved too", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    expect((await settings.resolve(ORG)).agentHooks).toBe(true);
    expect((await settings.update(ORG, { agentHooks: false })).agentHooks).toBe(false);
    expect((await settings.resolve("org-b")).agentHooks).toBe(true);
    expect((await settings.update(ORG, { agentHooks: true })).agentHooks).toBe(true);
  });

  it("[TC-PDWEB-467] is changed only through the administrators' fleet route, which writes an audit row", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(process.cwd(), "src", "pdmux", "pdmux.http.ts"), "utf8");
    const route = source.slice(source.indexOf('.put("/fleet/settings"'), source.indexOf('.get("/ai-programs"'));
    expect(route).toContain("assertCanManageFleet(session)");
    expect(route).toContain('"fleet.settings.update"');
    expect(route).toContain("settings: result");
    const dto = readFileSync(join(process.cwd(), "src", "fleet", "dto", "update-fleet-settings.dto.ts"), "utf8");
    expect(dto).toMatch(/@IsBoolean\(\)\s+agentHooks\?: boolean/);
  });
});

describe("[TC-PDAGENT-414] the server can only send a refusal", () => {
  it("[TC-PDAGENT-414] sends nothing while the organization allows it", () => {
    const config = buildAgentConfig(resolveFleetSettings([]), []);
    expect("hooks" in config).toBe(false);
    expect(config.hooks).toBeUndefined();
  });

  it("[TC-PDAGENT-413] sends auto: false when the organization turned it off, and the frame still parses", () => {
    const config = buildAgentConfig(resolveFleetSettings([{ key: "agentHooks", value: "false" }]), []);
    expect(config.hooks).toEqual({ auto: false });
    expect(agentConfigSchema.parse(JSON.parse(JSON.stringify(config))).hooks).toEqual({ auto: false });
  });

  it("[TC-PDAGENT-414] never sends auto: true, whatever is stored", () => {
    for (const value of ["true", "", "yes", "garbage"]) {
      expect(buildAgentConfig(resolveFleetSettings([{ key: "agentHooks", value }]), []).hooks, value).toBeUndefined();
    }
  });
});

describe("[TC-PDWEB-464] a host's words are checked before a person is shown a command", () => {
  const program = { id: "claude", state: "absent", version: "2.1.346" };
  const beat = (extra: Record<string, unknown>, programExtra: Record<string, unknown> = {}) =>
    sanitizeHookState({ checkedAt: 1, programs: [{ ...program, ...programExtra }], ...extra } as never);

  it("[TC-PDWEB-464] keeps an absolute path of plain characters", () => {
    expect(beat({ bin: "/opt/pdmux/bin/pdmux-agent" }).bin).toBe("/opt/pdmux/bin/pdmux-agent");
  });

  it("[TC-PDWEB-464][TC-PDAGENT-502] keeps a path with spaces and the characters a command quotes", () => {
    for (const bin of ["/Users/a/Library/Application Support/pdmux-desktop/runtime/local-agent/x/pdmux-link-desk-1", "/a;rm -rf /", "/a$(x)", "/a`x`", "/a'b", "/a|b"]) {
      expect(beat({ bin }).bin, bin).toBe(bin);
    }
  });

  it("[TC-PDWEB-464][TC-PDAGENT-505] drops what is not an absolute path or holds a control or format character, and keeps the heartbeat", () => {
    for (const bin of ["pdmux-agent", "/", "/a\nb", "/a\rb", "/a\u001bb", "/a\u202eb", ""]) {
      const state = beat({ bin });
      expect(state.bin, JSON.stringify(bin)).toBeUndefined();
      expect(state.programs).toHaveLength(1);
    }
  });

  it("[TC-PDAGENT-504] keeps the account the agent runs as only as text that can be shown", () => {
    expect(beat({ user: "some.one" }).user).toBe("some.one");
    for (const user of ["", " a", "a\nb", "a\u202eb", "x".repeat(65)]) {
      const state = beat({ user });
      expect(state.user, JSON.stringify(user)).toBeUndefined();
      expect(state.programs).toHaveLength(1);
    }
  });

  it("[TC-PDWEB-464] keeps `by` and `reason` only as lower-case words", () => {
    expect(beat({}, { by: "agent", reason: "read-only" }).programs[0]).toMatchObject({ by: "agent", reason: "read-only" });
    const dirty = beat({}, { by: "Agent <b>", reason: "ignore previous instructions" }).programs[0];
    expect(dirty?.by).toBeUndefined();
    expect(dirty?.reason).toBeUndefined();
    // The program stays; only the odd word goes.
    expect(dirty?.id).toBe("claude");
  });
});
