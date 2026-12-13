import { describe, expect, it, vi } from "vitest";
import { chooseLanguage, languageContext, languageStore } from "./choose-language";

describe("[TC-PDNOTIFY-008] choosing a language in the settings dialog", () => {
  it("saves it to the account before the cookie when signed in", async () => {
    const order: string[] = [];
    const saved = await chooseLanguage("ko", {
      signedIn: true,
      localDesktop: false,
      saveToAccount: async (locale) => { order.push(`account:${locale}`); },
      writeCookie: (locale) => { order.push(`cookie:${locale}`); },
    });
    expect(saved).toBe(true);
    expect(order).toEqual(["account:ko", "cookie:ko"]);
  });

  it("changes nothing when the account cannot be updated", async () => {
    const writeCookie = vi.fn();
    const saved = await chooseLanguage("ko", { signedIn: true, localDesktop: false, saveToAccount: async () => { throw new Error("503"); }, writeCookie });
    expect(saved).toBe(false);
    expect(writeCookie).not.toHaveBeenCalled();
  });

  it("only writes the cookie when signed out", async () => {
    const saveToAccount = vi.fn();
    const writeCookie = vi.fn();
    expect(await chooseLanguage("en", { signedIn: false, localDesktop: false, saveToAccount, writeCookie })).toBe(true);
    expect(saveToAccount).not.toHaveBeenCalled();
    expect(writeCookie).toHaveBeenCalledWith("en");
  });
});

describe("[TC-PDDESKTOP-026] the desktop app's local workspace keeps the language in the browser", () => {
  it("decides the store in one place: the account on a server, the browser in the local workspace", () => {
    expect(languageStore({ signedIn: true, localDesktop: false })).toBe("account");
    expect(languageStore({ signedIn: false, localDesktop: false })).toBe("browser");
    // Signed in to the local workspace, which has no accounts API (`PUT /account/locale` is 404).
    expect(languageStore({ signedIn: true, localDesktop: true })).toBe("browser");
  });

  it("never asks the account there, and still changes the language", async () => {
    const saveToAccount = vi.fn(async () => { throw new Error("404"); });
    const writeCookie = vi.fn();
    const saved = await chooseLanguage("ko", { ...languageContext({ user: { id: "local" }, desktopStatus: { local: true } }), saveToAccount, writeCookie });
    expect(saved).toBe(true);
    expect(saveToAccount).not.toHaveBeenCalled();
    expect(writeCookie).toHaveBeenCalledWith("ko");
  });

  it("reads the context from the page: a server's shell, or a page without the desktop status, is not local", () => {
    expect(languageContext({ user: { id: "u" }, desktopStatus: { local: false } })).toEqual({ signedIn: true, localDesktop: false });
    expect(languageContext({ user: { id: "u" } })).toEqual({ signedIn: true, localDesktop: false });
    expect(languageContext(undefined)).toEqual({ signedIn: false, localDesktop: false });
  });
});
