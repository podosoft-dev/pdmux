import {
  AppException,
  PROFILE_IMAGE_DIMENSIONS_INVALID,
  PROFILE_IMAGE_POLICY,
  PROFILE_IMAGE_TOO_LARGE,
  PROFILE_IMAGE_TYPE_INVALID,
  type ProfileImageMimeType,
} from "@podosoft/podokit-contracts";
import probe from "probe-image-size";

export interface ProfileImageUpload {
  buffer: Buffer;
  mimetype: string;
  size: number;
}

export interface ProfileImageMetadata {
  contentType: ProfileImageMimeType;
  extension: "jpg" | "png" | "webp";
  width: number;
  height: number;
}

const DETECTED_TYPES: Record<string, Pick<ProfileImageMetadata, "contentType" | "extension">> = {
  jpg: { contentType: "image/jpeg", extension: "jpg" },
  png: { contentType: "image/png", extension: "png" },
  webp: { contentType: "image/webp", extension: "webp" },
};

/** What PNG and WebP need to say their size. */
const HEAD_BYTES = 30;

/**
 * The part of a picture that says its size, as a picture of its own. The library reads
 * nothing else of the file, neither its metadata nor the image itself.
 */
function sizeHeader(file: Buffer): Buffer | null {
  if (file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff) return jpegFrameHeader(file);
  const head = Buffer.from(file.subarray(0, HEAD_BYTES));
  if (head.toString("latin1", 0, 4) !== "RIFF") return head;
  // A WebP file says how long it is, and it has to be that long. Its first chunk has the size.
  // The head ends in that chunk, so both lengths become those of the head.
  if (head.length < 20 || head.readUInt32LE(4) + 8 > file.length) return null;
  head.writeUInt32LE(head.length - 8, 4);
  head.writeUInt32LE(Math.min(head.readUInt32LE(16), head.length - 20), 16);
  return head;
}

/**
 * The frame header of a JPEG. It comes after the metadata, such as the preview and the
 * color profile of a camera, so this steps over one segment after the other.
 */
function jpegFrameHeader(file: Buffer): Buffer | null {
  let at = 2;
  while (at + 4 <= file.length) {
    const marker = file[at + 1]!;
    if (file[at] !== 0xff || marker === 0xff) {
      at += 1;
      continue;
    }
    // Markers without a segment.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    // The image begins or ends, or this is no marker.
    if (marker < 0xc0 || marker === 0xd9 || marker === 0xda) return null;
    const end = at + 2 + file.readUInt16BE(at + 2);
    const isFrame = marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return end <= file.length ? Buffer.concat([file.subarray(0, 2), file.subarray(at, end)]) : null;
    at = end;
  }
  return null;
}

/** Inspect image bytes instead of trusting the uploaded filename or MIME type. */
export function validateProfileImage(file: ProfileImageUpload): ProfileImageMetadata {
  if (Math.max(file.size, file.buffer.length) > PROFILE_IMAGE_POLICY.maxBytes) {
    throw new AppException(
      PROFILE_IMAGE_TOO_LARGE,
      "Profile image must be 2 MB or smaller.",
      413,
    );
  }

  let dimensions: ReturnType<typeof probe.sync>;
  try {
    const header = sizeHeader(file.buffer);
    dimensions = header && probe.sync(header);
  } catch {
    throw new AppException(
      PROFILE_IMAGE_TYPE_INVALID,
      "Profile image must be a valid PNG, JPEG, or WebP file.",
    );
  }

  const detected = dimensions ? DETECTED_TYPES[dimensions.type] : undefined;
  if (!detected || detected.contentType !== file.mimetype) {
    throw new AppException(
      PROFILE_IMAGE_TYPE_INVALID,
      "Profile image must be a valid PNG, JPEG, or WebP file.",
    );
  }
  if (
    !dimensions
    || dimensions.width > PROFILE_IMAGE_POLICY.maxWidth
    || dimensions.height > PROFILE_IMAGE_POLICY.maxHeight
  ) {
    throw new AppException(
      PROFILE_IMAGE_DIMENSIONS_INVALID,
      "Profile image dimensions must not exceed 2048 by 2048 pixels.",
    );
  }

  return {
    ...detected,
    width: dimensions.width,
    height: dimensions.height,
  };
}
