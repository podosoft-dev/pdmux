import { describe, expect, spyOn, test } from "bun:test";
import {
  AppException,
  PROFILE_IMAGE_DIMENSIONS_INVALID,
  PROFILE_IMAGE_POLICY,
  PROFILE_IMAGE_TOO_LARGE,
  PROFILE_IMAGE_TYPE_INVALID,
} from "@podosoft/podokit-contracts";
import probe from "probe-image-size";
import { validateProfileImage, type ProfileImageUpload } from "./profile-image.validation";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADAQMAAACDJEzCAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURWYzmf///129H+IAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gcVCSUTzXBDTwAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wNy0yMVQwOTozNzoxOSswMDowMOuehLIAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDctMjFUMDk6Mzc6MTkrMDA6MDCawzwOAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTA3LTIxVDA5OjM3OjE5KzAwOjAwzdYd0QAAAAtJREFUCNdjYAABAAAGAAFm9MlsAAAAAElFTkSuQmCC";
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAKAAoDAREAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAYH/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnpuCtAAAf//Z";
const WEBP = "UklGRjQAAABXRUJQVlA4ICgAAACQAQCdASoCAAMAAgA0JaACdLoAA5gA/vCwN/8bx4FeS7K/1oWg+AAA";
const TOO_WIDE_PNG = "iVBORw0KGgoAAAANSUhEUgAACAEAAAABAQMAAACfGLePAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURWYzmf///129H+IAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gcVCScoTk3I6QAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wNy0yMVQwOTozOTo0MCswMDowMCgv/7YAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDctMjFUMDk6Mzk6NDArMDA6MDBZckcKAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTA3LTIxVDA5OjM5OjQwKzAwOjAwDmdm1QAAAAxJREFUGNNjYBjpAAABAgABRf+HpwAAAABJRU5ErkJggg==";

function upload(base64: string, mimetype: string, size?: number): ProfileImageUpload {
  const buffer = Buffer.from(base64, "base64");
  return { buffer, mimetype, size: size ?? buffer.length };
}

/** A segment of a JPEG file. */
function segment(marker: number, ...parts: (string | Buffer)[]): Buffer {
  const content = Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)));
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(content.length + 2, 2);
  return Buffer.concat([head, content]);
}

/** The JPEG above with more segments in front of its own. */
function jpegWith(...segments: Buffer[]): Buffer {
  const jpeg = Buffer.from(JPEG, "base64");
  return Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);
}

/** The Exif data of a camera: an orientation, and a preview that is a JPEG with a size of its own. */
function exif(previewBytes: number): Buffer {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write("MM\0*", "latin1");
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(6, 18);
  const preview = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xc0, Buffer.from([8, 0, 120, 0, 160, 1, 1, 0x11, 0])),
    Buffer.alloc(previewBytes, 0x5a),
  ]);
  return segment(0xe1, "Exif\0\0", tiff, preview);
}

/** A color profile that does not fit into one segment. */
const colorProfile = (parts: number): Buffer[] =>
  Array.from({ length: parts }, (_, index) =>
    segment(0xe2, "ICC_PROFILE\0", Buffer.from([index + 1, parts]), Buffer.alloc(65_000, index)),
  );

/** A chunk of a WebP file. */
function chunk(name: string, content: Buffer): Buffer {
  const head = Buffer.from(`${name}\0\0\0\0`, "latin1");
  head.writeUInt32LE(content.length, 4);
  return Buffer.concat([head, content, Buffer.alloc(content.length % 2)]);
}

function webp(...chunks: Buffer[]): Buffer {
  return chunk("RIFF", Buffer.concat([Buffer.from("WEBP"), ...chunks]));
}

/** The first chunk of a WebP file with metadata: 640 by 480. */
const EXTENDED = chunk("VP8X", Buffer.from([0x2c, 0, 0, 0, 0x7f, 2, 0, 0xdf, 1, 0]));

/** A frame header: 300 by 200. After it comes the image. */
const FRAME = segment(0xc2, Buffer.from([8, 0, 200, 1, 44, 1, 1, 0x11, 0]));
const SCAN = Buffer.concat([segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.alloc(40_000, 0x21), Buffer.from([0xff, 0xd9])]);

const pictures: [name: string, file: Buffer, mimetype: string, width: number, height: number][] = [
  ["a JPEG with the Exif data of a camera", jpegWith(exif(60_000)), "image/jpeg", 10, 10],
  ["a JPEG with a large color profile", jpegWith(...colorProfile(12)), "image/jpeg", 10, 10],
  [
    "a JPEG with 1.5 MB of metadata",
    jpegWith(exif(60_000), segment(0xe1, "http://ns.adobe.com/xap/1.0/\0", Buffer.alloc(60_000, 0x20)), ...colorProfile(21)),
    "image/jpeg",
    10,
    10,
  ],
  [
    "a progressive JPEG with fill bytes and a comment",
    Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xfe, "a comment"), Buffer.from([0xff, 0xff]), FRAME, SCAN]),
    "image/jpeg",
    300,
    200,
  ],
  ["a PNG with more data", Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(500_000, 1)]), "image/png", 2, 3],
  [
    "a WebP with metadata",
    webp(EXTENDED, chunk("ICCP", Buffer.alloc(100_001, 7)), Buffer.from(WEBP, "base64").subarray(12), chunk("EXIF", Buffer.alloc(5_000, 1))),
    "image/webp",
    640,
    480,
  ],
  ["a lossless WebP", webp(chunk("VP8L", Buffer.from([0x2f, 0x2b, 0xc1, 0x31, 0, 0, 0]))), "image/webp", 300, 200],
];

function expectAppException(action: () => void, code: string, statusCode = 400): void {
  try {
    action();
    throw new Error("Expected validation to throw");
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(AppException);
    expect(error).toMatchObject({ code, statusCode });
  }
}

describe("validateProfileImage", () => {
  const supported: Array<[string, string, "png" | "jpg" | "webp", number, number]> = [
    [PNG, "image/png", "png", 2, 3],
    [JPEG, "image/jpeg", "jpg", 10, 10],
    [WEBP, "image/webp", "webp", 2, 3],
  ];

  test.each(supported)("accepts a valid supported image", (base64, mimetype, extension, width, height) => {
    expect(validateProfileImage(upload(base64, mimetype))).toMatchObject({
      contentType: mimetype,
      extension,
      width,
      height,
    });
  });

  test.each(pictures)("accepts %s", (_name, buffer, mimetype, width, height) => {
    expect(validateProfileImage({ buffer, mimetype, size: buffer.length })).toMatchObject({
      contentType: mimetype,
      width,
      height,
    });
  });

  test("reads only the head of a picture for its size", () => {
    const sync = spyOn(probe, "sync");
    try {
      for (const [name, buffer, mimetype] of pictures) {
        sync.mockClear();
        validateProfileImage({ buffer, mimetype, size: buffer.length });
        const [head] = sync.mock.calls[0]!;
        expect(head.length, name).toBeLessThanOrEqual(30);
      }
    } finally {
      sync.mockRestore();
    }
  });

  test("leaves the uploaded bytes as they are", () => {
    for (const [, buffer, mimetype] of pictures) {
      const before = Buffer.from(buffer);
      validateProfileImage({ buffer, mimetype, size: buffer.length });
      expect(buffer.equals(before)).toBe(true);
    }
  });

  test("rejects a picture that ends before its size", () => {
    const cut: [Buffer, string][] = [
      [jpegWith(exif(60_000)).subarray(0, 30_000), "image/jpeg"],
      [Buffer.concat([Buffer.from([0xff, 0xd8]), FRAME.subarray(0, 8)]), "image/jpeg"],
      [Buffer.concat([Buffer.from([0xff, 0xd8]), SCAN, FRAME]), "image/jpeg"],
      [Buffer.from([0xff, 0xd8]), "image/jpeg"],
      [Buffer.concat([Buffer.from([0xff, 0xd8, 0]), FRAME]), "image/jpeg"],
      [Buffer.from(PNG, "base64").subarray(0, 20), "image/png"],
      [Buffer.from(WEBP, "base64").subarray(0, 40), "image/webp"],
      [Buffer.alloc(0), "image/png"],
    ];
    for (const [buffer, mimetype] of cut) {
      expectAppException(() => validateProfileImage({ buffer, mimetype, size: buffer.length }), PROFILE_IMAGE_TYPE_INVALID);
    }
  });

  test("rejects a MIME type that does not match the bytes", () => {
    expectAppException(
      () => validateProfileImage(upload(PNG, "image/jpeg")),
      PROFILE_IMAGE_TYPE_INVALID,
    );
  });

  test("rejects unsupported or malformed bytes", () => {
    expectAppException(
      () => validateProfileImage(upload(Buffer.from("not an image").toString("base64"), "image/png")),
      PROFILE_IMAGE_TYPE_INVALID,
    );
  });

  test("rejects a file larger than the shared byte limit", () => {
    expectAppException(
      () => validateProfileImage(upload(PNG, "image/png", PROFILE_IMAGE_POLICY.maxBytes + 1)),
      PROFILE_IMAGE_TOO_LARGE,
      413,
    );
  });

  test("accepts arbitrary aspect ratios within the limit", () => {
    expect(validateProfileImage(upload(PNG, "image/png"))).toMatchObject({ width: 2, height: 3 });
  });

  test("rejects a dimension above 2048 pixels", () => {
    expectAppException(
      () => validateProfileImage(upload(TOO_WIDE_PNG, "image/png")),
      PROFILE_IMAGE_DIMENSIONS_INVALID,
    );
  });
});
