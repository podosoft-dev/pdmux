import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hookNoteView } from "../src/lib/workflows/hook-note.js";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";

const note = {
  program: "claude",
  state: "partial" as const,
  found: 9,
  expected: 11,
  missing: ["StopFailure", "Interrupt"],
  fallbacks: [
    { code: "boxBack" as const, seconds: 3 },
    { code: "idleNotice" as const, seconds: 60 },
  ],
  hostId: "host-1",
};

describe("[TC-PDTEAM-183] a shared reader's hook note", () => {
  it("[TC-PDTEAM-183] keeps the sentence but links no host when the run read carries no host id", () => {
    const { hostId: _hostId, ...shared } = note;
    const view = hookNoteView(shared, en.workflows.runView.hookNote);
    expect(view?.text).toContain("Claude on this host has 9 of 11 hooks.");
    expect(view?.hostHref).toBeNull();
  });
});

describe("[TC-PDWEB-354] a run step's hook note in words", () => {
  it("[TC-PDWEB-354] says n of m, what the missing hooks report, each fallback with its time, the command and the host's page", () => {
    const view = hookNoteView(note, en.workflows.runView.hookNote);
    expect(view?.text).toBe(
      "Claude on this host has 9 of 11 hooks. Missing: the hooks that report failed turns, interruptions. A declined plan ends about 3 s after the input box returns. A turn that fails on a service error ends at Claude's idle notice, about 60 s later, and reads as a normal end.",
    );
    expect(view?.hostHref).toBe("/hosts/host-1#host-hooks");
    // Korean from the catalogue, in the order the line puts it together.
    const k = ko.workflows.runView.hookNote;
    expect(hookNoteView(note, k)?.text).toBe(
      [
        k.partial.replace("{program}", "Claude").replace("{expected}", "11").replace("{found}", "9"),
        k.missing.replace("{events}", `${k.events.endFailed}, ${k.events.interrupt}`),
        k.fallbacks.boxBack.replace("{seconds}", "3"),
        k.fallbacks.idleNotice.replace("{seconds}", "60").replace("{program}", "Claude"),
      ].join(" "),
    );
  });
  it("[TC-PDWEB-354] absent lists no events, a partial note without names says the counts only, no note is no line", () => {
    const absent = { ...note, state: "absent" as const, found: 0, missing: [], fallbacks: [{ code: "noRecord" as const, seconds: null }] };
    expect(hookNoteView(absent, en.workflows.runView.hookNote)?.text).toBe("Claude on this host has no pdmux hooks. A session check has no record to read and can only answer that it cannot tell.");
    expect(hookNoteView({ ...note, missing: [], fallbacks: [] }, en.workflows.runView.hookNote)?.text).toBe("Claude on this host has 9 of 11 hooks.");
    expect(hookNoteView(null, en.workflows.runView.hookNote)).toBeNull();
    expect(hookNoteView(undefined, en.workflows.runView.hookNote)).toBeNull();
  });
});

describe("[TC-PDWEB-355] the hook note is a quiet line", () => {
  it("[TC-PDWEB-355] the step panel draws it muted, without the danger colour or a count badge", () => {
    const source = readFileSync(join(import.meta.dirname, "../src/lib/workflows/components/run-step-detail.svelte"), "utf8");
    const start = source.indexOf('data-testid="workflow-step-hook-note"');
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(source.lastIndexOf("<div", start), source.indexOf("</div>", start));
    expect(block).toContain("text-muted-foreground");
    expect(block).not.toMatch(/status-danger|destructive|badge|bg-primary/i);
    expect(block).toContain("workflow-step-hook-host");
  });
});
