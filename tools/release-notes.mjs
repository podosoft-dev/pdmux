#!/usr/bin/env bun
// Prints the `## <version>` section of CHANGELOG.md, for the GitHub release body.
//
// The repository takes no pull requests, so GitHub's generated notes are empty and the
// changelog is the only list of what a release changed. A missing or empty section
// fails the release step instead of publishing a body that says nothing.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The text under `## <version>`, up to the next `## ` heading, trimmed. */
export function releaseNotes(changelog, version) {
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  const heading = `## ${version.replace(/^v/, "")}`;
  const start = lines.findIndex((line) => line.trimEnd() === heading);
  if (start === -1) throw new Error(`CHANGELOG.md has no "${heading}" section`);
  let end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  if (end === -1) end = lines.length;
  const body = lines.slice(start + 1, end).join("\n").trim();
  if (body === "") throw new Error(`CHANGELOG.md's "${heading}" section is empty`);
  return body;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, file = "CHANGELOG.md"] = process.argv.slice(2);
  if (!version) {
    console.error("usage: release-notes.mjs <version> [CHANGELOG.md]");
    process.exit(2);
  }
  try {
    console.log(releaseNotes(readFileSync(file, "utf8"), version));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
