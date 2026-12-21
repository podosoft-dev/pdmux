/**
 * A picture put into a terminal session: what the browser may send and what the server takes.
 *
 * The browser asks these before it sends, so that a person hears at once why a picture cannot go; the
 * server asks them again and decides (docs/FILE-TRANSFERS.md, "Pictures put into a session").
 */

/** The largest picture, in bytes. The web proxy stops a larger body first, at the same number. */
export const PICTURE_MAX_BYTES = 10 * 1024 * 1024;

/** Width times height. A small file can unfold into a huge picture in the memory of the CLI that reads it. */
export const PICTURE_MAX_PIXELS = 100_000_000;

export type PictureType = 'png' | 'jpeg' | 'webp';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];

const has = (bytes: Uint8Array, at: number, wanted: readonly number[]): boolean =>
	wanted.every((byte, index) => bytes[at + index] === byte);

/**
 * What a picture is by its first bytes, or null when it is none of the three a session takes. A name or a
 * declared type is never asked: a phone calls a HEIC photo `.png`, and an SVG is a document, not a picture.
 */
export function pictureTypeOf(bytes: Uint8Array): PictureType | null {
	if (has(bytes, 0, PNG)) return 'png';
	if (has(bytes, 0, JPEG)) return 'jpeg';
	if (has(bytes, 0, RIFF) && has(bytes, 8, WEBP)) return 'webp';
	return null;
}

/**
 * Every code the picture route refuses with, beside those of any request (a missing login, an invalid field): what a page
 * has a sentence for. `PAYLOAD_TOO_LARGE` is the web proxy's answer to the same size the server calls `PICTURE_TOO_LARGE`.
 */
export const PICTURE_REFUSALS = [
	'PICTURE_TYPE_UNSUPPORTED',
	'PICTURE_TOO_LARGE',
	'PAYLOAD_TOO_LARGE',
	'PICTURE_TOO_MANY_PIXELS',
	'PICTURE_BUSY',
	'RATE_LIMIT_EXCEEDED',
	'PICTURE_AGENT_TOO_OLD',
	'PICTURE_FOLDER_LINK',
	'PICTURE_FOLDER_FULL',
	'PICTURE_PATH_INVALID',
	'PICTURE_WRITE_FAILED',
	'PICTURE_TIMEOUT',
	'HOST_NOT_FOUND',
	'HOST_DISABLED',
	'HOST_OFFLINE',
	'HOST_FILES_BUSY',
	'SHARE_LEVEL_TOO_LOW',
	'API_KEY_FORBIDDEN',
] as const;
