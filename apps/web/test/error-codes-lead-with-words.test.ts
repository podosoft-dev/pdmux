import { describe, expect, it, vi } from "vitest";
import { explainVmError } from "../src/lib/vm/error-words";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { failureWords, stepSaid } from "../src/lib/workflows/error-words";

// Only the pure decisions are imported, so the file does not depend on what ran before it (the
// components pull in xterm and its stylesheet, which the node runner cannot load).
vi.mock("$app/state", () => ({ page: { url: new URL("http://localhost/"), data: {} } }));

const messages = {
  vm: {
    someone: "Someone",
    error: {
      generic: "The machine change failed.",
      VM_OPERATION_IN_PROGRESS: "{name} is already changing this machine.",
      VM_TASK_TIMEOUT: "The change took too long.",
      VM_TASK_TIMEOUT_ADMIN: "The change took too long. Check the provider.",
    },
  },
} as never;

describe("[TC-PDWEB-118] an internal code never leads the message", () => {
  it("a failed step or run with a code and no message says a sentence first", () => {
    const words = failureWords({ message: null, code: "WORKFLOW_STEP_EXIT" }, "No reason was given.");
    expect(words.text).toBe("No reason was given.");
    expect(words.text.startsWith("WORKFLOW_STEP_EXIT")).toBe(false);
    expect(words.detail).toBe("WORKFLOW_STEP_EXIT");
    expect(failureWords({ message: "It exited with 2.", code: "X" }, "n").text).toBe("It exited with 2.");
    expect(failureWords({ message: null, code: null }, "n").detail).toBeNull();
  });

  it("a code the catalogue knows is said in the reader's language, not in the server's English message", () => {
    const known = { ISSUE_READ_TIMEOUT: "The tracker did not answer in time." };
    expect(failureWords({ message: "The tracker did not answer in time; nothing was changed", code: "ISSUE_READ_TIMEOUT" }, "n", {}, known)).toEqual({ text: "The tracker did not answer in time.", detail: "ISSUE_READ_TIMEOUT" });
    expect(failureWords({ message: "kept", code: "OTHER" }, "n", {}, known).text).toBe("kept");
    expect(failureWords({ message: "kept", code: "constructor" }, "n", {}, known).text).toBe("kept");
  });

  it("a machine error with an unknown code says a sentence, and the code follows", () => {
    const words = explainVmError(messages, "VM_SOMETHING_NEW");
    expect(words.text).toBe("The machine change failed.");
    expect(words.text.startsWith("VM_")).toBe(false);
    expect(words.detail).toBe("VM_SOMETHING_NEW");
    expect(explainVmError(messages, "VM_OPERATION_IN_PROGRESS", { canManage: false, requestedBy: "Ada" })).toEqual({
      text: "Ada is already changing this machine.",
      detail: null,
    });
    expect(explainVmError(messages, "VM_TASK_TIMEOUT", { canManage: true }).text).toContain("provider");
  });

  it("a clean-up closed by the engine says its catalogue sentence, with no code beside it", () => {
    const sentences = { CLEANUP_TIMED_OUT: "The clean-up ran out of time." };
    const words = failureWords({ message: "The clean-up ran out of time", code: "CLEANUP_TIMED_OUT" }, "n", sentences);
    expect(words).toEqual({ text: "The clean-up ran out of time.", detail: null });
    expect(stepSaid({ message: "English only", code: "CLEANUP_TIMED_OUT" }, sentences)).toBe("The clean-up ran out of time.");
    // A code an author branches on keeps its detail.
    expect(failureWords({ message: "m", code: "NOT_A_NUMBER" }, "n", sentences).detail).toBe("NOT_A_NUMBER");
  });

  it("[TC-PDWEB-306] a run ended by a person is said from the catalogue with the person's name, and no code word follows", () => {
    const known = { CANCELLED: "{name} cancelled the run.", CANCELLED_UNNAMED: "The run was cancelled.", RUN_ENDED: "The run ended before this step finished." };
    expect(failureWords({ message: "Cancelled by Ada Lovelace", code: "CANCELLED" }, "n", {}, known)).toEqual({ text: "\u2068Ada Lovelace\u2069 cancelled the run.", detail: null });
    expect(failureWords({ message: "The run ended before this step finished", code: "RUN_ENDED" }, "n", {}, known)).toEqual({ text: "The run ended before this step finished.", detail: null });
    // A code that is not an ending keeps its code word.
    expect(failureWords({ message: "x", code: "SAVE_FAILED" }, "n", {}, { SAVE_FAILED: "No." }).detail).toBe("SAVE_FAILED");
  });

  it("[TC-PDWEB-319] a cancelled run is said whole in en and ko whatever its name: none, an emoji, a direction override", async () => {
    const en = (await import("../src/lib/i18n/catalogs/app/en.json")).default.workflows.runView;
    const ko = (await import("../src/lib/i18n/catalogs/app/ko.json")).default.workflows.runView;
    for (const copy of [en, ko]) {
      const said = (message: string | null) => failureWords({ message, code: "CANCELLED" }, copy.noReason, {}, copy.codes);
      // No name known (an empty one, or only marks): the sentence that needs none, with no gap where a name was.
      for (const message of ["Cancelled by ", "Cancelled by \u202e\u200f", null]) {
        expect(said(message)).toEqual({ text: copy.codes.CANCELLED_UNNAMED, detail: null });
      }
      // A name with no visible character is no name: fillers, tag characters, variation selectors, a soft hyphen, zero-width marks.
      for (const hollow of ["\u3164\u3164", "\u{e0041}\u{e0042}", "\ufe0f\ufe0e", "\u00ad", "\u200b\u200d\u200c", " \u2800 ", "\u034f\u115f\u1160"]) {
        expect(said(`Cancelled by ${hollow}`), JSON.stringify(hollow)).toEqual({ text: copy.codes.CANCELLED_UNNAMED, detail: null });
      }
      // A joiner between two visible characters stays (a family emoji, a Persian name with its half space); elsewhere it goes.
      const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
      expect(said(`Cancelled by ${family}`).text).toContain(`\u2068${family}\u2069`);
      const persian = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
      expect(said(`Cancelled by ${persian}`).text).toContain(`\u2068${persian}\u2069`);
      expect(said("Cancelled by \u200dAda\u200d \u200d").text).toContain("\u2068Ada\u2069");
      expect(said("Cancelled by Ada\u200d\u200dLee").text).toContain("\u2068Ada\u200dLee\u2069");
      // An emoji keeps its selector, and a heart with a selector then a joiner keeps both.
      expect(said("Cancelled by \u2764\ufe0f\u200d\u{1f525}").text).toContain("\u2068\u2764\ufe0f\u200d\u{1f525}\u2069");
      const named = said("Cancelled by Ada \u202e\u{1f419}").text;
      // The override is gone, the emoji stays whole, and the name sits in one direction isolate.
      expect(named).not.toMatch(/[\u202a-\u202e]/u);
      expect(named).toContain("\u2068Ada \u{1f419}\u2069");
      expect(named.trimStart()).toBe(named);
      expect(named.startsWith(" ")).toBe(false);
      // A name cut at the limit is cut by code point: never half an emoji.
      const long = said(`Cancelled by ${"\u{1f419}".repeat(200)}`).text;
      const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;
      expect(long).not.toMatch(lone);
      // The assertion can fail: a cut by code unit (what `slice` does) of the same name leaves half an emoji.
      expect("\u{1f419}".repeat(200).slice(0, 81)).toMatch(lone);
    }
    // Every way a run ends says a sentence in both languages, and none is the server's English or a code.
    for (const code of ["START_REJECTED", "START_APPROVAL_EXPIRED", "OWNER_UNAUTHORIZED", "OWNER_AUTHORITY_REDUCED", "RUN_ENDED"]) {
      for (const copy of [en, ko]) {
        const words = failureWords({ message: "English from the server", code }, copy.noReason, {}, copy.codes);
        expect(words, code).toEqual({ text: (copy.codes as Record<string, string>)[code], detail: null });
      }
    }
    // The Korean sentence for a named cancel puts the particle after the name, and the unnamed one has none.
    expect(ko.codes.CANCELLED.startsWith("{name}")).toBe(true);
    expect(ko.codes.CANCELLED_UNNAMED).not.toContain("{name}");
  });

  it("[TC-PDWEB-305] a code the engine writes on a step, and a refusal a person meets while continuing or editing, is said whole in en and ko", async () => {
    const en = (await import("../src/lib/i18n/catalogs/app/en.json")).default.workflows;
    const ko = (await import("../src/lib/i18n/catalogs/app/ko.json")).default.workflows;
    // Recorded on a step or a run: the run view's own sentences.
    const onSteps = [
      "APPROVAL_TIMED_OUT", "CHECK_FAILED", "CHECK_NO_RECORD", "CHECK_PROMPT_NOT_SENT", "CHECK_UNANSWERED", "CHECK_UNAVAILABLE", "CLAIMS_UNAVAILABLE",
      "GRANT_NO_LEASE", "HOST_DISABLED", "HOST_NOT_FOUND", "REPEAT_ENTRY", "REPEAT_MAX_INVALID", "TASK_RESULT_UNSUPPORTED", "CLAIM_NO_LEASE", "OWNER_UNAUTHORIZED",
    ];
    for (const code of onSteps) {
      for (const [language, copy] of [["en", en], ["ko", ko]] as const) {
        const sentence = (copy.runView.codes as Record<string, string>)[code];
        expect(sentence, `${language} ${code}`).toBeTruthy();
        expect(sentence, `${language} ${code} is a whole sentence, not a code or a template`).not.toMatch(/[{}]|^[A-Z_]+$/u);
        expect(sentence.trim().endsWith("."), `${language} ${code} ends its sentence`).toBe(true);
        expect(sentence, `${language} ${code} joins no words with a middle dot`).not.toMatch(/\S·\S/u);
      }
      // The page shows it instead of the server's English message, with the code after it for an author to branch on.
      const words = failureWords({ message: "English from the server", code }, en.runView.noReason, {}, en.runView.codes);
      // An ending (the owner losing access) shows no code word; the rest keep theirs.
      expect(words).toEqual({ text: (en.runView.codes as Record<string, string>)[code], detail: code === "OWNER_UNAUTHORIZED" ? null : code });
    }
    // The host sentences speak of any step that uses a host, not only a save; a sentence that stops at "not available" gives a person a next step.
    for (const code of ["HOST_DISABLED", "HOST_NOT_FOUND"]) expect(en.runView.codes[code], code).not.toMatch(/saves/u);
    for (const code of ["CHECK_UNAVAILABLE", "CLAIMS_UNAVAILABLE", "GRANT_NO_LEASE", "HOST_NOT_FOUND", "OWNER_UNAUTHORIZED"]) {
      expect(en.runView.codes[code].split(/(?<=\.)\s/u).length, `en ${code} says what to do next`).toBeGreaterThan(1);
      expect(ko.runView.codes[code].split(/(?<=\.)\s/u).length, `ko ${code} says what to do next`).toBeGreaterThan(1);
    }
    // Korean uses the product's own words, taken from the catalogue and not retyped here.
    const claimWord = ko.nodeTypes["claim.set"].label.split(" ").slice(0, 2).join(" ");
    expect(ko.runView.codes.CLAIMS_UNAVAILABLE).toContain(claimWord);
    expect(ko.runView.codes.CLAIM_NO_LEASE).not.toContain(ko.nodeTypes["claim.release"].label);
    for (const code of ["REPEAT_ENTRY", "REPEAT_MAX_INVALID"]) expect(ko.runView.codes[code]).toContain(ko.nodeTypes.repeat.label);
    expect(ko.runView.codes.APPROVAL_TIMED_OUT).toContain(ko.conditions.timeout);
    for (const code of ["CHECK_UNAVAILABLE", "CHECK_FAILED"]) expect(ko.runView.codes[code]).toContain(ko.nodeTypes["session.check"].label);
    // Only a refusal: shown by the refusal catalogue, which already has them in both languages.
    for (const code of ["CONTINUE_BRANCH_OPEN", "CONTINUE_FROM_CLEANUP", "CONTINUE_NOT_READY", "CONTINUE_REFERENCE_UNRESOLVED", "NODE_IS_TRIGGER", "NODE_NOT_FOUND"]) {
      expect((en.errors as Record<string, string>)[code], `en ${code}`).toBeTruthy();
      expect((ko.errors as Record<string, string>)[code], `ko ${code}`).toBeTruthy();
    }
  });
});

describe("[TC-PDVM-053] a VM provider refused for its address", () => {
  it.each([["en", en], ["ko", ko]] as const)("is said in words of its own (%s)", (_name, words) => {
    const { text, detail } = explainVmError(words as never, "VM_PROVIDER_ADDRESS_PRIVATE", { canManage: true });
    expect(text).toBe(words.vm.error.VM_PROVIDER_ADDRESS_PRIVATE);
    expect(text).not.toBe(words.vm.error.generic);
    expect(detail).toBeNull();
  });

  it("says who may do it, and in Korean not in English", () => {
    expect(en.vm.error.VM_PROVIDER_ADDRESS_PRIVATE).toContain("Ask an administrator");
    expect(ko.vm.error.VM_PROVIDER_ADDRESS_PRIVATE).not.toBe(en.vm.error.VM_PROVIDER_ADDRESS_PRIVATE);
  });
});
