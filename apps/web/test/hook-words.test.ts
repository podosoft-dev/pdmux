import { readdirSync, readFileSync } from "node:fs";
import { HOOK_FINDER } from "@pdmux/core";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hookRows, hookStateWord, hostHookChip } from "../src/lib/hosts/hook-words.js";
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

const connected = { id: "h1", enabled: true, online: true, lastSeenAt: "2026-12-12T11:59:00Z" };
const state = (programs: unknown[]) => ({ checkedAt: 1, bin: "/opt/pdmux/bin/pdmux-agent", programs }) as never;
const claude = { id: "claude", state: "partial", found: 8, expected: 10, version: "2.1.346", reason: "edited" };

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
    expect(rows?.map((row) => row.command)).toEqual(["/opt/pdmux/bin/pdmux-agent hooks install", null]);
    // No CLI on the host: its absent hooks are a fact, not a task.
    const none = hookRows({ hookState: state([{ id: "codex", state: "absent", found: 0, expected: 8 }]), aiPrograms: { checkedAt: 1, programs: [] } }, t);
    expect(none?.[0]).toMatchObject({ word: "Not installed", noCli: true, behind: false, sentence: "", command: null, needsPerson: false });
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
  it("[TC-PDWEB-172] on a phone puts the chip on the second line, outside the name's stretched link", () => {
    const source = readFileSync(new URL("../src/lib/dashboard/overview/home-hosts.svelte", import.meta.url), "utf8");
    // The chip is a link, and a link inside the row's link is not allowed. Beside the row's link it took the
    // host name's room (52px of a 320px screen). So on a phone the row is not a link: its name's link is
    // stretched over the row, and the chip follows that link on the second line.
    expect(source).toContain('this={phone ? "div" : "a"}');
    const nameLink = source.indexOf("data-pdmux-row-link>");
    expect(nameLink).toBeGreaterThan(0);
    expect(source.slice(source.lastIndexOf("<a", nameLink), nameLink)).toContain("after:absolute after:inset-0");
    const chip = source.indexOf("<HostHooksChip");
    expect(chip).toBeGreaterThan(source.indexOf("</a>", nameLink));
    expect(source.slice(source.lastIndexOf("{#if phone", chip), chip)).toMatch(/\{#if phone && \([^)]*hooks[^)]*\)\}/);
    // On a PC the chip stays after the row's link.
    expect(source).toContain("{#if hooks && !phone}");
  });

  it("[TC-PDWEB-172] keeps the chip above a stretched row link", () => {
    const source = readFileSync(new URL("../src/lib/dashboard/components/host-hooks-chip.svelte", import.meta.url), "utf8");
    expect(source).toMatch(/<a[^>]*class="[^"]*\brelative\b/);
  });
});

describe("[TC-PDWEB-168] the chip is for a connected host that is behind, and nothing else", () => {
  it("[TC-PDWEB-168] names partial or absent hooks for a CLI that is on a connected host", () => {
    const chip = hostHookChip({ ...connected, hookState: state([claude]), aiPrograms: null }, t);
    expect(chip?.word).toBe("Hooks: Incomplete");
    expect(chip?.sentence).toBe("Claude: Incomplete (8 of 10 events). Open the host to see what to do.");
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

const OLD_AGENT = { id: "h1", ...connected, agentVersion: "0.1.50" };
const BIN = "/opt/pdmux/bin/pdmux-agent";
const newState = (programs: unknown[], bin: unknown = BIN) => ({ checkedAt: 1, bin, programs }) as never;

describe("[TC-PDWEB-463] the card explains what hooks are behind its title, and per state one sentence and at most one command", () => {
  it("[TC-PDWEB-463] says what hooks are, and what is missing without them, behind the circled i of the title", () => {
    expect(t.dash.hooks.hint).toContain("Hooks are small scripts a coding CLI runs when its turn ends or it waits for an answer; without them the agent guesses that from the screen, which can be late or wrong.");
    expect(tKo.dash.hooks.hint).toBe(ko.dash.hooks.hint);
    expect(ko.dash.hooks.hint).not.toBe(en.dash.hooks.hint);
    const source = readFileSync(new URL("../src/lib/dashboard/components/host-hooks-card.svelte", import.meta.url), "utf8");
    // Beside the card's title, so it is there before the rows and whatever the host reported.
    const title = source.slice(source.indexOf("<Card.Title"), source.indexOf("</Card.Title>"));
    expect(title).toContain("<InfoHint label={i18n.t.dash.hooks.title} text={i18n.t.dash.hooks.hint} />");
  });

  it("[TC-PDWEB-463] has a sentence in each language for every state the core can choose, none of them with a leftover brace", () => {
    for (const messages of [t, tKo]) {
      for (const [id, text] of Object.entries(messages.dash.hooks.note)) {
        expect(text, id).not.toBe("");
        expect(text.replace(/\{(program|date|version|minimum)\}/g, ""), id).not.toMatch(/[{}]/);
      }
    }
    expect(Object.keys(ko.dash.hooks.note).sort()).toEqual(Object.keys(en.dash.hooks.note).sort());
  });

  it("[TC-PDWEB-463] a CLI that is too old is named with the version it needs and its own command, in both languages", () => {
    const old = [{ id: "claude", state: "absent", reason: "old-cli", version: "2.1.90" }, { id: "opencode", state: "absent", reason: "old-cli", version: "1.17.2" }];
    for (const messages of [t, tKo]) {
      const rows = hookRows({ agentVersion: "0.1.51", hookState: newState(old), aiPrograms: null }, messages);
      expect(rows?.map((row) => row.command)).toEqual(["claude update", "opencode upgrade"]);
      for (const [index, words] of [["Claude", "2.1.157", "2.1.90"], ["opencode", "1.18.29", "1.17.2"]].entries()) {
        for (const word of words) expect(rows?.[index]?.sentence).toContain(word);
      }
    }
  });

  it("[TC-PDWEB-463] shows the agent's install with its date and the way to remove it", () => {
    const rows = hookRows({ agentVersion: "0.1.51", hookState: newState([{ id: "claude", state: "installed", by: "agent", at: 1_785_000_000, version: "2.1.346" }]), aiPrograms: null }, t);
    expect(rows?.[0]?.sentence).toContain("The agent installed them on ");
    expect(rows?.[0]?.command).toBe(`${BIN} hooks uninstall`);
    expect(rows?.[0]?.noSignal).toContain("/reload-plugins");
  });

  it("[TC-PDWEB-463] a reason this version does not know is the general sentence, and is never printed", () => {
    const rows = hookRows({ agentVersion: "0.1.51", hookState: newState([{ id: "claude", state: "absent", reason: "from-the-future", version: "2.1.346" }]), aiPrograms: null }, t);
    expect(rows?.[0]?.sentence).toBe(t.dash.hooks.note.other);
    expect(JSON.stringify(rows)).not.toContain("from-the-future");
  });

  it("[TC-PDWEB-463] an agent older than 0.1.51 is told that updating installs them", () => {
    const rows = hookRows({ agentVersion: "0.1.50", hookState: state([{ id: "claude", state: "absent", version: "2.1.346" }].map((p) => ({ ...p }))), aiPrograms: null }, t);
    expect(rows?.[0]).toMatchObject({ command: null, sentence: "Update the agent to 0.1.51 or newer and it installs them by itself." });
    expect(hookRows({ agentVersion: "0.1.50", hookState: { checkedAt: 1, programs: [{ id: "claude", state: "absent", version: "2.1.346" }] } as never, aiPrograms: null }, tKo)?.[0]?.sentence).toBe(ko.dash.hooks.note["old-agent"].replace("{minimum}", "0.1.51"));
  });

  it("[TC-PDWEB-463][TC-PDAGENT-505] quotes a path a shell would read more of, and puts no path that cannot be quoted", () => {
    const row = (bin: string) => hookRows({ agentVersion: "0.1.51", os: "linux", hookState: newState([{ id: "claude", state: "absent", reason: "edited", version: "1" }], bin), aiPrograms: null }, t)?.[0]?.command;
    expect(row("/tmp/a b;rm -rf /")).toBe("'/tmp/a b;rm -rf /' hooks install");
    expect(row("/tmp/a\nb")).toBe(`${HOOK_FINDER} hooks install`);
  });
});

describe("the hook card's command runs as is, as the agent's account", () => {
  const DESKTOP = "/Users/someone/Library/Application Support/pdmux-desktop/runtime/local-agent/abc/pdmux-link-desk-0123";
  const codex = [{ id: "codex", state: "absent", reason: "needs-trust", version: "0.1" }];
  const rows = (hookState: unknown, os: string | null, words: Messages = t) => hookRows({ agentVersion: "0.1.52", os, hookState: hookState as never, aiPrograms: null }, words);

  it("[TC-PDAGENT-502] the desktop app's agent path is one quoted command", () => {
    expect(rows(newState(codex, DESKTOP), "darwin")?.[0]?.command).toBe(`'${DESKTOP}' hooks install --provider codex`);
  });

  it("[TC-PDAGENT-503] an agent that does not say its path gets the line that finds it, never the bare name", () => {
    for (const os of ["darwin", "linux", null]) {
      const command = rows({ checkedAt: 1, programs: codex }, os)?.[0]?.command;
      expect(command).toBe(`${HOOK_FINDER} hooks install --provider codex`);
      expect(command?.startsWith("pdmux-agent")).toBe(false);
    }
  });

  it("[TC-PDAGENT-504] says which account runs it, without sudo, in both languages", () => {
    const named = { checkedAt: 1, bin: DESKTOP, user: "someone", programs: codex };
    expect(rows(named, "darwin")?.[0]?.runAs).toBe("Run it on this host as someone, without sudo.");
    expect(rows(named, "darwin", tKo)?.[0]?.runAs).toBe(ko.dash.hooks.runAs.replace("{account}", "someone"));
    expect(rows({ ...named, user: undefined }, "darwin")?.[0]?.runAs).toBe("Run it on this host as the same account as the agent, without sudo.");
    expect(rows({ ...named, user: "a\u202eb" }, "darwin", tKo)?.[0]?.runAs).toBe(ko.dash.hooks.runAsAgent);
    // No command, no sentence about running one.
    expect(rows({ ...named, programs: [{ id: "claude", state: "installed", version: "2.1.346", by: "person" }] }, "darwin")?.[0]).toMatchObject({ command: null, runAs: null });
  });
});

describe("[TC-PDWEB-464] the command is the full path of the file the service runs, and a tap copies it", () => {
  it("[TC-PDWEB-464] writes the path the agent reported, long ones included", () => {
    const long = `/home/${"deploy-user-with-a-long-name/".repeat(5)}.local/bin/pdmux-agent`;
    const rows = hookRows({ agentVersion: "0.1.51", hookState: newState([{ id: "claude", state: "absent", reason: "removed", version: "2.1.346" }], long), aiPrograms: null }, t);
    expect(rows?.[0]?.command).toBe(`${long} hooks install`);
  });

  it("[TC-PDWEB-464] copies through writeClipboard, with a control a thumb can hit", () => {
    const source = readFileSync(new URL("../src/lib/dashboard/components/host-hooks-card.svelte", import.meta.url), "utf8");
    expect(source).toContain("writeClipboard(command)");
    expect(source).toContain("pointer-coarse:size-11");
    expect(source).toContain("wrap-anywhere");
  });
});

describe("[TC-PDWEB-465] Codex needs a person: the command and the item to choose", () => {
  it("[TC-PDWEB-465] gives the provider command and the item to pick, in both languages", () => {
    const rows = hookRows({ agentVersion: "0.1.51", hookState: newState([{ id: "codex", state: "absent", reason: "needs-trust", version: "0.178.0" }]), aiPrograms: null }, t);
    expect(rows?.[0]?.command).toBe(`${BIN} hooks install --provider codex`);
    expect(rows?.[0]?.sentence).toContain("2. Trust all and continue");
    expect(hookRows({ agentVersion: "0.1.51", hookState: newState([{ id: "codex", state: "absent", version: "0.178.0" }]), aiPrograms: null }, tKo)?.[0]?.sentence).toContain("2. Trust all and continue");
  });

  it("[TC-PDWEB-465] says no signal has come when the file is there and no hook ran", () => {
    const rows = hookRows({ agentVersion: "0.1.51", hookState: newState([{ id: "codex", state: "installed", by: "person", version: "0.178.0" }]), aiPrograms: null }, t);
    expect(rows?.[0]?.sentence).toContain("no signal yet");
  });
});

describe("[TC-PDWEB-466] the chip is for a person's task, and leads to the card", () => {
  const chipFor = (program: Record<string, unknown>, host = { ...connected, agentVersion: "0.1.51" }) =>
    hostHookChip({ ...host, hookState: newState([{ id: "claude", version: "2.1.346", ...program }]), aiPrograms: null }, t);

  it("[TC-PDWEB-466] links to the hooks card of that host", () => {
    expect(chipFor({ state: "absent", reason: "edited" })?.href).toBe("/hosts/h1#host-hooks");
    expect(hostHookChip({ ...OLD_AGENT, hookState: state([{ id: "claude", state: "absent", version: "2.1.346" }]), aiPrograms: null }, t)?.href).toBe("/hosts/h1#host-hooks");
  });

  it("[TC-PDWEB-466] is not shown where hooks were turned off or removed on purpose, or are being installed", () => {
    for (const reason of ["off-host", "off-account", "off-org", "removed", "disabled", "hooks-disabled"]) expect(chipFor({ state: "absent", reason }), reason).toBeNull();
    expect(chipFor({ state: "absent" })).toBeNull();
    expect(chipFor({ state: "installed", by: "agent" })).toBeNull();
  });

  it("[TC-PDWEB-466] is shown where a person has something to do", () => {
    for (const reason of ["edited", "symlink", "read-only", "unparseable", "managed", "unsafe", "taken", "old-cli", "failed", "unheard-of"]) expect(chipFor({ state: "absent", reason }), reason).not.toBeNull();
  });

  it("[TC-PDWEB-466] asks for a look, not for an install, where the hooks are there and silent", () => {
    const chip = hostHookChip({ ...connected, agentVersion: "0.1.51", hookState: newState([{ id: "codex", state: "installed", by: "person", version: "0.178.0" }]), aiPrograms: null }, t);
    expect(chip?.word).toBe("Hooks: check");
  });

  it("[TC-PDWEB-466] the chip is a link, and the card is its target", () => {
    const chip = readFileSync(new URL("../src/lib/dashboard/components/host-hooks-chip.svelte", import.meta.url), "utf8");
    const card = readFileSync(new URL("../src/lib/dashboard/components/host-hooks-card.svelte", import.meta.url), "utf8");
    expect(chip).toContain("href={chip.href}");
    expect(card).toContain("id={HOOKS_CARD_ID}");
    expect(card).toContain("scrollIntoView");
  });
});
