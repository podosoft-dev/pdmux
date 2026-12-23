import { randomInt, randomUUID } from "node:crypto";
import { type DeviceSignIn } from "./cli-commands";
import { FIND_CLI } from "./cli-shell";

/**
 * How a device code gets here without staying on the host.
 *
 * ⚠ WHAT A JOB PRINTS IS WRITTEN TO A FILE ON THE HOST and kept there for a day (`docs/CONTRACTS.md` C6-9). So the CLI
 * runs behind a few lines of shell that print each of its characters added to one of a pad of random numbers. The pad is
 * made for one sign-in, goes in by standard input, which no file has, and is forgotten with it.
 *
 * Only what every `sh` has built in is used, so no command line shows the code or the pad.
 */

/** Printable ASCII and the escape character, in this order. Anything else is read as a blank. */
const LETTERS = `${Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("")}\u001b`;
const BASE = LETTERS.length + 1;
/** What is printed of a CLI's output: its first lines, each as far as this. */
const PAD_LINES = 60;
const PAD_LETTERS = 200;

/** `$1` the letters, `$2` the word that ends the output, `$3` an option to turn off where the CLI has it, `$4` variables to forget, then the command. */
const SCRIPT = String.raw`
A=$1 E=$2 W=$3 U=$4; shift 4
exec 3<&0 </dev/null
[ -z "$U" ] || unset $U
${FIND_CLI}
if [ -n "$W" ]; then case "$("$@" --help 2>/dev/null 3<&-)" in *"$W"*) set -- "$@" "$W=false" ;; esac; fi
{ "$@" 2>&1 3<&-; printf '\n%s%s\n' "$E" "$?"; } | {
  LC_ALL=C
  i=0
  while IFS= read -r l; do
    case $l in "$E"*) exit "${"$"}{l#"$E"}" ;; esac
    IFS= read -r p <&3 || continue
    o=
    while [ -n "$l" ] && [ -n "$p" ]; do
      r=${"$"}{l#?}; c=${"$"}{l%"$r"}; l=$r
      r=${"$"}{p#??}; k=${"$"}{p%"$r"}; p=$r
      n=${"$"}{A%%"$c"*}; n=$(( (${"$"}{#n} + 1$k - 100) % ${BASE} ))
      case $n in ?) n=0$n ;; esac
      o=$o$n
    done
    echo "$i:$o"
    i=$((i + 1))
  done
}`;

export class SignInOutput {
  private readonly pad = Array.from({ length: PAD_LINES }, () => Array.from({ length: PAD_LETTERS }, () => randomInt(BASE)));
  private text = "";

  /** The job's command, arguments and standard input. */
  command({ command, without, forget }: DeviceSignIn): { command: string; args: string[]; stdin: string } {
    return {
      command: "sh",
      args: ["-c", SCRIPT, "sh", LETTERS, `end-${randomUUID()}:`, without ?? "", forget.join(" "), ...command],
      stdin: this.pad.map((line) => `${line.map((n) => String(n).padStart(2, "0")).join("")}\n`).join(""),
    };
  }

  /** More of what the job printed; `from` 0 begins again. */
  take(seq: number, text: string): void {
    // Longer than all of the pad's lines is not the script's.
    this.text = ((seq === 0 ? "" : this.text) + text).slice(0, PAD_LINES * (PAD_LETTERS * 2 + 8));
  }

  /** What the CLI printed, its whole lines only: half a line can hold half a code. */
  lines(): string[] {
    return this.text.split("\n").slice(0, -1).flatMap((line) => {
      const found = /^(\d{1,3}):((?:\d\d)*)$/.exec(line);
      const pad = this.pad[Number(found?.[1])];
      if (!found || !pad) return [];
      const numbers = found[2]!.match(/\d\d/g) ?? [];
      return [numbers.map((n, i) => LETTERS[(Number(n) - (pad[i] ?? 0) + BASE) % BASE] ?? " ").join("")];
    });
  }
}

const COLOURS = new RegExp(String.raw`\u001b\[[0-?]*[ -/]*[@-~]|\u001b.?`, "g");
const CODE = /(?<![A-Za-z0-9-])[A-Z0-9]{4}-[A-Z0-9]{4,5}(?![A-Za-z0-9-])/;

/**
 * The code and the address in what a CLI printed. ⚠ A HOST'S WORDS: an address is one only on the site the table names,
 * over https, and without the parts that could carry something else.
 */
export function deviceCodeIn(lines: readonly string[], domain: string): { userCode: string | null; url: string | null } {
  const text = lines.map((line) => line.replace(COLOURS, "")).join("\n");
  let url: string | null = null;
  for (const [address] of text.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    if (!URL.canParse(address)) continue;
    const { protocol, host, username, password, origin, pathname } = new URL(address);
    if (protocol === "https:" && host === domain && username === "" && password === "") { url = `${origin}${pathname}`; break; }
  }
  return { userCode: CODE.exec(text.replace(/https?:\/\/\S+/g, " "))?.[0] ?? null, url };
}
