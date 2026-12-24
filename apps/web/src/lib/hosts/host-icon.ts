import type { HostIconInput, HostView } from "#lib/dashboard/types.js";

/** An untouched form must not overwrite a choice made elsewhere, especially an uploaded picture. */
export function iconChange(choice: HostIconInput, host?: HostView | null): HostIconInput {
  if (!choice.iconMode) return {};
  if (choice.iconMode === "auto" && (!host?.iconMode || host.iconMode === "auto")) return {};
  if (choice.iconMode === "preset" && host?.iconMode === "preset" && host.iconKey === choice.iconKey) return {};
  return choice;
}

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_SIDE = 4096;
const SIDE = 128;
type Picture = { image: string } | { error: "format" | "size" | "dimensions" | "decode" };

/** The file chooser's MIME filter is only a hint. In particular never hand an SVG to the image loader. */
function raster(file: File, header: Uint8Array): boolean {
  const signature = String.fromCharCode(...header);
  switch (file.type) {
    case "image/png": return signature.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg": return signature.startsWith("\xff\xd8\xff");
    case "image/webp": return signature.startsWith("RIFF") && signature.slice(8, 12) === "WEBP";
    default: return false;
  }
}

/** Keep the whole picture, centering non-square artwork on a transparent background. */
export async function readHostPicture(file: File): Promise<Picture> {
  if (file.size > MAX_SOURCE_BYTES) return { error: "size" };
  let url: string | undefined;
  try {
    if (!raster(file, new Uint8Array(await file.slice(0, 12).arrayBuffer()))) return { error: "format" };
    url = URL.createObjectURL(file);
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = reject;
      image.src = url!;
    });
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) return { error: "dimensions" };
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIDE;
    const context = canvas.getContext("2d");
    if (!context) return { error: "decode" };
    context.imageSmoothingQuality = "high";
    const scale = SIDE / Math.max(width, height);
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    context.drawImage(image, Math.floor((SIDE - w) / 2), Math.floor((SIDE - h) / 2), w, h);
    return { image: canvas.toDataURL("image/png") };
  } catch {
    return { error: "decode" };
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}
