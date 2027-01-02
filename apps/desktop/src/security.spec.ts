import { describe, expect, it } from "bun:test";
import {
  certificateMatches,
  guardNavigation,
  isAllowedAppNavigation,
  isAllowedClipboardWrite,
  isAllowedExternalUrl,
  isAllowedFontPermission,
  ownPage,
  type GuardedContents,
} from "./security.js";

describe("[TC-PDDESKTOP-006] desktop navigation and certificate policy", () => {
  const appUrl = "http://127.0.0.1:51001";

  it("[TC-PDDESKTOP-025] allows fonts only in the local app main frame", () => {
    expect(isAllowedFontPermission("local-fonts", true, true, true, appUrl + "/", appUrl)).toBe(true);
    for (const [permission, local, ownWindow, mainFrame, url] of [
      ["media", true, true, true, appUrl], ["local-fonts", false, true, true, appUrl],
      ["local-fonts", true, false, true, appUrl], ["local-fonts", true, true, false, appUrl],
      ["local-fonts", true, true, true, "https://untrusted.example.test"],
      ["local-fonts", true, true, true, undefined],
    ] as const) expect(isAllowedFontPermission(permission, local, ownWindow, mainFrame, url, appUrl)).toBe(false);
  });

  it("[TC-PDDESKTOP-067] allows writing the clipboard, not reading it, in the app's own main frame", () => {
    const remote = "https://pdmux.example.test";
    expect(isAllowedClipboardWrite("clipboard-sanitized-write", true, true, `${appUrl}/`, appUrl)).toBe(true);
    expect(isAllowedClipboardWrite("clipboard-sanitized-write", true, true, `${remote}/terminal?hostId=a`, remote)).toBe(true);
    for (const [permission, ownWindow, mainFrame, url] of [
      ["clipboard-read", true, true, appUrl], ["local-fonts", true, true, appUrl], ["media", true, true, appUrl],
      ["clipboard-sanitized-write", false, true, appUrl], ["clipboard-sanitized-write", true, false, appUrl],
      ["clipboard-sanitized-write", true, true, "https://untrusted.example.test"],
      ["clipboard-sanitized-write", true, true, undefined], ["clipboard-sanitized-write", true, true, "not a url"],
    ] as const) expect(isAllowedClipboardWrite(permission, ownWindow, mainFrame, url, appUrl)).toBe(false);
    // The font rule did not widen with it.
    expect(isAllowedFontPermission("clipboard-sanitized-write", true, true, true, appUrl, appUrl)).toBe(false);
  });

  it("keeps application navigation on its configured origin", () => {
    expect(isAllowedAppNavigation(`${appUrl}/hosts`, appUrl)).toBe(true);
    expect(isAllowedAppNavigation("https://example.com", appUrl)).toBe(false);
  });

  it("opens only external HTTPS URLs outside the application origin", () => {
    expect(isAllowedExternalUrl("https://example.com/docs", appUrl)).toBe(true);
    expect(isAllowedExternalUrl("http://example.com", appUrl)).toBe(false);
    expect(isAllowedExternalUrl(`${appUrl}/account`, appUrl)).toBe(false);
  });

  it("requires both the remote host and SHA-256 pin to match", () => {
    const pin = "AB".repeat(32);
    expect(certificateMatches("example.com", pin, "https://example.com", [pin])).toBe(true);
    expect(certificateMatches("other.example.com", pin, "https://example.com", [pin])).toBe(false);
    expect(certificateMatches("example.com", "CD".repeat(32), "https://example.com", [pin])).toBe(false);
  });

  it("matches Electron's base64 SHA-256 certificate fingerprint against configured hex pins", () => {
    const pin = "AB".repeat(32);
    const fingerprint = "sha256/" + Buffer.from(pin, "hex").toString("base64");
    expect(certificateMatches("example.com", fingerprint, "https://example.com", [pin])).toBe(true);
    expect(certificateMatches("example.com", fingerprint, "https://example.com", ["CD".repeat(32)])).toBe(false);
    for (const malformed of ["", "sha256/", "sha256/invalid", "AB", fingerprint + "=", "sha1/" + fingerprint.slice(7)]) {
      expect(certificateMatches("example.com", malformed, "https://example.com", [pin])).toBe(false);
      expect(certificateMatches("example.com", malformed, "https://example.com", [malformed])).toBe(false);
    }
  });
});

describe("[TC-PDDESKTOP-109] which addresses get a window of the app", () => {
  const appUrl = "http://127.0.0.1:51001", host = "11111111-1111-4111-8111-111111111111";
  /** What a page of the app gets when it asks for new windows. */
  function asks(...urls: string[]) {
    const pages: string[] = [], external: string[] = [], answers: unknown[] = [];
    const contents: GuardedContents = { setWindowOpenHandler: (handler) => { for (const url of urls) answers.push(handler({ url })); }, on: () => undefined };
    guardNavigation(contents, () => appUrl, { external: (url) => external.push(url), page: (path) => pages.push(path) });
    return { pages, external, answers };
  }

  it("a terminal and a repository do, in a window the app makes and not the page", () => {
    const { pages, external, answers } = asks(`${appUrl}/terminal?host=${host}&kind=attach&session=main`, `${appUrl}/git/${host}/repo-1`);
    expect(pages).toEqual([`/terminal?host=${host}&kind=attach&session=main`, `/git/${host}/repo-1`]);
    expect(external).toEqual([]);
    expect(answers).toEqual([{ action: "deny" }, { action: "deny" }]);
  });

  it("nothing else of the app does", () => {
    const { pages, external } = asks(
      `${appUrl}/`, `${appUrl}/terminals`, `${appUrl}/hosts`, `${appUrl}/login`, `${appUrl}/terminal`, `${appUrl}/terminal/x?host=${host}`, `${appUrl}/git/${host}`, `${appUrl}/git/${host}/repo/raw`,
      `${appUrl}/api/hosts/${host}/files/raw?path=index.html`, `${appUrl}/terminal/../api/hosts?host=${host}`, "about:blank", "",
    );
    expect([pages, external]).toEqual([[], []]);
  });

  it("nor does any other address: HTTPS goes to the browser, the rest nowhere", () => {
    const { pages, external } = asks(
      `https://docs.example.test/terminal?host=${host}`, `http://127.0.0.1:51002/terminal?host=${host}`, `http://example.test/git/${host}/repo`, `file:///terminal?host=${host}`,
      `javascript:location='${appUrl}/terminal?host=${host}'`, `data:text/html,/terminal?host=${host}`, `http://127.0.0.1:51001@example.test/terminal?host=${host}`,
    );
    expect(pages).toEqual([]);
    expect(external).toEqual([`https://docs.example.test/terminal?host=${host}`]);
  });

  it("names the computer a page is about, and carries no name or password along", () => {
    expect(ownPage(`http://me:secret@127.0.0.1:51001/terminal?host=${host}#x`, appUrl)).toEqual({ path: `/terminal?host=${host}`, hostId: host });
    expect(ownPage(`${appUrl}/git/${host}/repo%2Fa?x=1`, appUrl)).toEqual({ path: `/git/${host}/repo%2Fa?x=1`, hostId: host });
  });
});
