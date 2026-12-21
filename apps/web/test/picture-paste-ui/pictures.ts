import type { Page } from "@playwright/test";

/** Pictures made for the test, by the browser itself. */

export interface Made { width: number; height: number; type?: "image/png" | "image/jpeg"; noise?: number }

/** The left half red and the right half blue; `noise` fills a square in the corner that no format makes small. */
export async function draw(page: Page, made: Made): Promise<Buffer> {
  const coded = await page.evaluate(async ({ width, height, type = "image/png", noise = 0 }) => {
    const canvas = new OffscreenCanvas(width, height);
    const pen = canvas.getContext("2d")!;
    pen.fillStyle = "#ff0000";
    pen.fillRect(0, 0, width / 2, height);
    pen.fillStyle = "#0000ff";
    pen.fillRect(width / 2, 0, width / 2, height);
    if (noise) {
      const square = pen.createImageData(noise, noise);
      for (let at = 0; at < square.data.length; at += 65536) crypto.getRandomValues(new Uint8Array(square.data.buffer, at, Math.min(65536, square.data.length - at)));
      for (let at = 3; at < square.data.length; at += 4) square.data[at] = 255;
      pen.putImageData(square, 0, 0);
    }
    const blob = await canvas.convertToBlob({ type, quality: 0.95 });
    return new Promise<string>((done) => {
      const reader = new FileReader();
      reader.onload = () => done(String(reader.result).split(",")[1]!);
      reader.readAsDataURL(blob);
    });
  }, made);
  return Buffer.from(coded, "base64");
}

/** The JPEG as a phone writes one: held upright (orientation 6, a quarter turn to the right), and with the place it was taken. */
export function fromPhone(jpeg: Buffer): Buffer {
  const entry = (tag: number, type: number, count: number, value: Buffer): Buffer => {
    const at = Buffer.alloc(12);
    at.writeUInt16BE(tag, 0);
    at.writeUInt16BE(type, 2);
    at.writeUInt32BE(count, 4);
    value.copy(at, 8);
    return at;
  };
  const long = (value: number): Buffer => { const four = Buffer.alloc(4); four.writeUInt32BE(value); return four; };
  const directory = (...entries: Buffer[]): Buffer => { const count = Buffer.alloc(2); count.writeUInt16BE(entries.length); return Buffer.concat([count, ...entries, long(0)]); };
  // 8 bytes of header, then a directory of two entries (2 + 24 + 4), then the one for the place (2 + 24 + 4), then 37°33'59".
  const tiff = Buffer.concat([
    Buffer.from("MM\0*"), long(8),
    directory(entry(0x0112, 3, 1, Buffer.from([0, 6])), entry(0x8825, 4, 1, long(38))),
    directory(entry(1, 2, 2, Buffer.from("N\0")), entry(2, 5, 3, long(68))),
    ...[37, 1, 33, 1, 59, 1].map(long),
  ]);
  const body = Buffer.concat([Buffer.from("Exif\0\0"), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length + 2);
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1]), length, body, jpeg.subarray(2)]);
}

export interface Looked { type: string; width: number; height: number; first: number[]; last: number[] }

/** What a picture is without anything turning it: its size, and the colours at its first and its last corner. */
export async function look(page: Page, bytes: Buffer, type: string): Promise<Looked> {
  return page.evaluate(async ({ coded, type }) => {
    const raw = Uint8Array.from(atob(coded), (one) => one.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([raw], { type }), { imageOrientation: "none" });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const pen = canvas.getContext("2d")!;
    pen.drawImage(bitmap, 0, 0);
    const at = (x: number, y: number): number[] => [...pen.getImageData(x, y, 1, 1).data.slice(0, 3)].map((one) => Math.round(one / 64));
    return { type, width: bitmap.width, height: bitmap.height, first: at(8, 8), last: at(bitmap.width - 8, bitmap.height - 8) };
  }, { coded: bytes.toString("base64"), type });
}
export const RED = [4, 0, 0];
export const BLUE = [0, 0, 4];
