/**
 * The files the harness serves from `/api/hosts/<id>/files/content`, in the shape the real route
 * answers (`FsFileView`: the agent's own reading — lines without their carriage returns or the final
 * newline, `bytes` the size on disk, `truncated` when it stopped early; measured on the code in
 * `agent/internal/fs/fs.go`). `disk` is what the file holds byte for byte, so a spec can compare.
 */
export interface Fixture { disk: string; lines?: string[]; bytes?: number; binary?: boolean; truncated?: boolean; error?: string }

const read = (disk: string, extra: Partial<Fixture> = {}): Fixture => ({
  disk,
  // What the agent does: drop one final "\n", split on "\n", drop "\r" at each line's end.
  lines: disk.replace(/\n$/, "").split("\n").map((line) => line.replace(/\r+$/, "")),
  bytes: new TextEncoder().encode(disk).length,
  ...extra,
});

/** A name with Hangul and spaces, written as escapes: the public repository holds no Korean prose. */
export const HANGUL_NAME = "\uD55C\uAE00 \uC774\uB984 with spaces.log";

/** A file whose preview holds only its first lines (`truncated`), while `disk` is all of it. */
const cut = (disk: string, extra: Partial<Fixture> = {}): Fixture => ({
  ...read(disk),
  lines: disk.split("\n").slice(0, 3),
  truncated: true,
  ...extra,
});

export const FIXTURES: Record<string, Fixture> = {
  "notes.md": read("# Title\n\nSome *words* and a list:\n\n- one\n- two\n\n    indented code\nlast line\n"),
  "plain.txt": read("alpha\n\n\nbeta  with  spaces\n"),
  "no-final-newline.txt": read("alpha\nbeta"),
  "blank-ends.txt": read("\n\nmiddle\n\n\n"),
  "crlf.txt": read("alpha\r\nbeta\r\n"),
  "unicode.txt": read("\u{1F600} smile\n\uC548\uB155\uD558\uC138\uC694\ntail\n"),
  "empty.txt": read(""),
  // A large file: the agent read its beginning and says so (`truncated`), `bytes` is the whole size.
  // The preview shows its first three lines; `disk` is the whole file the download route serves.
  "huge.log": cut("line one\nline two\nline three\nline four\nline five\n"),
  // Cut by line length: the agent keeps 500 characters of a line.
  "wide.log": cut(`${"x".repeat(2000)}\nsecond\n`, { lines: [`${"x".repeat(500)}`, "second"] }),
  // Past the cap: the sentence names the size and no request is made.
  "too-big.log": { disk: "", lines: ["only the start"], bytes: 30 * 1024 * 1024, truncated: true },
  // The download route answers 502 at the start, or dies half way, or is slow.
  "fail-start.log": cut("one\ntwo\nthree\n"),
  "fail-mid.log": cut("one\ntwo\nthree\n".repeat(2000)),
  "slow.log": cut("one\ntwo\nthree\nfour\n"),
  "other.log": cut("other\nfile\ncut\ntext\n"),
  [HANGUL_NAME]: cut("\uAC00\n\uB098\n\uB2E4\n\uB77C\n"),
  // A name the app previews as text whose content the agent found binary: the preview opens, there is nothing to copy.
  "binary.txt": { disk: "", lines: [], bytes: 2048, binary: true },
  "bundle.bin": { disk: "", lines: [], bytes: 2048, binary: true },
  "locked.txt": { disk: "", lines: [], bytes: 0, error: "openat locked.txt: permission denied" },
  "a-very-long-file-name-with-no-spaces-that-keeps-going-and-going-0123456789-abcdefghijklmnopqrstuvwxyz.md": read("# Long\n\nbody\n"),
};

export const LISTING = {
  path: "",
  home: "/home/example",
  dropped: 0,
  truncated: false,
  error: null,
  entries: [...Object.keys(FIXTURES), "pic.png", "paper.pdf", "sound.wav", "clip.webm"].map((name) => ({
    name, dir: false, symlink: false, size: FIXTURES[name]?.bytes ?? 100, modified: 1_700_000_000, mode: 0o644,
  })),
};
