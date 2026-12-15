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
 * - values that may be secrets are masked as an ask's text is (`maskValues`);
 * - an absolute path or one in the home keeps only its last part (`…/calc.py`), and the host's
 *   names and addresses, an IP address and an e-mail address become `…`;
 * - a link loses its scheme (`example.com/x`, which no tracker links), so it is plain text;
 * - HTML tags and comments go, with what a comment hid; so do control, zero-width and
 *   direction characters;
 * - `@`, `#`, `[`, `]`, `<`, `>` become their full-width or angle look-alikes, which no
 *   tracker reads as a mention, a reference (`closes #12`), a link, an image or a tag, and
 *   `GH-12` becomes `GH－12`;
 * - every run of white space is one space: no heading, list, table, code block or quote;
 * - the whole is cut at `CLI_WORDS_MAX` characters, counted in code points.
 *
 * Empty when nothing is left: the comment then says what it said before the CLI was asked.
 */
export const CLI_WORDS_MAX = 600;

/** What stands where something was taken out. */
const GONE = "…";

/** Control characters but tab and line breaks, the soft hyphen, zero-width, joiner, direction and tag characters, the byte-order mark. */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ￰-￸]|[\u{e0000}-\u{e0fff}]/gu;
/** An HTML comment, closed or running to the end: what it holds is hidden on the page, so it goes with it. */
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const HTML_TAG = /<\/?[A-Za-z][^<>]*>/g;
const SCHEME = /\b[A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/+/g;
const WWW = /\bwww\./gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
/**
 * A path from the root, from the home (`~`, `~/x`) or from a Windows drive, where a word starts.
 * ⚠ `a/b` and `and/or` are not paths: one starts with a letter. A lone `/` is not one either.
 */
const PATH = /(^|[\s("'`“‘=:,])((?:~(?=[/\\\s]|$)|~[/\\]|\/(?=[^\s/])|[A-Za-z]:\\)[^\s"'`”’)\],;]*)/g;
const LOOK_ALIKES: Record<string, string> = { "@": "＠", "#": "＃", "[": "［", "]": "］", "<": "‹", ">": "›" };
const SPECIAL = /[@#[\]<>]/g;

function escaped(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A path as only its last part, behind `…/`; `…` alone when it has none. Trailing punctuation stays outside. */
function lastPart(path: string): string {
  const tail = /[.,:;!?]+$/.exec(path)?.[0] ?? "";
  const bare = path.slice(0, path.length - tail.length);
  const parts = bare.split(/[/\\]+/).filter((part) => part !== "" && part !== "~" && !/^[A-Za-z]:$/.test(part));
  const last = parts[parts.length - 1];
  return `${last && parts.length > 0 && bare !== "~" ? `${GONE}/${last}` : GONE}${tail}`;
}

/**
 * `lines` (the result file's lines after the first) as a comment may quote them; `hostNames` are
 * the names and addresses of the host the CLI worked on, taken out wherever they stand as a word.
 */
export function cliWords(lines: readonly string[], hostNames: readonly string[] = []): string {
  let text = cutText(lines.join("\n"), TASK_TEXT_MAX);
  text = text.replace(HTML_COMMENT, " ").replace(HIDDEN, "").replace(HTML_TAG, " ");
  text = text.replace(/\s+/g, " ").trim();
  if (text === "") return "";
  text = maskValues(text);
  text = text.replace(SCHEME, "").replace(WWW, "");
  text = text.replace(EMAIL, GONE).replace(IPV4, GONE);
  text = text.replace(PATH, (_match, before: string, path: string) => `${before}${lastPart(path)}`);
  // The longest first: `box.lan` goes whole before `box` could leave `….lan`.
  for (const name of [...hostNames].sort((a, b) => b.length - a.length)) {
    const word = name.trim();
    if (word.length < 3) continue;
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_.-])${escaped(word)}(?![A-Za-z0-9_-])`, "gi"), GONE);
  }
  // An entity first (`&#64;` is an @ on the page), then the characters a tracker reads as syntax.
  text = text.replace(/&(?=#?[A-Za-z0-9]+;)/g, "＆").replace(SPECIAL, (char) => LOOK_ALIKES[char] ?? char).replace(/\bGH-(?=\d)/gi, "GH－");
  text = text.replace(/\s+/g, " ").trim();
  const cut = cutText(text, CLI_WORDS_MAX);
  return cut.length < text.length ? `${cut.trimEnd()}${GONE}` : cut;
}
