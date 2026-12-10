import { describe, expect, it, vi } from "vitest";
import { chooseLanguage } from "./choose-language";

describe("[TC-PDNOTIFY-008] choosing a language in the settings dialog", () => {
  it("saves it to the account before the cookie when signed in", async () => {
    const order: string[] = [];
    const saved = await chooseLanguage("ko", {
      signedIn: true,
      saveToAccount: async (locale) => { order.push(`account:${locale}`); },
      writeCookie: (locale) => { order.push(`cookie:${locale}`); },
    });
    expect(saved).toBe(true);
    expect(order).toEqual(["account:ko", "cookie:ko"]);
  });

  it("changes nothing when the account cannot be updated", async () => {
    const writeCookie = vi.fn();
    const saved = await chooseLanguage("ko", { signedIn: true, saveToAccount: async () => { throw new Error("503"); }, writeCookie });
    expect(saved).toBe(false);
    expect(writeCookie).not.toHaveBeenCalled();
  });

  it("only writes the cookie when signed out", async () => {
    const saveToAccount = vi.fn();
    const writeCookie = vi.fn();
    expect(await chooseLanguage("en", { signedIn: false, saveToAccount, writeCookie })).toBe(true);
    expect(saveToAccount).not.toHaveBeenCalled();
    expect(writeCookie).toHaveBeenCalledWith("en");
  });
});
