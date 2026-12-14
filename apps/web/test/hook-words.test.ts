import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hookCommand, hookRows, hookStateWord, hostHookChip } from "../src/lib/hosts/hook-words.js";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import type { Messages } from "../src/lib/i18n/messages.js";

/** A raw state string compared or printed, or the state-word catalogue read directly. */
function stateWordsOutsideHookWords(source: string): string[] {
  const found: string[] = [];
  for (const line of source.split("\n")) {
    if (/dash\.hooks\.state/.test(line)) found.push(line.trim());
    else if (/["'`](installed|partial|absent)["'`]/.test(line) && /(kind|state)\b/.test(line) && /[!=]==?|\?|case\b/.test(line)) found.push(line.trim());
  }
  return found;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(svelte|ts)$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name) ? [path] : [];
  });
}

const t = en as unknown as Messages;
const tKo = ko as unknown as Messages;

const connected = { enabled: true, online: true, lastSeenAt: "2026-12-12T11:59:00Z" };
const state = (programs: unknown[]) => ({ checkedAt: 1, programs }) as never;
const claude = { id: "claude", state: "partial", found: 8, expected: 10, version: "2.1.346" };

describe("[TC-PDWEB-167] one function chooses the word for a hook state", () => {
  it("[TC-PDWEB-167] says the four states in plain words, in English and in Korean", () => {
    expect(["installed", "partial", "absent", "unknown"].map((kind) => hookStateWord(kind as never, t))).toEqual(["Installed", "Incomplete", "Not installed", "Unknown"]);
    expect(["installed", "partial", "absent", "unknown"].map((kind) => hookStateWord(kind as never, tKo))).toEqual([ko.dash.hooks.state.installed, ko.dash.hooks.state.partial, ko.dash.hooks.state.absent, ko.dash.hooks.state.unknown]);
    // Korean in plain words: nothing joined with a middle dot.
    expect(JSON.stringify(ko.dash.hooks)).not.toContain("·");
  });

  it("[TC-PDWEB-167] shows a program's word, events and version on the host screen, and the command only when something is behind", () => {
    const rows = hookRows({ hookState: state([claude, { id: "codex", state: "installed", found: 8, expected: 8, version: "0.175.0" }]), aiPrograms: null }, t);
    expect(rows?.map((row) => [row.name, row.word, row.events, row.version, row.behind])).toEqual([
      ["Claude", "Incomplete", "8 of 10 events", "2.1.346", true],
      ["Codex", "Installed", "8 of 8 events", "0.175.0", false],
    ]);
    expect(hookCommand(rows)).toBe("pdmux-agent hooks install");
    expect(hookCommand(hookRows({ hookState: state([{ id: "codex", state: "installed", version: "0.175.0" }]), aiPrograms: null }, t))).toBeNull();
    // No CLI on the host: its absent hooks are a fact, not a task.
    const none = hookRows({ hookState: state([{ id: "codex", state: "absent", found: 0, expected: 8 }]), aiPrograms: { checkedAt: 1, programs: [] } }, t);
    expect(none?.[0]).toMatchObject({ word: "Not installed", noCli: true, behind: false });
    expect(hookCommand(none)).toBeNull();
  });

  it("[TC-PDWEB-167] reads an agent that never said as unknown, not as absent", () => {
    expect(hookRows({ hookState: null, aiPrograms: null }, t)).toBeNull();
    expect(hookRows({ aiPrograms: null }, t)).toBeNull();
  });

  it("[TC-PDWEB-167] is the only place that writes a state word: no screen or module reads the state strings itself", () => {
    // The scanner, shown on the ways a component could say a state itself.
    for (const bad of [
      "{#if row.kind === 'partial'}",
      'if (program.state === "absent") return x;',
      "<span>{i18n.t.dash.hooks.state[row.kind]}</span>",
      "const word = hook.kind == `installed` ? a : b;",
      "{row.kind !== 'installed' ? 'x' : ''}",
    ]) expect(stateWordsOutsideHookWords(bad), bad).not.toEqual([]);
    expect(stateWordsOutsideHookWords("{hookStateWord(row.kind, i18n.t)}")).toEqual([]);

    // Every app file that touches the hook state, but hook-words.ts and the type.
    const touching = sourceFiles(new URL("../src/", import.meta.url).pathname).filter((file) => {
      if (/hook-words\.ts$/.test(file) || /dashboard\/types\.ts$/.test(file)) return false;
      return /hookState|hookReadings|HookReading|HookKind|hookKind|hookRows|hostHookChip|dash\.hooks/.test(readFileSync(file, "utf8"));
    });
    expect(touching.length).toBeGreaterThanOrEqual(4);
    for (const file of touching) expect(stateWordsOutsideHookWords(readFileSync(file, "utf8")), file).toEqual([]);
  });
});

describe("[TC-PDWEB-172] the home row's chip keeps out of the host name's room on a phone", () => {
  it("[TC-PDWEB-172] draws the chip after the link only off a phone, and in the second line on a phone", () => {
    const source = readFileSync(new URL("../src/lib/dashboard/overview/home-hosts.svelte", import.meta.url), "utf8");
    expect(source).toContain("{#if hooks && !phone}");
    expect(source).toMatch(/\{#if phone && \(failed \|\| issue \|\| hooks\)\}[\s\S]*HostHooksChip[\s\S]*<\/span>\s*\{\/if\}\s*<\/span>/);
  });
});

describe("[TC-PDWEB-168] the chip is for a connected host that is behind, and nothing else", () => {
  it("[TC-PDWEB-168] names partial or absent hooks for a CLI that is on a connected host", () => {
    const chip = hostHookChip({ ...connected, hookState: state([claude]), aiPrograms: null }, t);
    expect(chip?.word).toBe("Hooks: Incomplete");
    expect(chip?.sentence).toBe("Claude: Incomplete (8 of 10 events). Run pdmux-agent hooks install on this host.");
    const absent = hostHookChip({ ...connected, hookState: state([{ id: "codex", state: "absent", found: 0, expected: 8, version: "0.175.0" }]), aiPrograms: null }, t);
    expect(absent?.word).toBe("Hooks: Not installed");
    expect(hostHookChip({ ...connected, hookState: state([claude]), aiPrograms: null }, tKo)?.word).toBe(`${ko.dash.hooks.chip.split(":")[0]}: ${ko.dash.hooks.state.partial}`);
  });

  it("[TC-PDWEB-168] says one word for the worst program and lists every program behind in the sentence", () => {
    const chip = hostHookChip({ ...connected, hookState: state([claude, { id: "codex", state: "absent", found: 0, expected: 8, version: "0.175.0" }]), aiPrograms: null }, t);
    expect(chip?.word).toBe("Hooks: Not installed");
    // Absent is named first whatever order the agent reported the programs in.
    const reversed = hostHookChip({ ...connected, hookState: state([{ id: "codex", state: "absent", found: 0, expected: 8, version: "0.175.0" }, claude]), aiPrograms: null }, t);
    expect(reversed?.word).toBe("Hooks: Not installed");
    expect(chip?.sentence).toContain("Claude: Incomplete (8 of 10 events), Codex: Not installed (0 of 8 events)");
  });

  it("[TC-PDWEB-168] draws nothing for installed, unknown, never reported or no CLI", () => {
    expect(hostHookChip({ ...connected, hookState: state([{ ...claude, state: "installed", found: 10 }]), aiPrograms: null }, t)).toBeNull();
    expect(hostHookChip({ ...connected, hookState: state([{ ...claude, state: "unknown" }]), aiPrograms: null }, t)).toBeNull();
    expect(hostHookChip({ ...connected, hookState: null, aiPrograms: null }, t)).toBeNull();
    expect(hostHookChip({ ...connected, hookState: state([{ id: "codex", state: "absent", found: 0, expected: 8 }]), aiPrograms: { checkedAt: 1, programs: [] } }, t)).toBeNull();
  });

  it("[TC-PDWEB-168] draws nothing for a host that never connected, is disabled or is away", () => {
    const behind = state([claude]);
    expect(hostHookChip({ ...connected, lastSeenAt: null, online: false, hookState: behind, aiPrograms: null }, t)).toBeNull();
    expect(hostHookChip({ ...connected, enabled: false, hookState: behind, aiPrograms: null }, t)).toBeNull();
    expect(hostHookChip({ ...connected, online: false, hookState: behind, aiPrograms: null }, t)).toBeNull();
  });
});
