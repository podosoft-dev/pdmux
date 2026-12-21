import { randomBytes } from "node:crypto";
import { PICTURE_MAX_BYTES, PICTURE_MAX_PIXELS, pictureTypeOf, type PictureType } from "@pdmux/core";
import type { FsDir } from "@pdmux/protocol";
import type { RateLimitRoute } from "@podosoft/podokit-runtime";
import probe from "probe-image-size";
import { AppException } from "../common/app-exception";

/**
 * The rules of a picture put into a terminal session (docs/FILE-TRANSFERS.md, "Pictures put into a session"):
 * what is taken, what it is called on the host and which old ones go. `session-picture.service.ts` does the work.
 *
 * ⚠ EVERYTHING IS DECIDED FROM THE BYTES. `Content-Type`, a file name and any other field of the request decide
 * nothing and appear nowhere: not in the path, not in an error, not in a log.
 */

/** Relative to the home of the account the agent runs as. */
export const PICTURE_FOLDER = ".cache/pdmux-images";

const DAY_MS = 24 * 60 * 60_000;
/** A picture older than this is removed. */
export const PICTURE_KEEP_MS = 7 * DAY_MS;
/** In a full folder, the ones older than this go first. */
export const PICTURE_SPARE_MS = DAY_MS;
export const PICTURE_FOLDER_FILES = 200;
export const PICTURE_FOLDER_BYTES = 500 * 1024 * 1024;

/** Pictures one API process takes at a time: each is held in memory whole. */
export const PICTURES_AT_ONCE = 4;

/**
 * 30 pictures a minute for each person (a signed-in person, or an API key), refused ones included. A person pastes a few;
 * this stops a loop from filling the host's folder and the four places of the process.
 */
export const SESSION_PICTURE_BUDGET: RateLimitRoute = {
  method: "POST",
  pathPrefix: "/terminal/:hostId/sessions/picture",
  profile: { name: "session-picture", limit: 30, ttlSeconds: 60 },
};

export interface Picture {
  bytes: Uint8Array;
  type: PictureType;
  width: number;
  height: number;
}

/** Waits for `work`, or stops waiting as soon as `signal` aborts. The work itself goes on. */
export async function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = (): void => reject(new PictureStopped());
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
    // Whichever of the two lost is nobody's unhandled rejection.
    work.catch(() => undefined);
    aborted.catch(() => undefined);
  }
}

/** The wait was given up: the person left, or the time was over. */
export class PictureStopped extends Error {}

function tooLarge(): AppException {
  return new AppException("PICTURE_TOO_LARGE", `A picture is at most ${PICTURE_MAX_BYTES} bytes`, 413, { maxBytes: PICTURE_MAX_BYTES });
}

/** The request's body, refused as soon as it is too large: what is over the limit is never held. */
export async function readPictureBody(request: Request, signal: AbortSignal): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length") ?? 0) > PICTURE_MAX_BYTES) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const body = new Uint8Array(PICTURE_MAX_BYTES);
  let size = 0;
  try {
    for (;;) {
      const next = await until(reader.read(), signal);
      if (next.done) return body.subarray(0, size);
      if (size + next.value.byteLength > PICTURE_MAX_BYTES) throw tooLarge();
      body.set(next.value, size);
      size += next.value.byteLength;
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
}

/** A JPEG's size stands after its metadata (a preview, a colour profile). Past this much of it, it is not looked for. */
const JPEG_HEAD_BYTES = 1024 * 1024;

/** The frame header of a JPEG as a file of its own: the one segment that says the size. */
function jpegFrame(bytes: Buffer): Buffer | null {
  let at = 2;
  while (at + 4 <= bytes.length) {
    const marker = bytes[at + 1]!;
    if (bytes[at] !== 0xff || marker === 0xff) { at += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
    // The picture itself begins, or it ends, or this is no marker.
    if (marker < 0xc0 || marker === 0xd9 || marker === 0xda) return null;
    const next = at + 2 + bytes.readUInt16BE(at + 2);
    const frame = marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) return next <= bytes.length ? Buffer.concat([bytes.subarray(0, 2), bytes.subarray(at, next)]) : null;
    at = next;
  }
  return null;
}

/**
 * The bytes the size is read from.
 *
 * ⚠ THE LIBRARY NEVER GETS THE REST OF THE FILE. On its way to the size it walks every chunk of a WebP and reads the EXIF
 * directories of a JPEG, entries that all point to one another included: a file of a few KB, made for it, holds up
 * the whole process. So it gets the part that says the size and nothing a sender can make long.
 */
function headOf(bytes: Uint8Array, type: PictureType): Buffer | null {
  const all = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === "jpeg") return jpegFrame(all.subarray(0, JPEG_HEAD_BYTES));
  const head = Buffer.from(all.subarray(0, 64));
  if (type === "png") return head;
  // Its first chunk says the size. The file has to be as long as it says before the copy says another length.
  if (all.length < 16 || head.readUInt32LE(4) + 8 > all.length) return null;
  head.writeUInt32LE(head.length - 8, 4);
  return head;
}

/** What the bytes are. Throws `PICTURE_TYPE_UNSUPPORTED` (415) or `PICTURE_TOO_MANY_PIXELS` (422). */
export function inspectPicture(bytes: Uint8Array): Picture {
  const type = pictureTypeOf(bytes);
  const head = type && headOf(bytes, type);
  const found = head ? probe.sync(head) : null;
  if (!type || !found) throw new AppException("PICTURE_TYPE_UNSUPPORTED", "Only a PNG, JPEG or WebP picture can be put into a session", 415);
  const { width, height } = found;
  if (width * height > PICTURE_MAX_PIXELS) {
    throw new AppException("PICTURE_TOO_MANY_PIXELS", `A picture has at most ${PICTURE_MAX_PIXELS} pixels`, 422, { maxPixels: PICTURE_MAX_PIXELS });
  }
  return { bytes, type, width, height };
}

const EXTENSION: Readonly<Record<PictureType, string>> = { png: "png", jpeg: "jpg", webp: "webp" };

/** `20261220-093011-1a2b3c4d.png`: the server's time in UTC, eight random characters, what the bytes are. */
export function pictureName(type: PictureType, now: number, random: string = randomBytes(4).toString("hex")): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${stamp}-${random}.${EXTENSION[type]}`;
}

const NAME = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]{8}\.(?:png|jpg|webp)$/;

/** When a file of ours was stored, from its name; null for any other name, a time that does not exist included. */
export function pictureTime(name: string): number | null {
  const part = NAME.exec(name);
  if (!part) return null;
  const iso = `${part[1]}-${part[2]}-${part[3]}T${part[4]}:${part[5]}:${part[6]}.000Z`;
  const time = Date.parse(iso);
  return Number.isNaN(time) || new Date(time).toISOString() !== iso ? null : time;
}

export interface StoredPicture {
  name: string;
  time: number;
  bytes: number;
}

/**
 * Our pictures in a listing, oldest first: regular files under exactly our form of name.
 *
 * ⚠ `size > 0` IS WHAT SAYS "REGULAR". The agent marks a folder and a link; a pipe, a socket and a file it could not
 * read the facts of carry size 0, and a picture never does.
 */
export function picturesIn(listing: Pick<FsDir, "entries">): StoredPicture[] {
  return listing.entries.flatMap((entry) => {
    const time = entry.dir || entry.symlink || entry.size <= 0 ? null : pictureTime(entry.name);
    return time === null ? [] : [{ name: entry.name, time, bytes: entry.size }];
  }).sort((a, b) => a.time - b.time);
}

export const isExpired = (picture: StoredPicture, now: number): boolean => now - picture.time > PICTURE_KEEP_MS;
export const isSpare = (picture: StoredPicture, now: number): boolean => now - picture.time > PICTURE_SPARE_MS;

/** Whether a picture of `bytes` still goes into the folder beside these. */
export function hasRoom(pictures: readonly StoredPicture[], bytes: number): boolean {
  return pictures.length < PICTURE_FOLDER_FILES && pictures.reduce((sum, picture) => sum + picture.bytes, bytes) <= PICTURE_FOLDER_BYTES;
}

const PATH_MAX = 4096;
/** Control characters, line separators, and half of a character written as two. */
const UNPASTABLE = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const WINDOWS_HOME = /^[A-Za-z]:[\\/]/;

/**
 * The absolute path of a stored picture, or null when the host's answer cannot be trusted for one.
 *
 * ⚠ `home` IS TEXT FROM THE HOST, AND THE PATH IS PASTED INTO A TERMINAL. A control character in it would be a key
 * press there, and a `..` would name another folder than the one the picture was written to.
 */
export function hostPicturePath(home: string, name: string): string | null {
  const windows = WINDOWS_HOME.test(home);
  if (!windows && !home.startsWith("/")) return null;
  if (UNPASTABLE.test(home)) return null;
  const separator = windows ? "\\" : "/";
  const base = home.replace(windows ? /[\\/]+$/ : /\/+$/, "");
  const folders = base.split(windows ? /[\\/]/ : "/").slice(1);
  if (folders.some((folder) => folder === "" || folder === "." || folder === "..")) return null;
  const path = [base, ...PICTURE_FOLDER.split("/"), name].join(separator);
  return path.length > PATH_MAX ? null : path;
}
