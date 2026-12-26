import { describe, expect, it } from "vitest";
import { auditActionLabel } from "#lib/admin/audit-actions.js";
import { LOCALES, loadMessages, type Locale } from "#lib/i18n/messages.js";

const ACTIONS = ["note.send", "note.mute", "note.accept", "note.nudge", "note.wake", "note.wake.enable", "note.wake.disable"];

async function namesIn(locale: Locale): Promise<string[]> {
  const { auditActions } = await loadMessages(locale);
  return ACTIONS.map((action) => auditActionLabel(action, auditActions));
}

describe("the audit page's names for what is done with a session's notes", () => {
  it.each(LOCALES)("[TC-PDCOORD-198] %s: every action people and pdmux take has a name of its own", async (locale) => {
    const names = await namesIn(locale);
    for (const [at, name] of names.entries()) expect(name).not.toBe(ACTIONS[at]);
    expect(new Set(names).size).toBe(ACTIONS.length);
    if (locale === "en") return;
    // A label that is missing here is said in English, which is a name too.
    const english = await namesIn("en");
    for (const [at, name] of names.entries()) expect(name, ACTIONS[at]).not.toBe(english[at]);
  });

  it.each(LOCALES)("[TC-PDCOORD-352] %s: a chat message taken back through a key has a name of its own", async (locale) => {
    const action = "conversation.outgoing.remove";
    const { auditActions } = await loadMessages(locale);
    const name = auditActionLabel(action, auditActions);
    expect(name).not.toBe(action);
    if (locale !== "en") expect(name).not.toBe(auditActionLabel(action, (await loadMessages("en")).auditActions));
  });
});
