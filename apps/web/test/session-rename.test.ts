import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { renameCopy, renameErrorText } from "../src/lib/dashboard/session-rename";

const copy = { duplicate: "dup", missing: "gone", engineUpdate: "engine", update: "agent", offline: "away", failed: "failed" };

describe("[TC-PDWEB-083] one reading of a refused rename", () => {
  it("names each refusal the agent gives, and anything else as a failure", () => {
    expect(["SESSION_EXISTS", "SESSION_NOT_FOUND", "SESSION_ENGINE_UPDATE_REQUIRED", "SESSION_RENAME_UNSUPPORTED", "NATIVE_SESSIONS_UNSUPPORTED", "BACKEND_TIMEOUT", null].map((code) => renameErrorText(code, copy)))
      .toEqual(["dup", "gone", "engine", "agent", "agent", "failed", "failed"]);
  });

  it("[TC-PDAUTO-621] says that the host is not connected, as the rest of the app does", () => {
    expect(renameErrorText("HOST_OFFLINE", copy)).toBe("away");
    for (const t of [en, ko]) expect(renameErrorText("HOST_OFFLINE", renameCopy(t as never))).toBe(t.dash.agent.offline);
  });
});
