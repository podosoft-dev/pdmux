/**
 * A picture before it is sent to a terminal session.
 *
 *   PNG, WebP up to 10 MiB   the bytes as they are: a screenshot's small letters stay sharp.
 *   JPEG, HEIC (photos)      drawn again at most 2,576 px long, as JPEG. That turns the photo the right way up,
 *                            makes a phone's upload short, and leaves out what the camera wrote into it, the
 *                            place with it. No coding CLI's model looks at more pixels.
 *   PNG, WebP over 10 MiB    drawn again at most 2,576 px long, as PNG.
 *   anything else            refused: an SVG is a document and a GIF is a film.
 *
 * ⚠ THE BYTES SAY WHAT IT IS, never the name or the declared type: a phone calls a HEIC photo `.png`.
 *
 * ⚠ NOT EVERY BROWSER READS HEIC. Safari does. Where the browser cannot, this says so, and the person is asked
 * for a JPEG or a PNG.
 */
import { PICTURE_MAX_BYTES, pictureTypeOf } from "@pdmux/core";

/** The longer side a photo is sent with. */
export const PICTURE_LONG_SIDE = 2576;
const JPEG_QUALITY = 0.9;

export type PreparedPicture =
  | { body: Blob }
  | { refused: "PICTURE_TYPE_UNSUPPORTED" | "PICTURE_TOO_LARGE" | "UNREADABLE" };

/** The families of `ftyp` (ISO 14496-12) that hold a HEIC or HEIF photo. */
const HEIF_BRANDS = ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"];

function isHeif(head: Uint8Array): boolean {
  const text = String.fromCharCode(...head.subarray(4, 12));
  return text.startsWith("ftyp") && HEIF_BRANDS.includes(text.slice(4));
}

export async function preparePicture(picture: Blob): Promise<PreparedPicture> {
  let head: Uint8Array;
  try {
    head = new Uint8Array(await picture.slice(0, 16).arrayBuffer());
  } catch {
    // A folder that was dropped, or a file that is gone by now.
    return { refused: "UNREADABLE" };
  }
  const type = pictureTypeOf(head);
  const photo = type === "jpeg" || isHeif(head);
  if (!type && !photo) return { refused: "PICTURE_TYPE_UNSUPPORTED" };
  if (!photo && picture.size <= PICTURE_MAX_BYTES) return { body: picture };
  const body = await redraw(picture, photo ? "image/jpeg" : "image/png");
  if (!body) return { refused: "UNREADABLE" };
  return body.size > PICTURE_MAX_BYTES ? { refused: "PICTURE_TOO_LARGE" } : { body };
}

/** The picture drawn again, its longer side at most `PICTURE_LONG_SIDE`; null when this browser cannot. */
async function redraw(picture: Blob, type: "image/jpeg" | "image/png"): Promise<Blob | null> {
  const url = URL.createObjectURL(picture);
  const canvas = document.createElement("canvas");
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    // Both are the size as a person sees it: the browser has turned the picture by its own note.
    const scale = Math.min(1, PICTURE_LONG_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const pen = canvas.getContext("2d");
    if (!pen) return null;
    if (type === "image/jpeg") {
      // A JPEG has no transparency, and what is missing would come out black.
      pen.fillStyle = "#ffffff";
      pen.fillRect(0, 0, canvas.width, canvas.height);
    }
    pen.imageSmoothingQuality = "high";
    pen.drawImage(image, 0, 0, canvas.width, canvas.height);
    const drawn = await new Promise<Blob | null>((done) => canvas.toBlob(done, type, JPEG_QUALITY));
    // A browser that cannot write the type writes a PNG instead, and an empty canvas writes nothing.
    return drawn?.type === type ? drawn : null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
    // An iPhone keeps the memory of a canvas until it is collected, and has little for canvases.
    canvas.width = canvas.height = 0;
  }
}
