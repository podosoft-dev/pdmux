import { cutText, TASK_TEXT_MAX } from "@pdmux/core";
import { maskValues } from "./ask-mask";

/**
 * The words a coding CLI wrote for the person who wrote an issue: the lines of a task's result
 * file after its first one, made fit to be quoted in a comment that goes out in public under the
 * user's account.
 *
 * ⚠ THE CLI READ A STRANGER'S TEXT BEFORE IT WROTE THESE. An issue can ask it to say anything,
 * so its words are treated as an attacker's: whatever they say, the comment that quotes them
 * calls nobody, acts on no other issue, shows no image, runs no HTML, hides nothing and links
 * nowhere. Everything below is a visible change a reader can still follow, never a hidden one:
 *
 * - values that may be secrets are masked as an ask's text is (`maskValues`), and so is a long run
 *   of letters and digits that holds both (a token, also one split over two lines), but a commit hash
 *   (7 to 12 hex digits, or 40: a run of 32 or more is a key);
 * - a path keeps only its last part (`…/calc.py`) where it starts from the root, the home, a drive,
 *   a Windows share (`\\server\share`) or a file address (`file://`), or climbs (`../`), whatever stands before it, and so does any word that passes through a home
 *   folder; the host's names and addresses, an IP address (v4 or v6) and an e-mail address become `…`;
 * - a link loses its scheme and `www.`, wherever they stand, and `//` is one `/`, so no tracker
 *   links it (`example.com/x` is plain text);
 * - HTML tags and comments go, with what a comment hid;
 * - of the characters nobody sees, only the joiners a script or an emoji needs stay (ZWNJ and ZWJ
 *   between letters, marks or emoji, the emoji presentation selector after an emoji); every other
 *   control, format, private-use or unassigned character goes, and so do the invisible letters;
 * - `@`, `#`, `[`, `]`, `<`, `>` become their full-width or angle look-alikes, which no
 *   tracker reads as a mention, a reference (`closes #12`), a link, an image or a tag, an `!`
 *   that touches the next character becomes `！` (Jira's `!image!`), and `GH-12` becomes `GH－12`;
 * - every run of white space is one space: no heading, list, table, code block or quote;
 * - the whole is cut at `CLI_WORDS_MAX` characters, counted in code points.
 *
 * Readable sentences in any language pass as they are ([TC-PDFLOW-699]).
 * Empty when nothing is left: the comment then says what it said before the CLI was asked.
 */
export const CLI_WORDS_MAX = 600;

/** What stands where something was taken out. */
const GONE = "…";

/** A joiner that joins nothing a script or an emoji needs: not between letters, marks or emoji. */
const LOOSE_JOINER = /(?<![\p{L}\p{M}\p{Extended_Pictographic}\u{FE0F}\u{1F3FB}-\u{1F3FF}])[\u200C\u200D]|[\u200C\u200D](?![\p{L}\p{M}\p{Extended_Pictographic}])/gu;
/** Every character nobody sees but white space and the joiners: control, format, private use, unassigned, lone surrogates. */
const UNSEEN = /(?![\t\n\r\u200C\u200D])[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu;
/** Letters and marks that draw nothing (Hangul fillers, the braille blank, Khmer inherent vowels, variation selectors but the emoji one). */
const BLANK_LETTERS = /[\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFE00-\uFE0E\uFFA0\u{E0100}-\u{E01EF}]/gu;
/** The emoji presentation selector where no emoji stands before it. */
const LOOSE_SELECTOR = /(?<![\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}])\uFE0F/gu;
/** An HTML comment, closed or running to the end: what it holds is hidden on the page, so it goes with it. */
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const HTML_TAG = /<\/?[A-Za-z][^<>]*>/g;
/** A scheme, wherever it stands (`_https://` is a link on GitHub too), then any `://` left. */
const SCHEME = /[A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/+|:\/\/+/g;
const WWW = /(?<![\p{L}\p{N}])www\./giu;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const HEX4 = "[0-9A-Fa-f]{1,4}";
/** Eight groups, or fewer around one `::`. `12:30:45` is a time: it has neither. */
const IPV6 = new RegExp(`(?<![\\p{L}\\p{N}_:.])(?:(?:${HEX4}:){7}${HEX4}|(?:${HEX4}(?::${HEX4}){0,6})?::(?:${HEX4}(?::${HEX4}){0,6})?)(?:%[A-Za-z0-9.]+)?(?![\\p{L}\\p{N}_:])`, "gu");
/** What a path runs to: not white space, a quote, a closing bracket or a separator. */
const PATH_BODY = "[^\\s\"'`”’)\\]},;<>|]*";
/**
 * A path from the root, from the home (`~`, `~/x`), from a Windows drive or share (`\\server`) or climbing (`../`), after
 * anything but a letter, a digit or `_ . -`: a space, `>`, `[`, `{`, `=`, a quote.
 * ⚠ `a/b`, `and/or` and `2/3` are not paths: a letter or a digit stands before the `/`.
 */
const PATH = new RegExp(String.raw`(^|[^\p{L}\p{N}_.\-])((?:~(?=[/\\\s]|$)|~[/\\]|\.\.[/\\]|\/(?=[^\s/])|[A-Za-z]:\\|\\\\(?=[^\s\\]))${PATH_BODY})`, "gu");
/** A file address (`file:///home/x`, `file://server/share/x`): made a path from the root before the scheme goes, which took the root's `/` with it. */
const FILE_URL = new RegExp(`(?<![A-Za-z0-9+.-])file:\\/\\/${PATH_BODY}`, "giu");
/** Any word that passes through a home folder, however it got there (`src/../../home/alice/x`). */
const HOME_WORD = new RegExp(`[^\\s"'\`”’()[\\]{},;<>|]*[/\\\\](?:home|Users|root)[/\\\\]${PATH_BODY}`, "gu");
/** A run of letters and digits as long as a token half, holding both. */
const LONG_RUN = /[A-Za-z0-9]{16,}/g;
/** A commit hash as git shows it: 7 to 12 hex digits, or all 40. Any other run of 32 or more is a hex key (`maskValues`). */
const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{7,12}|[0-9A-F]{40}|[0-9A-F]{7,12})$/;
/** A bare commit hash, of this repository or another: harmless, so `maskValues` does not see it (it masks any long run of letters and digits). */
const HASH_WORD = /(?<![A-Za-z0-9_-])(?:[0-9a-f]{40}|[0-9a-f]{7,12})(?![A-Za-z0-9_-])/g;
/** Where a bare hash waits while the rest is cleaned: private-use characters, which the text no longer holds. */
const HASH_HELD = /\uE000(\d+)\uE001/g;
const LOOK_ALIKES: Record<string, string> = { "@": "＠", "#": "＃", "[": "［", "]": "］", "<": "‹", ">": "›" };
const SPECIAL = /[@#[\]<>]/g;

function escaped(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A path as only its last part, behind `…/`; `…` alone when it has none. Trailing punctuation stays outside. */
function lastPart(path: string): string {
  const tail = /[.,:;!?]+$/.exec(path)?.[0] ?? "";
  const bare = path.slice(0, path.length - tail.length);
  const parts = bare.split(/[/\\]+/).filter((part) => part !== "" && part !== "~" && part !== "." && part !== ".." && !/^[A-Za-z]:$/.test(part));
  const last = parts[parts.length - 1];
  return `${last && parts.length > 0 && bare !== "~" ? `${GONE}/${last}` : GONE}${tail}`;
}

/** A long run that holds letters and digits both, but a commit hash, as a masked value. */
function tokenless(run: string): string {
  if (COMMIT_HASH.test(run)) return run;
  const digits = run.replace(/[^0-9]/g, "").length;
  return digits >= 2 && run.length - digits >= 2 ? "***" : run;
}

/**
 * `lines` (the result file's lines after the first) as a comment may quote them; `hostNames` are
 * the names and addresses of the host the CLI worked on, taken out wherever they stand as a word.
 */
export function cliWords(lines: readonly string[], hostNames: readonly string[] = []): string {
  let text = cutText(lines.join("\n"), TASK_TEXT_MAX);
  text = text.replace(HTML_COMMENT, " ").replace(LOOSE_JOINER, "").replace(UNSEEN, "").replace(BLANK_LETTERS, "").replace(LOOSE_SELECTOR, "").replace(HTML_TAG, " ");
  text = text.replace(/\s+/g, " ").trim();
  if (text === "") return "";
  const hashes: string[] = [];
  text = text.replace(HASH_WORD, (hash) => `\uE000${hashes.push(hash) - 1}\uE001`);
  // A hash that stood as a secret's value (`token=1a2b…`) went with it; only bare ones come back.
  text = maskValues(text).replace(LONG_RUN, tokenless);
  text = text.replace(FILE_URL, (url) => `/${url.slice("file:".length).replace(/^[/\\]+/, "")}`);
  text = text.replace(SCHEME, "").replace(WWW, "").replace(/\/{2,}/g, "/");
  text = text.replace(EMAIL, GONE).replace(IPV6, GONE).replace(IPV4, GONE);
  text = text.replace(PATH, (_match, before: string, path: string) => `${before}${lastPart(path)}`).replace(HOME_WORD, lastPart);
  // The longest first: `box.lan` goes whole before `box` could leave `….lan`.
  for (const name of [...hostNames].sort((a, b) => b.length - a.length)) {
    const word = name.trim();
    if (word.length < 3) continue;
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_.-])${escaped(word)}(?![A-Za-z0-9_-])`, "gi"), GONE);
  }
  // An entity first (`&#64;` is an @ on the page), then the characters a tracker reads as syntax.
  text = text.replace(/&(?=#?[A-Za-z0-9]+;)/g, "＆").replace(SPECIAL, (char) => LOOK_ALIKES[char] ?? char).replace(/!(?=\S)/g, "！").replace(/\bGH-(?=\d)/gi, "GH－");
  text = text.replace(HASH_HELD, (_held, index: string) => hashes[Number(index)] ?? GONE).replace(/\s+/g, " ").trim();
  const cut = cutText(text, CLI_WORDS_MAX);
  return cut.length < text.length ? `${cut.trimEnd()}${GONE}` : cut;
}
