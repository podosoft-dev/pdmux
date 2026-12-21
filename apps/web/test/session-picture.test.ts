/**
 * What the app does with a picture around its upload: the server's code becomes a sentence, and the request is the
 * route's own. Drawing a photo smaller needs a browser's canvas, and is a claim of `picture-paste-ui`.
 */
import { PICTURE_MAX_BYTES, PICTURE_REFUSALS, type TerminalSlot } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminalApi } from "../src/lib/dashboard/api";
import { preparePicture } from "../src/lib/dashboard/picture-prepare";
import { pictureSender, type PostPicture } from "../src/lib/dashboard/session-picture";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import type { Messages } from "../src/lib/i18n/messages";

const words = (catalog: unknown) => () => (catalog as Messages).dash.terminal.picture;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (size = 64, name = "secret.png"): File => new File([new Uint8Array(PNG), new Uint8Array(size - PNG.length)], name, { type: "image/png" });
const native: TerminalSlot = { id: "s1", hostId: "h1", kind: "attach", backend: "native", session: "one", sessionId: "11111111-1111-4111-8111-111111111111" } as TerminalSlot;
const sending = (signal = new AbortController().signal) => ({ signal, onShare: vi.fn() });

afterEach(() => vi.unstubAllGlobals());

describe("[TC-PDTERM-300] a refused picture is said in words", () => {
  const FINAL = ["PICTURE_TYPE_UNSUPPORTED", "PICTURE_TOO_LARGE", "PAYLOAD_TOO_LARGE", "PICTURE_TOO_MANY_PIXELS"];

  it.each([["en", english], ["ko", korean]] as const)("every code of the route has its own sentence in %s, and only what can get better is tried again", async (_lang, catalog) => {
    const said = new Map<string, string>();
    for (const code of PICTURE_REFUSALS) {
      const post: PostPicture = async () => Promise.reject(new ApiError(code, "internal words", 400));
      const answer = await pictureSender(post, words(catalog))(native, png(), sending());
      if (!("problem" in answer)) throw new Error(`${code} was taken`);
      expect(answer.again, code).toBe(!FINAL.includes(code));
      expect(answer.problem).not.toContain("internal words");
      said.set(code, answer.problem);
    }
    const { problems } = catalog.dash.terminal.picture;
    // A code of any request, or one nobody wrote a sentence for, is the general one.
    expect([...said].filter(([, sentence]) => sentence === problems.FAILED)).toEqual([]);
  });

  it("a code without a sentence, and no answer at all, are told apart", async () => {
    const answerTo = (cause: unknown) => pictureSender(async () => Promise.reject(cause), words(english))(native, png(), sending());
    for (const code of ["SOMETHING_NEW", "toString", "VALIDATION_ERROR"]) expect(await answerTo(new ApiError(code, "x", 500)), code).toEqual({ problem: "The picture could not be added.", again: true });
    expect(await answerTo(new Error("Upload failed"))).toEqual({ problem: "The picture did not reach the server.", again: true });
  });

  it("the language of the moment is used", async () => {
    let catalog: unknown = english;
    const send = pictureSender(async () => Promise.reject(new ApiError("PICTURE_BUSY", "x", 429)), () => words(catalog)());
    const first = await send(native, png(), sending());
    catalog = korean;
    expect(await send(native, png(), sending())).not.toEqual(first);
  });
});

describe("[TC-PDTERM-302] an agent that cannot take a picture", () => {
  it("is said to need an update", async () => {
    const answer = await pictureSender(async () => Promise.reject(new ApiError("PICTURE_AGENT_TOO_OLD", "x", 409)), words(english))(native, png(), sending());
    expect(answer).toEqual({ problem: "This host's agent cannot take pictures yet. Update the agent.", again: true });
  });
});

describe("[TC-PDTERM-301] what is sent", () => {
  it("is a PNG's and a WebP's own bytes", async () => {
    const picture = png();
    const webp = new File([new TextEncoder().encode("RIFF\u0001\u0001\u0001\u0001WEBPVP8 ")], "a.webp", { type: "image/webp" });
    for (const one of [picture, webp]) {
      const prepared = await preparePicture(one);
      expect("body" in prepared && prepared.body).toBe(one);
    }
  });

  it("is nothing for a file that is no picture, by its bytes and not by its name or type", async () => {
    const post = vi.fn();
    const send = pictureSender(post, words(english));
    const files = [
      new File(["<svg xmlns='http://www.w3.org/2000/svg'/>"], "a.svg", { type: "image/svg+xml" }),
      new File(["GIF89a..."], "a.gif", { type: "image/gif" }),
      new File(["%PDF-1.7 "], "holiday.png", { type: "image/png" }),
      new File([], "empty.png", { type: "image/png" }),
    ];
    for (const file of files) expect(await send(native, file, sending()), file.name).toEqual({ problem: english.dash.terminal.picture.problems.PICTURE_TYPE_UNSUPPORTED, again: false });
    expect(post).not.toHaveBeenCalled();
  });

  it("is nothing for what cannot be read, such as a folder", async () => {
    const folder = { slice: () => ({ arrayBuffer: () => Promise.reject(new DOMException("gone", "NotFoundError")) }), size: 4096 } as unknown as Blob;
    expect(await preparePicture(folder)).toEqual({ refused: "UNREADABLE" });
  });

  it("is nothing once the person has cancelled", async () => {
    const post = vi.fn();
    await pictureSender(post, words(english))(native, png(), sending(AbortSignal.abort()));
    expect(post).not.toHaveBeenCalled();
  });

  it("holds up to the server's own limit as it is", async () => {
    const picture = png(PICTURE_MAX_BYTES);
    const prepared = await preparePicture(picture);
    expect("body" in prepared && prepared.body).toBe(picture);
  });
});

describe("[TC-PDTERM-297] the request", () => {
  interface Sent { method: string; url: string; headers: Record<string, string>; body: unknown }
  /** `XMLHttpRequest` as far as the upload uses it, answered by the test. */
  function answering(status: number, text: string): Sent[] {
    const sent: Sent[] = [];
    vi.stubGlobal("XMLHttpRequest", class {
      status = status;
      responseText = text;
      #listeners = new Map<string, () => void>();
      #now: Sent = { method: "", url: "", headers: {}, body: null };
      #progress: ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null = null;
      upload = { addEventListener: (_type: string, listener: never) => void (this.#progress = listener) };
      open(method: string, url: string): void { Object.assign(this.#now, { method, url }); }
      setRequestHeader(name: string, value: string): void { this.#now.headers[name] = value; }
      addEventListener(type: string, listener: () => void): void { this.#listeners.set(type, listener); }
      abort(): void { this.#listeners.get("abort")?.(); }
      send(body: unknown): void {
        sent.push({ ...this.#now, body });
        this.#progress?.({ loaded: 16, total: 64, lengthComputable: true });
        queueMicrotask(() => this.#listeners.get("load")?.());
      }
    });
    return sent;
  }

  it("names the session as its host does, and carries the bytes and nothing of the file's name", async () => {
    const sent = answering(200, JSON.stringify({ path: "/p.png", width: 1, height: 1, bytes: 64 }));
    const picture = png();
    const on = sending();
    expect(await terminalApi.picture(native, picture, on)).toEqual({ path: "/p.png" });
    expect(await terminalApi.picture({ id: "s2", hostId: "h1", kind: "tmux", session: "work", tmuxId: "$3" } as TerminalSlot, picture, on)).toEqual({ path: "/p.png" });
    expect(sent.map((one) => one.url)).toEqual([
      "/api/terminal/h1/sessions/picture?backend=native&sessionId=11111111-1111-4111-8111-111111111111",
      "/api/terminal/h1/sessions/picture?backend=tmux&tmuxId=%243",
    ]);
    expect(sent[0]).toMatchObject({ method: "POST", headers: { "content-type": "application/octet-stream" } });
    expect(sent[0]!.body).toBe(picture);
    expect(JSON.stringify(sent.map(({ url, headers }) => [url, headers]))).not.toContain("secret");
    expect(on.onShare).toHaveBeenCalledWith(0.25);
  });

  it.each([
    [413, JSON.stringify({ error: { code: "PICTURE_TOO_LARGE", message: "m" } }), "PICTURE_TOO_LARGE"],
    [502, "<html>Bad gateway</html>", "PICTURE_NOT_TAKEN"],
    [200, "{}", "PICTURE_NOT_TAKEN"],
  ])("a %i without a path is refused by its code", async (status, text, code) => {
    answering(status, text);
    await expect(terminalApi.picture(native, png(), sending())).rejects.toMatchObject({ code });
  });
});
