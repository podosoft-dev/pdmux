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
const PATTERNS: Array<[RegExp, string]> = [
  // Every value of a URL's query.
  [/([?&][A-Za-z0-9_.~%[\]-]+)=[^&#\s'"]*/g, `$1=${MASK}`],
  // The password of `-u user:password` / `--user user:password`.
  [/((?:^|\s)(?:-u|--user)(?:=|\s*)['"]?[^\s:'"]+):[^\s'"]+/g, `$1:${MASK}`],
  // The value after `-p`, attached or after a space (a password for mysql, docker and others).
  [new RegExp(String.raw`((?:^|\s)-p)(\s*)(?!-)${VALUE}`, "g"), `$1$2${MASK}`],
  // The value of a JSON key that names a secret.
  [new RegExp(String.raw`("[^"\\]*${SECRET_NAME}[^"\\]*"\s*:\s*)"(?:[^"\\]|\\.)*"`, "gi"), `$1"${MASK}"`],
  // An address with credentials: scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, `$1${MASK}@`],
  // A secret header's value, to the end of its quote or line.
  [/\b((?:proxy-)?authorization|x-[a-z-]*(?:token|key|secret)|cookie|set-cookie)(\s*:\s*)[^'"\n]+/gi, `$1$2${MASK}`],
  // A flag that names a secret, with its value after `=` or a space.
  [new RegExp(String.raw`(--?[a-z0-9_-]*${SECRET_NAME}[a-z0-9_-]*)(=|\s+)${VALUE}`, "gi"), `$1$2${MASK}`],
  // NAME=value at the start of a word (an environment assignment, a setting).
  [/(^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=(?:"[^"]*"|'[^']*'|(?:\\[\s\S]|[^\s;&|)'"\\])*)/g, `$1$2=${MASK}`],
  // A random-looking word: a token with no name in front of it.
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g, MASK],
];

export function maskValues(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** An ask as a held step's output keeps it: its texts masked (`maskValues`). */
export function maskedAsk(ask: MuxAsk | null): MuxAsk | null {
  if (!ask) return null;
  return { ...ask, text: maskValues(ask.text), questions: ask.questions.map((question) => ({ ...question, text: maskValues(question.text) })) };
}
