import { describe, expect, it } from "bun:test";
import { sentCommand, typedInput } from "./desktop-typed-input.mjs";

const COMMAND = "Write-Output ('PDMUX_DESKTOP_' + 'READY')";
const REPLIES = ["\x1b[12;1R", "\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[0n", "\x1b[?2026;2$y", "\x1b[8;24;80t", "\x1b]10;rgb:ffff/ffff/ffff\x1b\\", "\x1bP>|xterm\x1b\\", "\x1b[I", "\x1b[O"];

describe("[TC-PDDESKTOP-065] the first-run check reads what was typed, not what the terminal answered", () => {
  it("passes with an answer before the command, inside it and after its Enter", () => {
    for (const reply of REPLIES) {
      const name = JSON.stringify(reply);
      expect(sentCommand(`${COMMAND}\r${reply}`, COMMAND), `${name} after Enter`).toBe(true);
      expect(sentCommand(`${COMMAND.slice(0, 9)}${reply}${COMMAND.slice(9)}\r`, COMMAND), `${name} inside`).toBe(true);
      expect(sentCommand(`${reply}${COMMAND}${reply}\r`, COMMAND), `${name} before Enter`).toBe(true);
    }
  });

  it("fails without Enter, with a key missing, or with a key after the command", () => {
    expect(sentCommand(COMMAND, COMMAND)).toBe(false);
    expect(sentCommand(`${COMMAND.replace("O", "")}\r`, COMMAND)).toBe(false);
    expect(sentCommand(`${COMMAND}\rx`, COMMAND)).toBe(false);
    expect(sentCommand(`${COMMAND}\x1b[A\r`, COMMAND)).toBe(false);
    expect(typedInput("\x1b[A\x1b[3~")).toBe("\x1b[A\x1b[3~");
  });
});
