import { describe, expect, it } from "bun:test";
import { join } from "node:path";

const API = join(__dirname, "../..");
/** The files of the chats that read each other, and the first file outside them that reads them. */
const FILES = [
  "conversations/conversations.service", "conversations/outgoing", "conversations/retention", "conversations/session-match",
  "chat/chat-retention", "chat/chat.service",
];

describe("the chats' files", () => {
  // Each in a process of its own: in this one, whatever was loaded before hides the order.
  it.each(FILES)("[TC-PDCOORD-370] start whichever of them is read first: %s", async (file) => {
    const run = Bun.spawn([process.execPath, "-e", `await import("./src/${file}")`], { cwd: API, stdout: "ignore", stderr: "pipe" });
    const said = await new Response(run.stderr).text();
    expect([await run.exited, said]).toEqual([0, ""]);
  }, 30_000);
});
