import { describe, expect, it, vi } from "vitest";
import { explainVmError } from "../src/lib/vm/error-words";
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
    const known = { CANCELLED: "{name} cancelled the run.", RUN_ENDED: "The run ended before this step finished." };
    expect(failureWords({ message: "Cancelled by Ada Lovelace", code: "CANCELLED" }, "n", {}, known)).toEqual({ text: "Ada Lovelace cancelled the run.", detail: null });
    expect(failureWords({ message: "The run ended before this step finished", code: "RUN_ENDED" }, "n", {}, known)).toEqual({ text: "The run ended before this step finished.", detail: null });
    // A code that is not an ending keeps its code word.
    expect(failureWords({ message: "x", code: "SAVE_FAILED" }, "n", {}, { SAVE_FAILED: "No." }).detail).toBe("SAVE_FAILED");
  });
});
