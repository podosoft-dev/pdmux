import { describe, expect, it } from "vitest";
import { renameErrorText } from "../src/lib/dashboard/session-rename";

const copy = { duplicate: "dup", missing: "gone", engineUpdate: "engine", update: "agent", failed: "failed" };

describe("[TC-PDWEB-083] one reading of a refused rename", () => {
  it("names each refusal the agent gives, and anything else as a failure", () => {
    expect(["SESSION_EXISTS", "SESSION_NOT_FOUND", "SESSION_ENGINE_UPDATE_REQUIRED", "SESSION_RENAME_UNSUPPORTED", "NATIVE_SESSIONS_UNSUPPORTED", "BACKEND_TIMEOUT", null].map((code) => renameErrorText(code, copy)))
      .toEqual(["dup", "gone", "engine", "agent", "agent", "failed", "failed"]);
  });
});
