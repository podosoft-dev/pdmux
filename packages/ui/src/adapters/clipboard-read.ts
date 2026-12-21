/**
 * Reading the clipboard for the phone's Paste key: one question to the browser, one answer.
 *
 * A browser hands the clipboard only to something a person just did, so `readClipboard` asks at
 * once, before anything is awaited: call it in the event handler itself.
 *
 * ⚠ IT ASKS ONCE. Safari shows its own "Paste" bubble for every question, so a second read (text
 * first, then "is there a picture?") would make a person answer twice for one press. `read()` gives
 * both. For plain text it is no worse than `readText()`: in WebKit both want the same permission
 * once, look at the same items in the same order and take `text/plain` alone, and fetching the data
 * afterwards asks nobody (`Clipboard.cpp`, read 2026-12-20); in Chromium 151 and Chrome 157 both
 * want the same permission and gave the same text. `readText()` is for a browser without `read()`.
 *
 * ⚠ A REFUSAL AND A "NO" ARE THE SAME REJECTION. Safari's bubble tapped away rejects with a bare
 * `NotAllowedError`, exactly as when Safari never asked anybody; Chrome's question is the same. What
 * differs is the time: a refusal nobody was asked about is answered at once (0.4 to 14 ms in those
 * two, headless on Linux), and a person needs longer to see a question and turn it away. It matters,
 * because a person who just said no should not be met by another panel, and a person whose browser
 * never asks needs one.
 */

/** A rejection that took this many ms or more was a person's. */
export const ASKED_MS = 250;

export type ClipboardAnswer =
	| { kind: 'text'; text: string }
	/** A picture and no text. */
	| { kind: 'picture'; type: string; blob: Blob }
	/** Neither text nor a picture. */
	| { kind: 'nothing' }
	/** Not this time. `asked`: a person was asked and said no; otherwise the browser decided alone. */
	| { kind: 'refused'; asked: boolean }
	/** The page has no way to ask: plain http, or a browser that cannot read. */
	| { kind: 'unsupported' };

type Readable = Partial<Pick<Clipboard, 'read' | 'readText'>>;

/** Text wins over a picture: what is copied from a page or an office program is often both. */
async function ofItems(items: readonly Pick<ClipboardItem, 'types' | 'getType'>[]): Promise<ClipboardAnswer> {
	for (const item of items) {
		if (!item.types.includes('text/plain')) continue;
		const text = await (await item.getType('text/plain')).text();
		if (text) return { kind: 'text', text };
	}
	for (const item of items) {
		const type = item.types.find((one) => one.startsWith('image/'));
		if (type) return { kind: 'picture', type, blob: await item.getType(type) };
	}
	return { kind: 'nothing' };
}

export async function readClipboard(
	clipboard: Readable | undefined = typeof navigator === 'undefined' ? undefined : navigator.clipboard,
	now: () => number = () => performance.now(),
): Promise<ClipboardAnswer> {
	const since = now();
	try {
		if (typeof clipboard?.read === 'function') return await ofItems(await clipboard.read());
		if (typeof clipboard?.readText !== 'function') return { kind: 'unsupported' };
		const text = await clipboard.readText();
		return text ? { kind: 'text', text } : { kind: 'nothing' };
	} catch (error) {
		// Allowed, and there is nothing a page could be given.
		if (error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'DataError')) return { kind: 'nothing' };
		return { kind: 'refused', asked: now() - since >= ASKED_MS };
	}
}
