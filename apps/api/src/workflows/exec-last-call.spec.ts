import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { SQL } from "bun";
import type { QueryRunner } from "typeorm";
import type { ExecResult } from "@pdmux/protocol";

import type { AuditEntry } from "../audit/audit-events";
import { AuditService } from "../audit/audit.service";
import { InitAuditLogs1720300000000 } from "../migrations/1720300000000-InitAuditLogs";
import { cleanEngineRuns, engineRun, flow, HOST, type EngineRun, type Json } from "./engine-run.fixture";

/** The last call of a long wait (`retry.pending`) in the audit log: written however the wait goes on, and before what ended it. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const MINUTE = 60_000;
/** The audit log itself, on a database of its own. */
async function auditLog(): Promise<{ sql: SQL; log: AuditService }> {
  const sql = new SQL(":memory:");
  const runner = { connection: { options: { type: "better-sqlite3" } }, query: (query: string): Promise<unknown> => sql.unsafe(query) };
  await new InitAuditLogs1720300000000().up(runner as unknown as QueryRunner);
  return { sql, log: new AuditService(sql, { dialect: "sqlite", enabled: () => Promise.resolve(true) }) };
}
const go = (config: Json = {}): Json => flow([{ id: "go", type: "host.exec", retry: { pending: { exitCodes: [75], everySec: 60, limitMinutes: 240 } }, config: { hostId: HOST, command: "go", ...config } }], [["start", "go"]]);

interface Row { exitCode: unknown; between: unknown }
/** The host answers `go` with these exit codes in turn and then with the last; `null` is a call nothing ever answers. `log` gets the rows as well. */
async function host(codes: Array<number | null>, log?: AuditService): Promise<{ f: EngineRun; rows: Row[]; pass(minutes: number): Promise<void> }> {
  const rows: Row[] = [];
  const written: Promise<void>[] = [];
  let count = 0;
  const f = await engineRun({
    audit: (entry: AuditEntry) => {
      if (entry.action !== "workflow.exec") return;
      rows.push({ exitCode: entry.metadata?.exitCode, between: entry.metadata?.alikeBetween ?? null });
      if (log) written.push(log.record(entry));
    },
    exec: {
      run: (_organizationId, _hostId, input) => {
        const exitCode = codes[Math.min(count++, codes.length - 1)]!;
        if (exitCode === null) return new Promise<ExecResult>(() => undefined);
        return Promise.resolve({ commandId: input.commandId ?? "", exitCode, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" } as ExecResult);
      },
    },
  });
  f.held = true;
  const settle = async (): Promise<void> => { for (let i = 0; i < 4; i++) { await f.settle(); await Bun.sleep(5); } };
  return {
    f, rows,
    async pass(minutes) {
      await settle();
      for (let minute = 0; minute < minutes; minute++) {
        f.clock.now += MINUTE;
        await settle();
        await f.sweep();
        await settle();
      }
      await Promise.all(written);
    },
  };
}
const said = (rows: readonly Row[]): string[] => rows.map(({ exitCode, between }) => `${String(exitCode)}${between === null ? "" : ` +${String(between)}`}`);

describe("the last call of a long wait in the audit log", () => {
  it("[TC-PDAUTO-563] is written when the next call gets no answer by its deadline and the command is sent again", async () => {
    const h = await host([75, 75, 75, null, 0]);
    const { id } = await h.f.start(go({ retryLost: true, execTimeoutMs: 10_000 }));
    await h.pass(8);
    expect((await h.f.run(id)).status).toBe("succeeded");
    expect(said(h.rows)).toEqual(["75", "75 +1", "0"]);
  });

  it("[TC-PDAUTO-563] is written once when no attempt is left either, and a person is asked", async () => {
    const h = await host([75, 75, 75, null]);
    const { id } = await h.f.start(go({ retryLost: true, execTimeoutMs: 10_000 }));
    await h.pass(60);
    expect((await h.f.run(id)).status).toBe("needs-attention");
    expect(said(h.rows)).toEqual(["75", "75 +1"]);
  });

  it("[TC-PDAUTO-565] comes before the answer that ended the wait in the list, which is ordered by when a row was written", async () => {
    const { sql, log } = await auditLog();
    try {
      // Two rows of one millisecond come in the order of their random ids, so once proves nothing.
      for (let time = 0; time < 12; time++) {
        const h = await host([75, 75, 0], log);
        const { id } = await h.f.start(go());
        await h.pass(2);
        expect((await h.f.run(id)).status).toBe("succeeded");
        for (const order of ["asc", "desc"] as const) {
          const { entries } = await log.list({ order, limit: 100 });
          const mine = entries.filter(({ metadata }) => metadata?.runId === id).map(({ metadata }) => ({ exitCode: metadata?.exitCode, between: metadata?.alikeBetween ?? null }));
          expect(said(order === "asc" ? mine : mine.reverse())).toEqual(["75", "75 +0", "0"]);
        }
      }
    } finally {
      await sql.close();
    }
  });
});
