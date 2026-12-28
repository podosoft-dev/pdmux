import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { REPLACEABLE_ICON_KEYS } from "@pdmux/core";
import { MARK_TEXT, MARKS } from "../../../packages/ui/src/components/identity-marks";
import { identityPictureMap } from "../src/lib/dashboard/identity-pictures";

const folder = fileURLToPath(new URL("../static/identity/", import.meta.url));
const notice = readFileSync(folder + "NOTICE.txt", "utf8");
/** A block of the notice is a file name on its own line and its indented lines. */
const blocks = new Map(notice.split("\n\n").slice(1).map((block) => {
  const [name = "", ...lines] = block.trim().split("\n");
  return [name, lines.map((line) => line.trim())];
}));

describe("the shipped pictures", () => {
  it("[TC-PDHOST-141] names every file in the notice with its source, terms and checksum", () => {
    const files = readdirSync(folder).filter((name) => name !== "NOTICE.txt").sort();
    expect([...blocks.keys()].sort()).toEqual(files);
    for (const file of files) {
      const lines = blocks.get(file) ?? [];
      expect(lines, file).toContain(`sha256: ${createHash("sha256").update(readFileSync(folder + file)).digest("hex")}`);
      for (const field of ["Source: https://", "Terms: "]) expect(lines.some((line) => line.startsWith(field)), `${file} ${field}`).toBe(true);
    }
  });
});

const luminance = (hex: string): number => {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4));
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};
const ratio = (one: string, two: string): number => {
  const [high = 0, low = 0] = [luminance(one), luminance(two)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
};

describe("the letter marks", () => {
  it("[TC-PDHOST-140] keep readable letters on a colour that shows on a light and on a dark screen", () => {
    expect([...MARKS.keys()]).toContain("ubuntu");
    for (const [key, { color }] of MARKS) {
      expect(ratio(MARK_TEXT, color), key).toBeGreaterThanOrEqual(4.5);
      for (const screen of ["#ffffff", "#0a0a0a"]) expect(ratio(color, screen), `${key} on ${screen}`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("the administrator's pictures", () => {
  it("[TC-PDHOST-144] gives each icon the address of its light and its dark picture", () => {
    const map = identityPictureMap([
      { key: "claude", theme: "dark", imageId: "d1" },
      { key: "claude", theme: "light", imageId: "l1" },
      { key: "ubuntu", theme: "light", imageId: "l2" },
    ]);
    expect(map.get("claude")).toEqual({ light: "/api/identity-icons/claude/light/l1", dark: "/api/identity-icons/claude/dark/d1" });
    expect(map.get("ubuntu")).toEqual({ light: "/api/identity-icons/ubuntu/light/l2" });
    expect(REPLACEABLE_ICON_KEYS).toEqual(expect.arrayContaining(["ubuntu", "bash", "claude", "tmux", "htop"]));
    for (const device of ["server", "laptop", "vm"]) expect(REPLACEABLE_ICON_KEYS).not.toContain(device);
  });
});
