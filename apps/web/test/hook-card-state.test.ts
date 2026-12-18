import { describe, expect, it } from "vitest";
import { hookRows, hookStateWord, hostHookChip } from "../src/lib/hosts/hook-words.js";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import type { Messages } from "../src/lib/i18n/messages.js";

const t = en as unknown as Messages;
const tKo = ko as unknown as Messages;
const BIN = "/opt/pdmux/bin/pdmux-agent";
const connected = { id: "h1", enabled: true, online: true, lastSeenAt: "2026-12-17T11:59:00Z" };
const hookState = (programs: unknown[], bin: string | undefined = BIN) => ({ checkedAt: 1, bin, user: "someone", programs }) as never;
const rows = (programs: unknown[], os: string | null, words: Messages = t, bin?: string) => hookRows({ agentVersion: "0.1.52", os, hookState: hookState(programs, bin ?? BIN), aiPrograms: null }, words);

const codexUnheard = { id: "codex", state: "installed", found: 8, expected: 8, version: "0.178.0", by: "agent", at: 1_780_000_000, seenAt: 1_780_000_100, reason: "no-signal" };
const claudeUnheard = { id: "claude", state: "installed", found: 10, expected: 10, version: "2.1.346", by: "agent", at: 1_780_000_000, seenAt: 1_780_000_100, reason: "no-signal" };

describe("[TC-PDAGENT-498] the card does not call hooks installed when their signals reach no session", () => {
  it("[TC-PDAGENT-498] one word for the state, in both languages, from the one word function", () => {
    expect(hookStateWord("installed", t, true)).toBe("No signal");
    expect(hookStateWord("installed", tKo, true)).toBe(ko.dash.hooks.state.noSignal);
    expect(ko.dash.hooks.state.noSignal).not.toBe(ko.dash.hooks.state.installed);
    // The word is for installed hooks only: missing ones keep their own word.
    expect(hookStateWord("absent", t, true)).toBe("Not installed");
    for (const words of [t, tKo]) {
      const [codex, claude] = rows([codexUnheard, claudeUnheard], "linux", words) ?? [];
      expect(codex?.word).toBe(words.dash.hooks.state.noSignal);
      expect(claude?.word).toBe(words.dash.hooks.state.noSignal);
      expect(codex?.word).not.toBe(words.dash.hooks.state.installed);
    }
  });

  it("[TC-PDAGENT-498] says Codex runs them from one shared process and pdmux reads the screen, with nothing to run", () => {
    const [codex] = rows([codexUnheard], "linux") ?? [];
    expect(codex).toMatchObject({ kind: "installed", command: null, runAs: null, noSignal: null, needsPerson: false });
    expect(codex?.sentence).toContain("one shared background process");
    expect(codex?.sentence).toContain("from the screen");
    const [codexKo] = rows([codexUnheard], "linux", tKo) ?? [];
    expect(codexKo?.sentence).toBe(ko.dash.hooks.note["codex-shared"]);
  });

  it("[TC-PDAGENT-498] another CLI gets the general sentence with its name, and no chip asks anyone to act", () => {
    const [claude] = rows([claudeUnheard], "linux") ?? [];
    expect(claude?.sentence.startsWith("Claude runs the hooks")).toBe(true);
    expect(claude?.command).toBeNull();
    expect(hostHookChip({ ...connected, agentVersion: "0.1.52", os: "linux", hookState: hookState([codexUnheard, claudeUnheard]), aiPrograms: null }, t)).toBeNull();
  });
});

describe("[TC-PDAGENT-500] the card is back to installed once a hook reaches a session", () => {
  it("[TC-PDAGENT-500] the same report without the reason reads installed, with the usual sentence and command", () => {
    const [codex, claude] = rows([{ ...codexUnheard, reason: undefined }, { ...claudeUnheard, reason: undefined }], "linux") ?? [];
    expect(codex?.word).toBe("Installed");
    expect(claude).toMatchObject({ word: "Installed", command: `${BIN} hooks uninstall` });
    expect(claude?.sentence).not.toContain("reach no session");
  });
});

describe("[TC-PDAGENT-503] a Windows host gets no command, and one sentence that says so", () => {
  const behind = [
    { id: "codex", state: "absent", version: "0.178.0", reason: "needs-trust" },
    { id: "claude", state: "absent", version: "2.1.346" },
  ];

  it("[TC-PDAGENT-503] with the path unknown, or a Windows path, the card shows no command line and no account line", () => {
    for (const bin of [undefined, "C:\\Users\\someone\\AppData\\Local\\pdmux\\pdmux-agent.exe"]) {
      for (const words of [t, tKo]) {
        const found = hookRows({ agentVersion: "0.1.52", os: "windows", hookState: { checkedAt: 1, bin, programs: behind } as never, aiPrograms: null }, words) ?? [];
        expect(found).toHaveLength(2);
        for (const row of found) {
          expect(row).toMatchObject({ command: null, runAs: null, needsPerson: false, sentence: words.dash.hooks.note.windows });
        }
      }
    }
    expect(t.dash.hooks.note.windows).toContain("no command");
  });

  it("[TC-PDAGENT-503] no chip sends a person to a command that does not exist", () => {
    expect(hostHookChip({ ...connected, agentVersion: "0.1.52", os: "windows", hookState: { checkedAt: 1, programs: behind } as never, aiPrograms: null }, t)).toBeNull();
  });
});
