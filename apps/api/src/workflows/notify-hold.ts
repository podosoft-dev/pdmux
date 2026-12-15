import { LessThanOrEqual, type Repository } from "typeorm";

import { WorkflowNotifyMemory } from "./workflow.entity";

/**
 * A notify step's memory: when each key of a workflow last sent, and how many notifications it held back since.
 * `claimNotice` is the only reader and writer, so two runs reaching one key at once cannot both send.
 */

/** The most keys one workflow remembers; a key template can render to anything, so the table is bounded. */
export const NOTIFY_KEYS_MAX = 500;
/** How long a key is remembered after its last send: the ceiling of the interval, plus a day. */
export const NOTIFY_MEMORY_MS = (30 + 1) * 24 * 60 * 60_000;

export type NoticeClaim =
  | { kind: "send"; held: number; undo: () => Promise<void> }
  | { kind: "held"; lastSentAt: Date; held: number }
  | { kind: "full" };

/**
 * Decides whether the notification for `key` goes out now. With `readOnly` (a dry run) nothing is written: it says
 * what would happen.
 *
 * ⚠ THE CLAIM IS TAKEN BEFORE THE SEND, WITH A COMPARE-AND-SET ON THE LAST SEND'S TIME. Reading then writing would let two
 * steps both see "long ago" and both send. `undo` puts the previous state back when the send then fails.
 */
export async function claimNotice(
  repo: Repository<WorkflowNotifyMemory>,
  workflowId: string,
  key: string,
  intervalMs: number,
  now: Date,
  readOnly: boolean,
): Promise<NoticeClaim> {
  let lastError: unknown = null;
  // ⚠ A KEY IS HELD UNTIL ITS OWN INTERVAL ENDS, and only a key past that may make room: judging by this step's (shorter) interval would
  // push out a key that is still inside its own, and its next run would send a second notice inside it.
  const holdUntil = new Date(now.getTime() + intervalMs);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const row = await repo.findOne({ where: { workflowId, key } });
    if (!row) {
      const full = (await repo.count({ where: { workflowId } })) >= NOTIFY_KEYS_MAX;
      if (readOnly) {
        // A dry run says what a real run would do: on a full list that is a refusal, unless an old key could make room.
        if (full && !(await repo.findOne({ where: { workflowId, holdUntil: LessThanOrEqual(now) } }))) return { kind: "full" };
        return { kind: "send", held: 0, undo: async () => undefined };
      }
      try {
        await repo.insert({ workflowId, key, lastSentAt: now, holdUntil, held: 0 });
      } catch (error: unknown) {
        // Another step inserted the key first: look again.
        lastError = error;
        continue;
      }
      const forget = async (): Promise<void> => void (await repo.delete({ workflowId, key, lastSentAt: now }));
      // ⚠ COUNTED AFTER THE INSERT, not before: two steps counting 499 first would both insert and leave 501 behind. Over the cap, a
      // key whose own interval has passed makes room (it would be sent again anyway); otherwise this step gives its own row back.
      if ((await repo.count({ where: { workflowId } })) > NOTIFY_KEYS_MAX) {
        const old = await repo.findOne({ where: { workflowId, holdUntil: LessThanOrEqual(now) }, order: { holdUntil: "ASC" } });
        const made = old ? await repo.delete({ workflowId, key: old.key, holdUntil: old.holdUntil }) : null;
        if (!made?.affected) {
          await forget();
          return { kind: "full" };
        }
      }
      return { kind: "send", held: 0, undo: forget };
    }
    const elapsed = now.getTime() - row.lastSentAt.getTime();
    // ⚠ A LAST SEND IN THE FUTURE (a clock that was ahead) IS DUE, not recent: otherwise the key stays silent until that time.
    if (elapsed < 0 || elapsed >= intervalMs) {
      if (readOnly) return { kind: "send", held: row.held, undo: async () => undefined };
      const moved = await repo.update({ workflowId, key, lastSentAt: row.lastSentAt }, { lastSentAt: now, holdUntil, held: 0 });
      if (!moved.affected) continue;
      const before = row.lastSentAt;
      const holdBefore = row.holdUntil;
      const heldBefore = row.held;
      // ⚠ GIVEN BACK BY ADDING, never by writing the old number: a step held while this send was failing is one more to count.
      const undo = async (): Promise<void> => {
        await repo.createQueryBuilder().update().set({ lastSentAt: before, holdUntil: holdBefore, held: () => `"held" + ${Math.trunc(heldBefore)}` }).where('"workflowId" = :workflowId AND "key" = :key AND "lastSentAt" = :now', { workflowId, key, now }).execute();
      };
      return { kind: "send", held: row.held, undo };
    }
    if (readOnly) return { kind: "held", lastSentAt: row.lastSentAt, held: row.held + 1 };
    // ⚠ INCREMENTED IN THE DATABASE, never written back as `row.held + 1`: two held steps would both write the same number.
    const moved = await repo.increment({ workflowId, key, lastSentAt: row.lastSentAt }, "held", 1);
    if (!moved.affected) continue;
    return { kind: "held", lastSentAt: row.lastSentAt, held: (await repo.findOne({ where: { workflowId, key } }))?.held ?? row.held + 1 };
  }
  throw lastError ?? new Error("The notification's memory kept changing under the step");
}

/** Forgets the keys whose last send is older than the longest interval a step may ask for. */
export async function sweepNoticeMemory(repo: Repository<WorkflowNotifyMemory>, now: number): Promise<void> {
  await repo.createQueryBuilder().delete().where('"lastSentAt" < :before', { before: new Date(now - NOTIFY_MEMORY_MS) }).execute();
}
