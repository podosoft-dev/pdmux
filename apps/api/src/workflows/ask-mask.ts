import type { MuxAsk } from "@pdmux/protocol";

/**
 * A command or a question as a step keeps it, with the values that may be secrets replaced by
 * `***`: `NAME=value`, a value after a flag that names a secret (`--token x`, `--password=x`), the
 * value of an `Authorization:` or other secret header, and the user and password of an address.
 * What the command does stays readable; a person reads afterwards what the AI allowed.
 *
 * Also: every value of a URL's query, the password of `-u user:password`, the value after `-p`, the
 * value of a JSON key that names a secret, a value continued on the next line (`\`), and any
 * random-looking word: 24 or more of `A-Z a-z 0-9 _ -` holding a letter and a digit.
 *
 * ⚠ ON PURPOSE GREEDY. It also hides `PATH=…`, a harmless `--key-file x`, `?page=2`, the folder of
 * `mkdir -p`, a commit hash, a UUID and a long name with a number in it: a record a person can
 * still read beats a value a stranger can.
 */
const MASK = "***";
const SECRET_NAME = "(?:token|secret|password|passwd|pass|pwd|key|apikey|api-key|api_key|auth|credentials?|cookie|session)";
/** A value, quoted or bare; a backslash keeps the next character (a line break too) in it. */
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|(?:\\[\s\S]|[^\s'"\\])+)`;

/*
 * ⚠ EVERY STEP HERE IS LINEAR IN THE TEXT. An ask's text is up to 8 KiB of somebody else's words
 * and this runs on the server's main thread. A pattern that can start at every character of a
 * run and scan to the run's end is quadratic: `--?[a-z0-9_-]*token…` took 483 ms on 16 KiB of
 * dashes. The regular expressions left are those whose every start scans only up to the next
 * start; the four that were not are scanned by hand below and give exactly what their pattern
 * gave (the spec compares both on generated texts).
 */
const PATTERNS: Array<[RegExp, string]> = [
  // Every value of a URL's query.
  [/([?&][A-Za-z0-9_.~%[\]-]+)=[^&#\s'"]*/g, `$1=${MASK}`],
  // The password of `-u user:password` / `--user user:password`.
  [/((?:^|\s)(?:-u|--user)(?:=|\s*)['"]?[^\s:'"]+):[^\s'"]+/g, `$1:${MASK}`],
  // The value after `-p`, attached or after a space (a password for mysql, docker and others).
  [new RegExp(String.raw`((?:^|\s)-p)(\s*)(?!-)${VALUE}`, "g"), `$1$2${MASK}`],
];
const AFTER_HAND: Array<[RegExp, string]> = [
  // NAME=value at the start of a word (an environment assignment, a setting).
  [/(^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|(?:\\[\s\S]|[^\s;&|)'"\\])*)/g, `$1$2=${MASK}`],
  // A random-looking word: a token with no name in front of it. Starts only where a word starts.
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g, MASK],
];

const SECRET_IN = new RegExp(SECRET_NAME, "i");
const SECRET_WORDS = ["token", "secret", "password", "passwd", "pass", "pwd", "key", "apikey", "api-key", "api_key", "auth", "credential", "cookie", "session"];
const isSpace = (char: string): boolean => /\s/.test(char);
const isWordChar = (char: string): boolean => /[A-Za-z0-9_]/.test(char);
const isLetter = (char: string): boolean => /[A-Za-z]/.test(char);
const isSchemeChar = (char: string): boolean => /[A-Za-z0-9+.-]/.test(char);
const isHeaderChar = (char: string): boolean => /[A-Za-z-]/.test(char);
const isFlagChar = (char: string): boolean => /[A-Za-z0-9_-]/.test(char);
/** `\b` before a letter at `at`. */
const wordStarts = (text: string, at: number): boolean => at === 0 || !isWordChar(text.charAt(at - 1));

/** Replaces matches found by `find`, which is given where the last one ended (a `/g` replace's `lastIndex`). */
function replaceEach(text: string, find: (text: string, from: number) => { start: number; end: number; with: string } | null): string {
  let out = "";
  let copied = 0;
  for (let found = find(text, 0); found; found = find(text, copied)) {
    out += text.slice(copied, found.start) + found.with;
    copied = found.end;
  }
  return out + text.slice(copied);
}

const JSON_TAIL = /(\s*:\s*)"(?:[^"\\]|\\.)*"/y;
/** `("[^"\\]*SECRET[^"\\]*"\s*:\s*)"(?:[^"\\]|\\.)*"` → `$1"***"`: the value of a JSON key that names a secret. */
function jsonSecret(text: string, from: number): { start: number; end: number; with: string } | null {
  for (let quote = text.indexOf('"', from); quote >= 0; quote = text.indexOf('"', quote + 1)) {
    let close = quote + 1;
    while (close < text.length && text[close] !== '"' && text[close] !== "\\") close++;
    if (text[close] !== '"' || !SECRET_IN.test(text.slice(quote + 1, close))) continue;
    JSON_TAIL.lastIndex = close + 1;
    const tail = JSON_TAIL.exec(text);
    if (tail) return { start: quote, end: JSON_TAIL.lastIndex, with: `${text.slice(quote, close + 1)}${tail[1]}"${MASK}"` };
  }
  return null;
}

const USERINFO = /[^\s/@'"]+@/y;
/** `\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@` (any case) → `$1***@`: an address with credentials. */
function addressCredentials(text: string, from: number): { start: number; end: number; with: string } | null {
  for (let colon = text.indexOf("://", from); colon >= 0; colon = text.indexOf("://", colon + 1)) {
    let run = colon;
    while (run > from && isSchemeChar(text.charAt(run - 1))) run--;
    let start = run;
    while (start < colon && !(isLetter(text.charAt(start)) && wordStarts(text, start))) start++;
    if (start === colon) continue;
    USERINFO.lastIndex = colon + 3;
    if (USERINFO.test(text)) return { start, end: USERINFO.lastIndex, with: `${text.slice(start, colon + 3)}${MASK}@` };
  }
  return null;
}

const HEADER_NAMES = ["authorization", "proxy-authorization", "cookie", "set-cookie"];
const HEADER_TAIL = /(\s*:\s*)[^'"\n]+/y;
/** The secret word a header name ends with (`x-…-token`), or 0. */
function secretEnding(lower: string): number {
  for (const word of ["token", "key", "secret"]) if (lower.endsWith(word)) return word.length;
  return 0;
}
/**
 * `\b((?:proxy-)?authorization|x-[a-z-]*(?:token|key|secret)|cookie|set-cookie)(\s*:\s*)[^'"\n]+`
 * (any case) → `$1$2***`: a secret header's value. Every name is followed by `\s*:`, so it ends where
 * the run of letters and dashes before a colon ends; the earliest start in that run wins.
 */
function secretHeader(text: string, from: number): { start: number; end: number; with: string } | null {
  for (let colon = text.indexOf(":", from); colon >= 0; colon = text.indexOf(":", colon + 1)) {
    let end = colon;
    while (end > from && isSpace(text.charAt(end - 1))) end--;
    let run = end;
    while (run > from && isHeaderChar(text.charAt(run - 1))) run--;
    const lower = text.slice(run, end).toLowerCase();
    const ending = secretEnding(lower);
    for (let start = run; start < end; start++) {
      if (!isLetter(text.charAt(start)) || !wordStarts(text, start)) continue;
      const name = lower.slice(start - run);
      const named = name.length <= 19 ? HEADER_NAMES.includes(name) : false;
      if (!named && !(name.startsWith("x-") && ending > 0 && name.length - 2 >= ending)) continue;
      HEADER_TAIL.lastIndex = end;
      const tail = HEADER_TAIL.exec(text);
      if (!tail) break;
      return { start, end: HEADER_TAIL.lastIndex, with: `${text.slice(start, end)}${tail[1]}${MASK}` };
    }
  }
  return null;
}

const FLAG_TAIL = new RegExp(String.raw`(=|\s+)${VALUE}`, "y");
/**
 * `(--?[a-z0-9_-]*SECRET[a-z0-9_-]*)(=|\s+)VALUE` (any case) → `$1$2***`: a flag that names a secret.
 * The name is followed by `=` or a space, so it ends where its run of `A-Z a-z 0-9 _ -` ends, and
 * starts at the run's first dash that has a secret word after it.
 */
function secretFlag(text: string, from: number): { start: number; end: number; with: string } | null {
  let at = from;
  while (at < text.length) {
    while (at < text.length && !isFlagChar(text.charAt(at))) at++;
    let end = at;
    while (end < text.length && isFlagChar(text.charAt(end))) end++;
    const run = text.slice(at, end);
    const dash = run.indexOf("-");
    if (dash >= 0) {
      const lower = run.toLowerCase();
      const last = Math.max(...SECRET_WORDS.map((word) => lower.lastIndexOf(word)));
      if (last > dash) {
        FLAG_TAIL.lastIndex = end;
        const tail = FLAG_TAIL.exec(text);
        if (tail) return { start: at + dash, end: FLAG_TAIL.lastIndex, with: `${text.slice(at + dash, end)}${tail[1]}${MASK}` };
      }
    }
    at = end;
  }
  return null;
}

export function maskValues(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  out = replaceEach(out, jsonSecret);
  out = replaceEach(out, addressCredentials);
  out = replaceEach(out, secretHeader);
  out = replaceEach(out, secretFlag);
  for (const [pattern, replacement] of AFTER_HAND) out = out.replace(pattern, replacement);
  return out;
}

/** An ask as a held step's output keeps it: its texts masked (`maskValues`). */
export function maskedAsk(ask: MuxAsk | null): MuxAsk | null {
  if (!ask) return null;
  return { ...ask, text: maskValues(ask.text), questions: ask.questions.map((question) => ({ ...question, text: maskValues(question.text) })) };
}
