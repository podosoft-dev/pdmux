import { crc32, deflateSync, inflateSync } from "node:zlib";

const PREFIX = "data:image/png;base64,";
const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
export const MAX_PNG_URL = PREFIX.length + 96 * 1024 * 4 / 3;

function chunk(type: string, bytes: Buffer): Buffer {
  const output = Buffer.alloc(bytes.length + 12);
  output.writeUInt32BE(bytes.length);
  output.write(type, 4);
  bytes.copy(output, 8);
  output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4);
  return output;
}

/**
 * Accept the canvas encoder's subset only: 8-bit RGB or RGBA, no interlacing.
 * Validate the dimensions BEFORE inflating, and bound the output even for a one-pixel header.
 * Rebuild from the filtered scanlines: no metadata, animation, trailing bytes or original
 * compressed stream can be served to other people.
 */
export function cleanPng(url: string, invalid: () => never): string {
  if (url.length > MAX_PNG_URL || !url.startsWith(PREFIX)) return invalid();
  const source = url.slice(PREFIX.length);
  const file = Buffer.from(source, "base64");
  if (file.toString("base64") !== source || file.length < 57 || !file.subarray(0, 8).equals(SIGNATURE)) return invalid();
  const header = file.subarray(16, 29);
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  if (!width || width > 128 || !height || height > 128 || header[8] !== 8 || (header[9] !== 2 && header[9] !== 6)
    || header[10] || header[11] || header[12]) return invalid();
  const stride = 1 + width * (header[9] === 2 ? 3 : 4);
  const compressed: Buffer[] = [];
  for (let pos = 8; pos + 12 <= file.length;) {
    const length = file.readUInt32BE(pos);
    const next = pos + 12 + length;
    if (next > file.length || crc32(file.subarray(pos + 4, next - 4)) !== file.readUInt32BE(next - 4)) return invalid();
    const type = file.toString("latin1", pos + 4, pos + 8);
    if (pos === 8) {
      if (type !== "IHDR" || length !== 13) return invalid();
    } else if (type === "IDAT") {
      compressed.push(file.subarray(pos + 8, next - 4));
    } else if (type === "IEND") {
      if (length !== 0 || next !== file.length || !compressed.length) return invalid();
      let pixels: Buffer;
      try {
        pixels = inflateSync(Buffer.concat(compressed), { maxOutputLength: height * stride });
      } catch {
        return invalid();
      }
      if (pixels.length !== height * stride) return invalid();
      for (let row = 0; row < height; row++) if (pixels[row * stride]! > 4) return invalid();
      return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
    } else if (!/^[a-z][a-zA-Z]{3}$/.test(type) || type === "acTL" || type === "tRNS") {
      return invalid();
    }
    pos = next;
  }
  return invalid();
}
