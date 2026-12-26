import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { until, type LiveApi, type Who } from "../testing/live-api";

/** One API key at both doors of the running API, REST and MCP, for the tests of what an extra permission opens. */

export type Json = Record<string, unknown>;
export interface Key { id: string; who: Who; text: string; name: string }
export interface Said { status: number; code: string | null; body: Json; text: string }

export const AT = "/account/api-key-permissions";
const DAY = 86_400_000;

export function keyDoors(api: LiveApi, owner: Who) {
  const ok = async (who: Who, method: string, path: string, body?: unknown): Promise<Json> => {
    const answer = await api.ask(who, method, path, body);
    if (answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${String(answer.code)}`);
    return answer.body;
  };
  const database = <T>(work: (db: Database) => T): T => {
    const db = new Database(api.databaseFile);
    try {
      db.run("PRAGMA busy_timeout = 5000");
      return work(db);
    } finally { db.close(); }
  };
  const audits = (action: string): Json[] =>
    database((db) => (db.query("SELECT metadata FROM audit_logs WHERE action = ? ORDER BY \"createdAt\"").all(action) as { metadata: string }[]).map(({ metadata }) => JSON.parse(metadata) as Json));
  return {
    ok,
    makeKey: async (tier: "read" | "write" | "admin" = "admin"): Promise<Key> => {
      const name = `${tier} ${crypto.randomUUID().slice(0, 8)}`;
      const made = await ok(owner, "POST", "/account/api-keys", { name, tier, scopes: [] });
      return { id: String(made.id), who: { "x-api-key": String(made.key) }, text: String(made.key), name };
    },
    give: async (key: Key, ...permissions: string[]): Promise<{ id: string; name: string }> => {
      const [held] = (await ok(owner, "POST", AT, { keyId: key.id, permissions, days: 7 })).permissions as { id: string; name: string }[];
      if (!held) throw new Error("nothing was given");
      return held;
    },
    /** The time of this giving ran out yesterday. */
    runOut: (id: string): void => {
      database((db) => db.query("UPDATE api_key_permissions SET \"expiresAt\" = ? WHERE id = ?").run(new Date(Date.now() - DAY).toISOString().replace("T", " ").replace("Z", ""), id));
    },
    audits,
    /**
     * The rows of `action`, waited for until `written` holds of them: a tool's row is written after its answer has gone.
     * After the wait they are given as they are, for the test to judge.
     */
    auditsOnce: async (action: string, written: (rows: Json[]) => boolean): Promise<Json[]> => {
      await until(() => written(audits(action)));
      return audits(action);
    },
    /** A tool as a coding CLI calls it: what it answered, or its refusal. */
    tool: async (key: Key, name: string, args: Json, headers: Record<string, string> = {}): Promise<Said> => {
      const client = new Client({ name: "live", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${api.port}/mcp`), { requestInit: { headers: { ...headers, authorization: `Bearer ${key.text}` } } }));
      try {
        const { content, isError } = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
        const text = content[0]?.text ?? "";
        if (isError) return { status: 0, code: /^([A-Z_]+):/.exec(text)?.[1] ?? null, body: {}, text };
        return { status: 200, code: null, body: JSON.parse(text) as Json, text };
      } finally { await client.close(); }
    },
    rest: async (key: Key, method: string, path: string, body?: unknown): Promise<Said> => {
      const answer = await api.ask(key.who, method, path, body);
      return { ...answer, code: answer.code ?? null, text: JSON.stringify(answer.body) };
    },
  };
}
export type KeyDoors = ReturnType<typeof keyDoors>;
