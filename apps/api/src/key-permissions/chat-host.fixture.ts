import { Database } from "bun:sqlite";
import { until, type LiveApi, type Who } from "../testing/live-api";
import type { Json, KeyDoors } from "./key-doors.fixture";

/** A connected host with one native session in which claude waits for a prompt, for the tests of what a key may say to it. */
export async function chatHost(api: LiveApi, doors: KeyDoors, owner: Who, label: string) {
  const hostId = String((await doors.ok(owner, "POST", "/hosts", { label })).id);
  const token = String((await doors.ok(owner, "POST", `/hosts/${hostId}/tokens`, { name: "test" })).token);
  const sessionKey = crypto.randomUUID();
  const createdAt = Math.floor(Date.now() / 1000) - 60;
  const typed: Json[] = [];
  /** Every message handed to the CLI by its own means (`inlet`). */
  const handed: Json[] = [];
  let say: ((frame: Json) => void) | null = null;
  await api.connectAgent(token, undefined, {
    hello: {
      conversation: true, terminal: { nativeSessions: true, screenProtocol: 1, dispatch: true },
      aiPrograms: { checkedAt: createdAt, programs: [{ id: "claude", version: "2.0.0" }] },
    },
    frames: (frame, send) => {
      say = send;
      if (frame.type !== "dispatch") return;
      const dispatch = frame.dispatch as Json;
      (dispatch.inlet === true ? handed : typed).push(dispatch);
      const activity = { state: "busy", source: "hook", since: Math.floor(Date.now() / 1000) };
      send({ type: "dispatchResult", result: { commandId: dispatch.commandId, code: "ok", message: "", lines: [], activity } });
    },
  });
  /** A beat with the session as it now is, and the wait until the server has it. */
  const report = async (state = "idle", ask?: Json, takesPrompts?: boolean): Promise<void> => {
    if (!say && !(await until(() => say !== null))) throw new Error("the agent was not spoken to");
    const session = { name: `${label} agent`, backend: "native", sessionId: sessionKey, createdAt, attached: 0, windows: 1, activity: { state, source: "hook", program: "claude", since: Math.floor(Date.now() / 1000), ...(ask ? { ask } : {}), ...(takesPrompts === undefined ? {} : { takesPrompts }) } };
    say?.({ type: "heartbeat", heartbeat: { ts: Math.floor(Date.now() / 1000), sessions: [session] } });
    await Bun.sleep(150);
  };
  await report();
  return { hostId, sessionKey, typed, handed, report, target: { hostId, backend: "native", sessionKey, provider: "claude" } };
}

/** A message the host's CLI would have reported, put in the database: the test's agent runs no hooks. */
export function said(api: LiveApi, conversationId: string, role: "user" | "assistant", text: string): void {
  const db = new Database(api.databaseFile);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.query('INSERT INTO conversation_messages (id, conversationId, eventId, role, text, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), conversationId, crypto.randomUUID(), role, text, new Date().toISOString().replace("T", " ").replace("Z", ""));
  } finally { db.close(); }
}
