/**
 * Finds the header values of a connection in what its server answered, and writes `HIDDEN_VALUE` in their place
 * (docs/WORKFLOWS.md §3.3). `connection-send.ts` is the one caller: every answer over a connection passes it.
 *
 * ⚠ LINEAR IN THE ANSWER, whatever the answer and the values are: the server writes the one and may know the other. All forms
 * of all values are looked for in one pass (Aho–Corasick) over the bytes, and in one more for each way the text is escaped.
 *
 * ⚠ ONLY A WHOLE VALUE IS EVER HIDDEN, NEVER THE BEGINNING OF ONE, also where an answer is cut. Who may write a part of an answer
 * (a comment on an issue) and reads what is left of it would otherwise see whether a beginning they guessed is right, and have the
 * value letter by letter. So more is read than is returned (`Hider.beyond`), all of it is searched, and it is cut afterwards.
 */

export const HIDDEN_VALUE = "[hidden]";

/**
 * The shortest text that is looked for, in bytes as it stands in the answer. ⚠ A SHORTER ONE IS NOT HIDDEN ON ITS OWN: it
 * would be found inside ordinary words and numbers. It is still hidden where it stands with its scheme (`Bearer x1`) or
 * its user name, and in base64, once that is this long. A credential of a host has to be as long (`HOST_CREDENTIAL_LIMITS`).
 */
export const HIDDEN_VALUE_MIN = 8;

/** An answer longer than this is searched in parts, and other work gets its turn between them. */
const PART = 1_048_576;
/** Bytes before a part that are read with it, so that an escape at its start is read as one. */
const LEAD = 64;
/**
 * The most bytes that one byte is taken to need in any of the `readings`: three escaped letters (`%XX`) within JSON within JSON
 * are 21, and a text of two bytes a letter has twice as many. A value written longer still may be missed where an answer is cut.
 */
const LONGEST_ESCAPE = 48;

/** What an API version and a list of media types look like. ⚠ JUDGED BY THE VALUE, never by the header's name: a secret may be stored under any. */
const MEDIA_TYPE = /^(?:\*|application|audio|image|multipart|text|video)\/(?:\*|[a-z0-9][a-z0-9.+-]{0,63})(?:\s*;\s*(?:q=[01](?:\.\d{1,3})?|charset=[a-z0-9-]{1,16}))*$/i;
const isPublic = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) || value.split(",").every((part) => MEDIA_TYPE.test(part.trim()));

// ---------------------------------------------------------------- what is looked for

/** `name=value` in a list of them, as cookies, schemes with parameters and addresses have it. */
const NAMED = /(?:^|[;,&?\s])([^\s=;,&?"]+)=("(?:[^"\\]|\\.)*"|[^\s;,&"]*)/g;
const unquoted = (text: string): string => (/^".*"$/.test(text) ? text.slice(1, -1).replace(/\\(.)/g, "$1") : text);

/** The name of a header, a scheme or a value that says a secret follows. `author` and `authority` do not. */
const SAYS_SECRET = /key|token|secret|pass|pwd|signature|sess|auth(?!or(?!iz))|cred|cookie|[cx]srf|(?:^|[^a-z])(?:pw|sig|sid|jwt|basic|bearer|digest)(?:$|[^a-z])/i;
/** What a cookie is stored with and no server is sent, copied along with it. */
const COOKIE_ATTRIBUTE = /^(?:path|domain|expires|max-age|samesite|secure|httponly|partitioned|priority)$/i;
/** A word as people write one, a year or a small number, `v3`. No random token of a useful length is made of these alone. */
const PLAIN_WORD = /^(?:[A-Z]{1,10}|(?:[A-Z]?[a-z]{1,14})(?:[A-Z][a-z]{2,14}){0,2}|\d{1,4}|v\d{1,2})$/;

/** Whether a text is a name, a path or words: `acme/app`, `api.example.com`, `Acme Platform`. */
function isPlain(text: string, spaces: boolean): boolean {
  const words = text.split(spaces ? /[\s/._:@~-]+/ : /[/._:@~-]+/).filter((word) => word !== "");
  return words.some((word) => /[a-z]{2}/i.test(word)) && words.every((word) => PLAIN_WORD.test(word));
}

/** What a text with percent escapes says, which is how a server reads a cookie. */
function decoded(text: string): string[] {
  if (!/%[0-9a-f]{2}/i.test(text)) return [];
  try {
    return [decodeURIComponent(text)];
  } catch {
    return [];
  }
}

/**
 * The parts of a value that are looked for alone, since a server may repeat one of them: what follows a scheme, each named value
 * and each cookie. ⚠ A PART THAT IS ORDINARY WORDS IS LEFT where nothing says that it is a secret: it would be missing from every
 * answer (`acme/app` of a cookie `repo`, "Platform" of an organization's name). The whole value is hidden all the same.
 */
function partsOf(header: string, sent: string): string[] {
  // Its words say which program asks.
  if (/^user-agent$/i.test(header)) return [];
  const cookies = /cookie/i.test(header);
  const parts: string[] = [];
  const add = (name: string, value: string): void => {
    if (cookies && COOKIE_ATTRIBUTE.test(name)) return;
    if (name === "" || SAYS_SECRET.test(name) || !isPlain(decoded(value)[0] ?? value, !cookies)) parts.push(value);
  };
  for (const [, name = "", value = ""] of sent.matchAll(NAMED)) add(name, unquoted(value));
  if (cookies) {
    for (const cookie of sent.split(";").map((one) => one.trim())) {
      const equals = cookie.indexOf("=");
      if (equals >= 0) add(cookie.slice(0, equals).trim(), unquoted(cookie.slice(equals + 1).trim()));
      else if (!COOKIE_ATTRIBUTE.test(cookie)) add("", cookie);
    }
  }
  const [, scheme = "", after] = /^([a-z][\w.-]*)[ \t]+(\S.*)$/i.exec(sent) ?? [];
  if (after !== undefined) add(SAYS_SECRET.test(header) ? header : scheme, after);
  return parts;
}

/** The texts of one header that are secret: the value, its parts, and what a Basic value holds. */
function secretsOf(name: string, value: string): Buffer[] {
  const sent = value.trim();
  if (sent === "" || isPublic(sent)) return [];
  const texts = [sent, ...partsOf(name, sent)].flatMap((text) => [text, ...decoded(text)]).filter((text) => !isPublic(text));
  // A header is sent as one byte a letter, and a server may repeat it as UTF-8.
  const secrets = texts.flatMap((text) => [Buffer.from(text, "latin1"), Buffer.from(text, "utf8")]);
  const [, basic] = /^basic[ \t]+(\S.*)$/i.exec(sent) ?? [];
  if (basic !== undefined) {
    const pair = Buffer.from(basic, "base64");
    const colon = pair.indexOf(":");
    secrets.push(pair, ...(colon < 0 ? [] : [pair.subarray(colon + 1)]));
  }
  // Of an answer's header each byte is read as a letter: a value that the server wrote there as UTF-8 has two for one.
  return secrets.flatMap((secret) => [secret, Buffer.from(secret.toString("latin1"), "utf8")]).filter(({ length }) => length > 0);
}

/** A secret as it may be written. The escaped forms are read back instead (`readings`), since a server may escape any letter. */
function formsOf(secret: Buffer): Buffer[] {
  const forms = [secret];
  // `+` for a space, as a form writes it.
  if (secret.includes(" ")) forms.push(Buffer.from(secret.toString("latin1").replaceAll(" ", "+"), "latin1"));
  const whole = secret.toString("base64");
  const encoded = [whole, whole.replace(/=+$/, "")];
  // Inside a longer base64 text it starts at one of three places: the letters that depend on nothing beside it.
  for (const before of [0, 1, 2]) {
    const text = Buffer.concat([Buffer.alloc(before), secret]).toString("base64");
    encoded.push(text.slice(Math.ceil((before * 8) / 6), Math.floor(((before + secret.length) * 8) / 6)));
  }
  for (const text of encoded) forms.push(Buffer.from(text), Buffer.from(text.replaceAll("+", "-").replaceAll("/", "_")));
  return forms;
}

/** All forms in one automaton. */
class Forms {
  private readonly byte: Uint8Array;
  private readonly child: Int32Array;
  private readonly sibling: Int32Array;
  /** The state of the longest end of this one that a form starts with. */
  private readonly fail: Int32Array;
  private readonly first = new Int32Array(256);
  /** The longest form that ends in a state; 0 for none. */
  readonly longest: Int32Array;
  readonly maxLength: number;

  constructor(forms: readonly Buffer[]) {
    const size = forms.reduce((sum, form) => sum + form.length, 1);
    this.maxLength = Math.max(...forms.map(({ length }) => length));
    this.byte = new Uint8Array(size);
    this.child = new Int32Array(size);
    this.sibling = new Int32Array(size);
    this.fail = new Int32Array(size);
    this.longest = new Int32Array(size);
    let states = 1;
    for (const form of forms) {
      let state = 0;
      for (const byte of form) {
        let next = this.under(state, byte);
        if (next === 0) {
          next = states++;
          this.byte[next] = byte;
          if (state === 0) this.first[byte] = next;
          else {
            this.sibling[next] = this.child[state]!;
            this.child[state] = next;
          }
        }
        state = next;
      }
      this.longest[state] = form.length;
    }
    // By depth, so that a shorter text's state is finished before one that ends with it.
    const queue = new Int32Array(states);
    let end = 0;
    for (const state of this.first) if (state !== 0) queue[end++] = state;
    for (let at = 0; at < end; at += 1) {
      const state = queue[at]!;
      if (this.longest[state] === 0) this.longest[state] = this.longest[this.fail[state]!]!;
      for (let next = this.child[state]!; next !== 0; next = this.sibling[next]!) {
        this.fail[next] = this.step(this.fail[state]!, this.byte[next]!);
        queue[end++] = next;
      }
    }
  }

  private under(state: number, byte: number): number {
    if (state === 0) return this.first[byte]!;
    let next = this.child[state]!;
    while (next !== 0 && this.byte[next] !== byte) next = this.sibling[next]!;
    return next;
  }

  step(from: number, byte: number): number {
    for (let state = from; ; state = this.fail[state]!) {
      const next = this.under(state, byte);
      if (next !== 0 || state === 0) return next;
    }
  }
}

// ---------------------------------------------------------------- where it is looked for

/** An answer, or what it says once its escapes are read. `from` and `to`: which bytes of the answer each byte came from; absent for itself. */
interface Text {
  bytes: Uint8Array;
  from?: Int32Array;
  to?: Int32Array;
}

/** What the escape at a place stands for and how many bytes it takes; null for none; `cut` when the text ends within it. */
type Escape = { is: Iterable<number>; length: number } | "cut" | null;

function hex(bytes: Uint8Array, at: number, digits: number): number {
  let value = 0;
  for (let nth = at; nth < at + digits; nth += 1) {
    const digit = Number.parseInt(String.fromCharCode(bytes[nth] ?? 0), 16);
    if (Number.isNaN(digit)) return -1;
    value = value * 16 + digit;
  }
  return value;
}

const BACKSLASH = 0x5c;
const PERCENT = 0x25;
const LETTER_U = 0x75;
const SHORT_ESCAPES = new Map([['"', '"'], ["\\", "\\"], ["/", "/"], ["b", "\b"], ["f", "\f"], ["n", "\n"], ["r", "\r"], ["t", "\t"]].map(([letter, is]) => [letter!.charCodeAt(0), [is!.charCodeAt(0)]]));

function jsonEscape(bytes: Uint8Array, at: number): Escape {
  if (bytes[at] !== BACKSLASH) return null;
  const letter = bytes[at + 1];
  if (letter === undefined) return "cut";
  const short = SHORT_ESCAPES.get(letter);
  if (short) return { is: short, length: 2 };
  if (letter !== LETTER_U) return null;
  if (at + 6 > bytes.length) return "cut";
  const unit = hex(bytes, at + 2, 4);
  if (unit < 0) return null;
  const low = unit >= 0xd800 && unit < 0xdc00 && bytes[at + 6] === BACKSLASH && bytes[at + 7] === LETTER_U ? hex(bytes, at + 8, 4) : -1;
  const pair = low >= 0xdc00 && low < 0xe000;
  return { is: Buffer.from(pair ? String.fromCharCode(unit, low) : String.fromCharCode(unit)), length: pair ? 12 : 6 };
}

function percentEscape(bytes: Uint8Array, at: number): Escape {
  if (bytes[at] !== PERCENT) return null;
  if (at + 3 > bytes.length) return "cut";
  const byte = hex(bytes, at + 1, 2);
  return byte < 0 ? null : { is: [byte], length: 3 };
}

/** No value has a NUL, and a text of two bytes a letter has one in each: without them it is the same text. */
const nul = (bytes: Uint8Array, at: number): Escape => (bytes[at] === 0 ? { is: [], length: 1 } : null);

/** `text` with its escapes read, or null when it has none. An escape that the end cuts is left out. */
function read(text: Text, mark: number, escape: (bytes: Uint8Array, at: number) => Escape): Text | null {
  const { bytes } = text;
  if (!bytes.includes(mark)) return null;
  // Nothing an escape stands for is longer than the escape.
  const out = new Uint8Array(bytes.length);
  const from = new Int32Array(bytes.length);
  const to = new Int32Array(bytes.length);
  let size = 0;
  const put = (byte: number, at: number, length: number): void => {
    out[size] = byte;
    from[size] = text.from?.[at] ?? at;
    to[size] = text.to?.[at + length - 1] ?? at + length;
    size += 1;
  };
  for (let at = 0; at < bytes.length; ) {
    const found = bytes[at] === mark ? escape(bytes, at) : null;
    if (found === "cut") break;
    if (found) for (const byte of found.is) put(byte, at, found.length);
    else put(bytes[at]!, at, 1);
    at += found?.length ?? 1;
  }
  return { bytes: out.subarray(0, size), from, to };
}

/** A text in every way it is read: as it is, as JSON, as JSON within JSON, and each of them percent-encoded. */
function* readings(bytes: Uint8Array): Generator<Text> {
  const plain = read({ bytes }, 0, nul) ?? { bytes };
  const json = read(plain, BACKSLASH, jsonEscape);
  for (const text of [plain, json, json && read(json, BACKSLASH, jsonEscape)]) {
    if (!text) continue;
    yield text;
    const decoded = read(text, PERCENT, percentEscape);
    if (decoded) yield decoded;
  }
}

/** Marks in `hidden` every byte that belongs to a form, and answers whether any does. */
function mark(forms: Forms, { bytes, from, to }: Text, hidden: Uint8Array): boolean {
  const starts: number[] = [];
  const ends: number[] = [];
  const add = (from: number, end: number): void => {
    let start = from;
    // Ends only grow: what this one reaches back over is part of it.
    while (starts.length > 0 && ends.at(-1)! >= start) {
      start = Math.min(start, starts.pop()!);
      ends.pop();
    }
    starts.push(start);
    ends.push(end);
  };
  let state = 0;
  for (let at = 0; at < bytes.length; at += 1) {
    state = forms.step(state, bytes[at]!);
    const length = forms.longest[state]!;
    if (length > 0) add(at + 1 - length, at + 1);
  }
  starts.forEach((start, nth) => hidden.fill(1, from?.[start] ?? start, to?.[ends[nth]! - 1] ?? ends[nth]!));
  return starts.length > 0;
}

// ---------------------------------------------------------------- what is written instead

const codes = (letters: string): ReadonlySet<number | undefined> => new Set([...letters].map((letter) => letter.charCodeAt(0)));
const NUMBER = codes("0123456789+-.eE");
const NUMBERS = codes("0123456789+-.eE, \t\r\n");
const SPACE = codes(" \t\r\n");
const ESCAPED_SPACE = codes("trn");
const BEFORE_VALUE = codes("[:,");
const AFTER_VALUE = codes("],}");
const QUOTE = 0x22;
/** JSON in a text in a text of JSON, and one more. A deeper place is written as this one, which leaves the outermost valid. */
const DEPTH_MAX = 3;

/** Of a quote after this many backslashes: how many texts of JSON it is in. Each of them reads two backslashes as one. */
const levelOfQuote = (slashes: number): number => (slashes % 2 === 0 ? 0 : 1 + levelOfQuote((slashes - 1) / 2));

/** The same of a quote written as `u0022` after them, or -1 where that is only these letters. */
function levelOfCode(slashes: number): number {
  if (slashes === 0) return -1;
  if (slashes % 2 === 1) return 1 + levelOfQuote((slashes - 1) / 2);
  const inner = levelOfCode(slashes / 2);
  return inner < 0 ? -1 : 1 + inner;
}

/** How many of the backslashes before a letter make an escape of it, `depth` texts deep. */
function slashesOfEscape(slashes: number, depth: number): number {
  for (let level = 0; level < depth && slashes >> level > 0; level += 1) if ((slashes >> level) % 2 === 1) return 1 << level;
  return 0;
}

/** Follows the quotes of JSON from the start of an answer, and says how many texts deep a place is. Places only grow. */
class Quotes {
  private at = 0;
  private open = 0;
  /** How deep it was before the last quote or escape, which a place may be within. */
  private before = 0;
  constructor(private readonly answer: Buffer) {}

  depth(place: number): number {
    const { answer } = this;
    while (this.at < place) {
      let end = this.at;
      while (answer[end] === BACKSLASH) end += 1;
      const slashes = end - this.at;
      const code = slashes > 0 && answer[end] === LETTER_U && answer.toString("latin1", end + 1, end + 5) === "0022";
      const level = answer[end] === QUOTE ? levelOfQuote(slashes) : code ? levelOfCode(slashes) : -1;
      this.before = this.open;
      if (level >= 0 && this.open >= level) this.open = this.open > level ? level : level + 1;
      this.at = end + (code ? 5 : 1);
    }
    return Math.min(this.at > place ? this.before : this.open, DEPTH_MAX);
  }

  /** Leaves out what stands from `start` to `end`: a value that is taken out opens and ends no text of JSON. */
  skip(start: number, end: number): void {
    this.depth(start);
    if (this.at > start) this.open = this.before;
    this.at = end;
  }
}

/** The number that these bytes are in, within `stretch`, and whether JSON has it as a value there, also JSON in a text of JSON. */
function numberAround(answer: Buffer, { from: kept, to }: Stretch, start: number, end: number): { start: number; end: number; isValue: boolean } {
  let [first, last] = [start, end];
  while (first > kept && NUMBER.has(answer[first - 1])) first -= 1;
  while (last < to && NUMBER.has(answer[last])) last += 1;
  let before = first - 1;
  for (;;) {
    if (before >= kept && SPACE.has(answer[before])) before -= 1;
    else if (before > kept && ESCAPED_SPACE.has(answer[before]) && answer[before - 1] === BACKSLASH) {
      before -= 1;
      while (before >= kept && answer[before] === BACKSLASH) before -= 1;
    } else break;
  }
  let after = last;
  for (;;) {
    let letter = after;
    while (letter < to && answer[letter] === BACKSLASH) letter += 1;
    if (letter >= to || !(letter === after ? SPACE : ESCAPED_SPACE).has(answer[letter])) break;
    after = letter + 1;
  }
  const alone = before < 0 && after >= answer.length;
  return { start: first, end: last, isValue: alone || (before >= kept && BEFORE_VALUE.has(answer[before]) && after < to && AFTER_VALUE.has(answer[after])) };
}

/** These bytes with all of an escape that they begin or end within, `depth` texts of JSON deep and within `stretch`: half of one is not JSON. */
function wholeEscapes(answer: Buffer, { from: kept, to }: Stretch, start: number, end: number, depth: number): { start: number; end: number } {
  const slashesBefore = (place: number): number => {
    let slashes = 0;
    while (place - slashes > kept && answer[place - slashes - 1] === BACKSLASH) slashes += 1;
    return slashesOfEscape(slashes, depth);
  };
  /** The `u` of an escape that is not over at `place`, or -1. */
  const codeOver = (place: number): number => {
    for (let at = place - 1; at >= Math.max(kept, place - 4); at -= 1) {
      if (at + 5 <= to && answer[at] === LETTER_U && slashesBefore(at) > 0 && hex(answer, at + 1, 4) >= 0) return at;
    }
    return -1;
  };
  const opened = codeOver(start);
  const first = opened < 0 ? start : opened;
  const slashes = slashesBefore(end);
  const closed = codeOver(end);
  let last = closed < 0 ? end : closed + 5;
  // ⚠ After an even row of backslashes a quote ends the outermost text, and one more backslash belongs to what follows it.
  if (slashes === 1 || (slashes > 1 && answer[end] !== QUOTE && answer[end] !== BACKSLASH)) last = end + (answer[end] === LETTER_U ? 5 : 1);
  return { start: first - slashesBefore(first), end: Math.min(last, to) };
}

/** A part of an answer that is written as something else. */
interface Piece {
  start: number;
  end: number;
  written: string;
}

/** A part of an answer, `to` not included. */
interface Stretch {
  from: number;
  to: number;
}

/** What is left of an answer between the pieces. */
function between(pieces: readonly Piece[], length: number): Stretch[] {
  const stretches: Stretch[] = [];
  let from = 0;
  for (const { start, end } of pieces) {
    if (start > from) stretches.push({ from, to: start });
    from = end;
  }
  if (from < length) stretches.push({ from, to: length });
  return stretches;
}

/**
 * A piece for each run of marked bytes. The runs are in the stretches, and no piece leaves the stretch of its run.
 * ⚠ `json`: JSON STAYS JSON. A step or a tracker's client reads it afterwards.
 */
function piecesOf(answer: Buffer, hidden: Uint8Array, stretches: readonly Stretch[], json: boolean): Piece[] {
  const pieces: Piece[] = [];
  const quotes = new Quotes(answer);
  let next = hidden.indexOf(1);
  let done = 0;
  for (const { from, to } of stretches) {
    if (next < 0) break;
    // What was taken out before says nothing about the rest, not even whether a quote was in it.
    if (json && from > done) quotes.skip(done, from);
    done = to;
    let kept = from;
    /** Where the last row of digits ends that is no value: another match in it is not looked at again. */
    let judged = 0;
    while (next >= 0 && next < to) {
      let start = next;
      let end = hidden.indexOf(0, start);
      if (end < 0) end = hidden.length;
      let written = HIDDEN_VALUE;
      if (json) {
        const marked = start;
        let digits = true;
        for (let at = start; digits && at < end; at += 1) digits = NUMBERS.has(answer[at]);
        const number = digits && start >= judged ? numberAround(answer, { from: kept, to }, start, end) : null;
        judged = Math.max(judged, number?.end ?? 0);
        const depth = quotes.depth(start);
        if (number?.isValue) {
          // All of the number goes, and a text takes its place, with the quotes that a text has there.
          ({ start, end } = number);
          const quote = `${"\\".repeat(2 ** depth - 1)}"`;
          written = `${quote}${HIDDEN_VALUE}${quote}`;
        } else if (depth > 0) ({ start, end } = wholeEscapes(answer, { from: kept, to }, start, end, depth));
        quotes.skip(marked, end);
      }
      pieces.push({ start, end, written });
      kept = end;
      next = hidden.indexOf(1, kept);
    }
  }
  return pieces;
}

/** The first `limit` bytes of the answer with its pieces written. One that begins before the limit is written as any other. */
function withPieces(answer: Buffer, pieces: readonly Piece[], limit: number): Buffer {
  const out: Uint8Array[] = [];
  let kept = 0;
  for (const { start, end, written } of pieces) {
    if (start >= limit) break;
    out.push(answer.subarray(kept, start), Buffer.from(written));
    kept = end;
  }
  if (kept < limit) out.push(answer.subarray(kept, limit));
  return Buffer.concat(out);
}

export interface Hider {
  /** How much of an answer is read past the place where it is cut: a value that begins before that place is then there to its end. */
  readonly beyond: number;
  /** The first `limit` bytes of `answer`. A value that runs over the limit is written as one that does not. */
  bytes(answer: Buffer, limit: number): Promise<Buffer>;
  text(text: string): string;
}

const firstOf = (answer: Buffer, limit: number): Buffer => (answer.length > limit ? answer.subarray(0, limit) : answer);

/** The forms of the values that each one entered: the persons' together, then each key's. */
function formsByOrigin(headers: Readonly<Record<string, string>>, enteredBy: ReadonlyMap<string, string>): Forms[] {
  const origins = new Map<string | undefined, Map<string, Buffer>>([[undefined, new Map()]]);
  for (const [name, value] of Object.entries(headers)) {
    const origin = enteredBy.get(name.toLowerCase());
    const distinct = origins.get(origin) ?? new Map<string, Buffer>();
    origins.set(origin, distinct);
    for (const form of secretsOf(name, value).flatMap(formsOf)) if (form.length >= HIDDEN_VALUE_MIN) distinct.set(form.toString("latin1"), form);
  }
  return [...origins.values()].filter(({ size }) => size > 0).map((distinct) => new Forms([...distinct.values()]));
}

/**
 * Hides the values of these headers. What has none of them comes back as it is. `enteredBy`: the API key that entered a header's
 * value, by the header's name in small letters; without one a person did.
 *
 * ⚠ THE PERSONS' VALUES FIRST, AND A KEY'S ONLY IN WHAT IS LEFT BETWEEN THEM. Whoever has a key chooses its value and reads the answers:
 * looked for together, a value that overlaps a person's would show by how much is gone what the person's begins or ends with. So
 * the search for a person's value does not know of the others, and a key's value is found only where it stands whole beside it.
 */
export function hiderOf(headers: Readonly<Record<string, string>>, enteredBy: ReadonlyMap<string, string> = new Map()): Hider {
  const origins = formsByOrigin(headers, enteredBy);
  /** The pieces of an answer, in order. It stops after each part, so that other work gets its turn. */
  function* search(answer: Buffer, json: boolean): Generator<undefined, Piece[]> {
    let pieces: Piece[] = [];
    let since = 0;
    for (const forms of origins) {
      const stretches = between(pieces, answer.length);
      const hidden = new Uint8Array(answer.length);
      let any = false;
      for (const { from, to } of stretches) {
        if (to - from < HIDDEN_VALUE_MIN) continue;
        // ⚠ BY ITSELF: what stands beyond the stretch is not read.
        const text = answer.subarray(from, to);
        const marks = hidden.subarray(from, to);
        for (let start = 0; start < text.length; start += PART) {
          if (since >= PART) {
            yield;
            since = 0;
          }
          const first = Math.max(0, start - LEAD);
          const last = Math.min(text.length, start + PART + forms.maxLength * LONGEST_ESCAPE);
          for (const reading of readings(text.subarray(first, last))) any = mark(forms, reading, marks.subarray(first, last)) || any;
          since += Math.min(PART, text.length - start);
        }
      }
      if (any) pieces = [...pieces, ...piecesOf(answer, hidden, stretches, json)].sort((a, b) => a.start - b.start);
    }
    return pieces;
  }
  return {
    // Of each origin: a value at the end of what one of them needs is then there whole as well.
    beyond: origins.reduce((sum, { maxLength }) => sum + maxLength * LONGEST_ESCAPE, 0),
    bytes: async (answer, limit) => {
      const searching = search(answer, true);
      let step = searching.next();
      while (!step.done) {
        await new Promise((resolve) => setImmediate(resolve));
        step = searching.next();
      }
      return step.value.length > 0 ? withPieces(answer, step.value, limit) : firstOf(answer, limit);
    },
    // An error's message or a header, which is short.
    text: (text) => {
      const answer = Buffer.from(text, "utf8");
      const searching = search(answer, false);
      let step = searching.next();
      while (!step.done) step = searching.next();
      return step.value.length > 0 ? withPieces(answer, step.value, answer.length).toString("utf8") : text;
    },
  };
}
