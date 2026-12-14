import { readFileSync } from "node:fs";

import { prepareMatch } from "@pdmux/core";

/**
 * Matches the regular expressions that a workflow's author or an outside input supplies, in a child
 * process that is killed when it takes too long.
 *
 * ⚠ WHY A PROCESS. `new RegExp(p).test(t)` is synchronous and the engine runs inside the API
 * process. A pattern like `a*a*b` on a few KiB of text takes seconds to forever, nothing can
 * interrupt it, and the text can come from a webhook. A worker thread does not help: on this
 * runtime ending a worker does not stop a match that is running in it, the thread keeps the CPU,
 * and every timeout leaves one more busy thread behind (measured). A process can be killed.
 *
 * ⚠ HOW. At most two children, started on the first pattern (never at construction), each reading
 * one request line at a time from its stdin and answering one line on its stdout. The pattern and
 * the text go over that pipe only: not in argv, the environment, a log or an error. The child's
 * source is the constant below, run as `bun --eval`, so there is no file to lose in a bundle, an
 * image or the desktop shell. A child tells the parent it is ready before it gets a request, so a
 * cold start (about 90 ms) is never counted in a pattern's deadline. On the deadline the child gets
 * SIGKILL, which it cannot ignore, and the verdict is given once the process is confirmed gone.
 * Children do not keep the parent alive. When a child cannot start, the step is `PATTERN_BUSY`:
 * nothing is ever matched on the main thread instead.
 *
 * The answer for a pattern that finishes is what `compareCondition` of `@pdmux/core` gives for the
 * same pattern and text: the same constructor, flags and cut, from the same `prepareMatch`.
 */

export const PATTERN_DEADLINE_MS = 250;
/** Children kept. Two, so a slow pattern does not hold every other run's condition behind it. */
export const PATTERN_WORKERS = 2;
/** Requests waiting for a child, all callers together, and per caller (one workflow). */
export const PATTERN_QUEUE_MAX = 64;
export const PATTERN_QUEUE_PER_KEY = 16;
/** The longest a request waits for a child before it is refused as busy. */
export const PATTERN_WAIT_MS = 5_000;
/** The longest a child may take to say it is ready. */
export const PATTERN_BEGIN_MS = 3_000;

/** A pattern that only waited for the CPU is waited for this long (wall time) before the step is called busy, not slow. */
export const PATTERN_HARD_MS = 2_000;
/** A child ends itself when one match has run this long (the hard limit plus a margin), whatever became of its parent. */
export const PATTERN_CHILD_LIMIT_MS = PATTERN_HARD_MS + 1_000;
/** Remembered timeouts, and for how long. */
export const PATTERN_REMEMBER_MAX = 256;
export const PATTERN_REMEMBER_MS = 10 * 60_000;
/**
 * Real timeouts a minute before patterns are refused without being run. One workflow that causes
 * too many is refused alone (the permanent answer: its author must write cheaper patterns). The
 * organization's larger budget answers busy, never the permanent timeout, so one workflow's
 * burst cannot fail a neighbour's step for good.
 */
export const PATTERN_WORKFLOW_BUDGET = 10;
export const PATTERN_ORG_BUDGET = 60;

export const PATTERN_BUDGET_MESSAGE =
  "Too many patterns of this workflow took too long in the last minute, so this one was stopped without being run. Write cheaper patterns, or wait a minute.";
export const PATTERN_TIMEOUT_MESSAGE =
  "The pattern took too long on this text, so the step was stopped. Write a cheaper pattern: anchor it with ^ and $, avoid repeating a group that already repeats (such as (a+)+), and avoid several .* in a row.";
export const PATTERN_BUSY_MESSAGE =
  "The server was busy evaluating patterns, so this step did not check anything. It is not an answer that the pattern did not match. Try the step again.";

export type PatternVerdict =
  | { ok: true; value: boolean; groups?: Record<string, string | undefined> }
  | { ok: false; code: "BAD_PATTERN" | "PATTERN_TIMEOUT" | "PATTERN_BUSY"; message: string };

export interface PatternEvaluator {
  /** Whether `new RegExp(pattern, flags)` finds the subject, as `compareCondition` reads a `matches`. `key` names the caller (a workflow): the queue is fair between callers. */
  test(key: string, pattern: string, flags: string, subject: string, org?: string): Promise<PatternVerdict>;
  /** The same under the same deadline, and the match's named groups too (`groups` is empty when the pattern names none, absent when it did not match). */
  exec(key: string, pattern: string, flags: string, subject: string, org?: string): Promise<PatternVerdict>;
  /** The `matches` operator of a condition: its limits and cut, then `test`. */
  matches(key: string, left: string, right: string, org?: string): Promise<PatternVerdict>;
  /** Kills the children and refuses what waits; resolves once every child is confirmed gone. */
  close(): Promise<void>;
  /** Children started and gone, and requests waiting; tests also read the real process. */
  stats(): { started: number; ended: number; alive: number; waiting: number };
}

export interface PatternEvaluatorOptions {
  workers?: number;
  deadlineMs?: number;
  queueMax?: number;
  queuePerKey?: number;
  waitMs?: number;
  beginMs?: number;
  /** The child's command line; tests make one that starts slowly, never starts or does not exist. */
  command?: string[];
  hardMs?: number;
  rememberMs?: number;
  /** How long the CPU of busy tries is added up (the timeout memory's time by default). */
  sumMs?: number;
  /** Real timeouts one workflow may cause in a minute, and one organization (all its workflows). */
  workflowBudget?: number;
  orgBudget?: number;
  /** Where the CPU time of a pid is read from; tests make it unreadable. */
  readCpu?: (pid: number) => number | null;
}

/** The watchdog thread of a child: ends the whole process when one match runs too long or the parent is no longer the parent. */
const WATCHDOG_SOURCE = `onmessage = (event) => {
  const cell = new BigInt64Array(event.data.cell);
  const { limit, parent } = event.data;
  const end = () => process.kill(process.pid, "SIGKILL");
  setInterval(() => {
    if (process.ppid !== parent) end();
    const began = Atomics.load(cell, 0);
    if (began !== 0n && Date.now() - Number(began) > limit) end();
  }, 50);
};`;

/**
 * What runs in a child: a ready line, then one answer line per request line.
 *
 * ⚠ THE CHILD BOUNDS ITSELF. A parent that is killed hard, ends without cleaning up, or reloads
 * under `bun --watch` leaves its child to run a stuck match for good. A watchdog thread (its own
 * thread, so it runs while the main one is inside the regex engine) ends the process when a match
 * has run past `limitMs`, or when the parent process id is no longer the one it started with.
 */
export function patternChildSource(limitMs: number = PATTERN_CHILD_LIMIT_MS): string {
  return `const decoder = new TextDecoder();
const cell = new BigInt64Array(new SharedArrayBuffer(8));
const watchdog = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(WATCHDOG_SOURCE)}], { type: "text/javascript" })));
watchdog.unref();
watchdog.postMessage({ cell: cell.buffer, limit: ${Math.floor(limitMs)}, parent: process.ppid });
let buffer = "";
process.stdout.write("R\\n");
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let at;
  while ((at = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    const req = JSON.parse(line);
    const { id, pattern, flags, subject } = req;
    let expression;
    try {
      expression = new RegExp(pattern, flags);
    } catch {
      process.stdout.write(JSON.stringify({ id, bad: true }) + "\\n");
      continue;
    }
    Atomics.store(cell, 0, BigInt(Date.now()));
    let answer;
    if (req.groups) {
      const found = expression.exec(subject);
      answer = { id, value: found !== null, groups: found ? { ...(found.groups ?? {}) } : undefined };
    } else {
      answer = { id, value: expression.test(subject) };
    }
    Atomics.store(cell, 0, 0n);
    process.stdout.write(JSON.stringify(answer) + "\\n");
  }
}`;
}

export const PATTERN_CHILD_SOURCE = patternChildSource();

/**
 * The command that starts a child: `bun --eval`, and nothing that a person who can write in a shared
 * folder could change. `--no-env-file` and `--config=/dev/null` stop Bun from reading a `.env` and
 * a `bunfig.toml` (which can name a `preload`, code that runs in the child and sees every pattern
 * and text), and the working folder is `/`, where Bun looks for a `package.json` and a
 * `tsconfig.json` and finds none. With an empty environment Bun finds no home or XDG folder, so no
 * global config. There is no folder of ours to lose, and nothing to clean up after a crash.
 */
export function patternChildCommand(source: string = PATTERN_CHILD_SOURCE): string[] {
  return [process.execPath, "--no-env-file", "--config=/dev/null", "--eval", source];
}

/** The CPU time, in ms, a process has used (user + system), or null where that cannot be read. */
export function readProcessCpuMs(pid: number): number | null {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ");
    if (!fields) return null;
    const ticks = Number(fields[11]) + Number(fields[12]);
    return Number.isFinite(ticks) ? ticks * 10 : null;
  } catch {
    return null;
  }
}

interface Waiting {
  key: string;
  pattern: string;
  flags: string;
  subject: string;
  groups: boolean;
  org: string;
  memory: string;
  resolve: (verdict: PatternVerdict) => void;
  timer: ReturnType<typeof setTimeout>;
}

type Child = ReturnType<typeof Bun.spawn>;

interface Slot {
  child: Child | null;
  ready: boolean;
  /** A child that is being killed: nothing is given to the slot until it is confirmed gone. */
  dying: boolean;
  /** A child died before it was ready: the slot rests until then, so a broken command is not a spin. */
  restUntil: number;
  bootTimer: ReturnType<typeof setTimeout> | null;
  current: {
    id: number;
    resolve: (verdict: PatternVerdict) => void;
    timer: ReturnType<typeof setTimeout>;
    sentAt: number;
    cpuAtSend: number | null;
    key: string;
    org: string;
    memory: string;
  } | null;
}

const busy = (): PatternVerdict => ({ ok: false, code: "PATTERN_BUSY", message: PATTERN_BUSY_MESSAGE });

export function createPatternEvaluator(options: PatternEvaluatorOptions = {}): PatternEvaluator {
  const deadlineMs = options.deadlineMs ?? PATTERN_DEADLINE_MS;
  const queueMax = options.queueMax ?? PATTERN_QUEUE_MAX;
  const queuePerKey = options.queuePerKey ?? PATTERN_QUEUE_PER_KEY;
  const waitMs = options.waitMs ?? PATTERN_WAIT_MS;
  const beginMs = options.beginMs ?? PATTERN_BEGIN_MS;
  const slots: Slot[] = Array.from({ length: options.workers ?? PATTERN_WORKERS }, () => ({
    child: null,
    ready: false,
    dying: false,
    restUntil: 0,
    bootTimer: null,
    current: null,
  }));
  const hardMs = options.hardMs ?? PATTERN_HARD_MS;
  const rememberMs = options.rememberMs ?? PATTERN_REMEMBER_MS;
  const sumMs = options.sumMs ?? rememberMs;
  const workflowBudget = options.workflowBudget ?? PATTERN_WORKFLOW_BUDGET;
  const orgBudget = options.orgBudget ?? PATTERN_ORG_BUDGET;
  const cpuOf = options.readCpu ?? readProcessCpuMs;
  /** CPU time (ms) that tries which ended as busy have already used, by the same hash: the sum decides "slow" across tries. */
  const spent = new Map<string, { ms: number; until: number }>();
  /** Patterns (with their text) that timed out, by hash, and when each is forgotten. */
  const remembered = new Map<string, number>();
  /** When each workflow's, and each organization's, recent real timeouts happened. */
  const timeouts = new Map<string, number[]>();
  const orgTimeouts = new Map<string, number[]>();
  /** Waiting requests by caller, and the order callers are served in: one request each in turn. */
  const queues = new Map<string, Waiting[]>();
  const turns: string[] = [];
  let waiting = 0;
  let nextId = 1;
  let started = 0;
  let ended = 0;
  let closed = false;
  const encoder = new TextEncoder();

  const settle = (slot: Slot, verdict: PatternVerdict): void => {
    const current = slot.current;
    if (!current) return;
    slot.current = null;
    clearTimeout(current.timer);
    current.resolve(verdict);
  };

  /** Ends a slot's child for good and answers what it held once the process is confirmed gone. */
  const kill = (slot: Slot, verdict: PatternVerdict | null): Promise<void> => {
    const child = slot.child;
    if (slot.bootTimer) clearTimeout(slot.bootTimer);
    slot.bootTimer = null;
    slot.ready = false;
    if (!child) {
      if (verdict) settle(slot, verdict);
      return Promise.resolve();
    }
    slot.dying = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    return child.exited.then(() => {
      if (slot.child === child) slot.child = null;
      slot.dying = false;
      ended++;
      if (verdict) settle(slot, verdict);
      if (!closed) pump();
    });
  };

  /** "have": a child is there; "wait": one is being ended; "none": none can be started now. */
  const attach = (slot: Slot): "have" | "wait" | "none" => {
    if (slot.child) return "have";
    if (slot.dying) return "wait";
    if (Date.now() < slot.restUntil) return "none";
    let child: Child;
    try {
      child = Bun.spawn(options.command ?? patternChildCommand(patternChildSource(hardMs + 1_000)), { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {}, cwd: "/" });
    } catch {
      slot.restUntil = Date.now() + 1_000;
      return "none";
    }
    started++;
    // An idle child must not keep the parent alive; shutdown kills it anyway.
    child.unref();
    slot.child = child;
    slot.ready = false;
    slot.bootTimer = setTimeout(() => {
      slot.restUntil = Date.now() + 1_000;
      void kill(slot, null);
    }, beginMs);
    void read(slot, child);
    void child.exited.then(() => {
      // A child that ended without being killed: what it held is not an answer, and it is replaced.
      if (slot.child !== child || slot.dying) return;
      slot.child = null;
      ended++;
      if (!slot.ready) slot.restUntil = Date.now() + 1_000;
      slot.ready = false;
      if (slot.bootTimer) clearTimeout(slot.bootTimer);
      slot.bootTimer = null;
      settle(slot, busy());
      if (!closed) pump();
    });
    return "have";
  };

  const read = async (slot: Slot, child: Child): Promise<void> => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let at: number;
        while ((at = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          if (slot.child !== child) return;
          answer(slot, line);
        }
      }
    } catch {
      // The pipe closed; the exit handler settles what the child held.
    }
  };

  const answer = (slot: Slot, line: string): void => {
    if (line === "R") {
      slot.ready = true;
      if (slot.bootTimer) clearTimeout(slot.bootTimer);
      slot.bootTimer = null;
      pump();
      return;
    }
    let message: { id?: number; bad?: boolean; value?: boolean; groups?: Record<string, string | undefined> };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    const current = slot.current;
    // A late answer for a request that is no longer the one the slot holds is not an answer to this one.
    if (!current || current.id !== message.id) return;
    // An answer, a match or none, ends the run of busy tries: what they used is not the pattern's.
    spent.delete(current.memory);
    settle(slot, message.bad === true ? { ok: false, code: "BAD_PATTERN", message: "The pattern is not a regular expression" } : { ok: true, value: message.value === true, ...(message.groups ? { groups: message.groups } : {}) });
    pump();
  };

  const take = (): Waiting | null => {
    // `turns` shrinks as it is walked, so count the callers first.
    for (let left = turns.length; left > 0; left--) {
      const key = turns.shift() as string;
      const queue = queues.get(key);
      const entry = queue?.shift();
      if (!queue || !entry) {
        queues.delete(key);
        continue;
      }
      if (queue.length > 0) turns.push(key);
      else queues.delete(key);
      waiting--;
      return entry;
    }
    return null;
  };

  /**
   * The wall-clock deadline came. "Too slow" means the pattern used its CPU budget, not that the
   * clock ran: a child that was starved of CPU (a busy host, a CPU quota) has used little, so it is
   * given more time, up to `hardMs`, and then called busy (tried again), never slow (permanent).
   * Where the CPU time cannot be read the wall clock decides.
   */
  const due = (slot: Slot, id: number): void => {
    const current = slot.current;
    if (!current || current.id !== id || !slot.child) return;
    const now = cpuOf(slot.child.pid);
    const tried = now !== null && current.cpuAtSend !== null ? now - current.cpuAtSend : null;
    // What earlier tries of this same pattern and text (same organization) already used counts too: a host that
    // never gives the CPU would otherwise call a slow pattern busy for ever, and the step would fail as busy.
    // Only busy tries since the last answer count (an answer or a timeout clears the sum), and an entry past its time is dropped.
    const before = spent.get(current.memory);
    if (before && before.until <= Date.now()) spent.delete(current.memory);
    const prior = before && before.until > Date.now() ? before.ms : 0;
    const used = tried === null ? null : tried + prior;
    // CPU time is counted in 10 ms ticks.
    if (used !== null && used < deadlineMs - 20) {
      if (performance.now() - current.sentAt >= hardMs) {
        spent.delete(current.memory);
        spent.set(current.memory, { ms: used, until: Date.now() + sumMs });
        if (spent.size > PATTERN_REMEMBER_MAX) spent.delete(spent.keys().next().value as string);
        void kill(slot, busy());
        return;
      }
      current.timer = setTimeout(() => due(slot, id), 25);
      return;
    }
    spent.delete(current.memory);
    remember(current.memory);
    noteTimeout(timeouts, current.key);
    noteTimeout(orgTimeouts, current.org);
    void kill(slot, { ok: false, code: "PATTERN_TIMEOUT", message: PATTERN_TIMEOUT_MESSAGE });
  };

  const remember = (memory: string): void => {
    remembered.delete(memory);
    remembered.set(memory, Date.now() + rememberMs);
    if (remembered.size > PATTERN_REMEMBER_MAX) remembered.delete(remembered.keys().next().value as string);
  };

  const recent = (map: Map<string, number[]>, name: string): number[] => {
    const cut = Date.now() - 60_000;
    const list = (map.get(name) ?? []).filter((at) => at > cut);
    if (list.length === 0) map.delete(name);
    else map.set(name, list);
    return list;
  };
  const noteTimeout = (map: Map<string, number[]>, name: string): void => {
    const list = recent(map, name);
    list.push(Date.now());
    map.set(name, list);
    // Names that stopped causing timeouts are forgotten, so the map stays small.
    if (map.size > 1_000) for (const other of [...map.keys()]) if (recent(map, other).length === 0) map.delete(other);
  };

  const pump = (): void => {
    if (closed) return;
    let hope = false;
    for (const slot of slots) {
      if (waiting === 0) return;
      const state = attach(slot);
      if (state !== "none") hope = true;
      if (slot.current || state !== "have" || !slot.ready || !slot.child) continue;
      const entry = take();
      if (!entry) return;
      clearTimeout(entry.timer);
      const id = nextId++;
      const child = slot.child;
      // The deadline starts when the request is sent to a child that is ready.
      const sentAt = performance.now();
      const timer = setTimeout(() => due(slot, id), deadlineMs);
      slot.current = { id, resolve: entry.resolve, timer, sentAt, cpuAtSend: cpuOf(child.pid), key: entry.key, org: entry.org, memory: entry.memory };
      try {
        const sink = child.stdin as { write(data: Uint8Array): number; flush(): unknown };
        // A large line can make `write` answer with a promise; when the child is gone it rejects, and that is the kill too.
        Promise.resolve(sink.write(encoder.encode(`${JSON.stringify({ id, pattern: entry.pattern, flags: entry.flags, subject: entry.subject, groups: entry.groups })}\n`))).catch(() => undefined);
        // A child killed before it read the whole line makes the flush fail; that is the kill, not news.
        Promise.resolve(sink.flush()).catch(() => undefined);
      } catch {
        void kill(slot, busy());
      }
    }
    // No child is there and none can start: waiting would only end as busy, so say so now.
    if (!hope) {
      for (let entry = take(); entry; entry = take()) {
        clearTimeout(entry.timer);
        entry.resolve(busy());
      }
    }
  };

  const test = (key: string, pattern: string, flags: string, subject: string, groups: boolean, org: string): Promise<PatternVerdict> => {
    if (closed) return Promise.resolve(busy());
    // The same pattern on the same text that already timed out is not run again (the hash keeps no text).
    const hasher = new Bun.CryptoHasher("sha256");
    // The organization is part of the key: another organization's answer says nothing about this one's texts.
    hasher.update(`${org}\0${groups ? "g" : "t"}\0${flags}\0${pattern}\0`);
    hasher.update(subject);
    const memory = hasher.digest("hex");
    const until = remembered.get(memory);
    if (until !== undefined) {
      if (until > Date.now()) return Promise.resolve({ ok: false, code: "PATTERN_TIMEOUT", message: PATTERN_TIMEOUT_MESSAGE });
      remembered.delete(memory);
    }
    // A workflow that keeps causing timeouts is refused, alone, for the rest of the minute: its author must write cheaper patterns.
    if (recent(timeouts, key).length >= workflowBudget) return Promise.resolve({ ok: false, code: "PATTERN_TIMEOUT", message: PATTERN_BUDGET_MESSAGE });
    // Over the organization's larger budget only a workflow that has itself timed out inside the window is held back,
    // and only with "try again later" (busy); a workflow with no timeout of its own is evaluated as usual and is
    // subject to this after its first one. So a workflow whose patterns are fast is never touched by others.
    // Worst case, CPU an organization can still spend a minute: 60 real timeouts of about 270 ms each (16 s) plus
    // one more (0.27 s) for every workflow that has none yet, on at most two children (a ceiling of 120 CPU-s a minute).
    if (recent(orgTimeouts, org).length >= orgBudget && recent(timeouts, key).length > 0) return Promise.resolve(busy());
    const queue = queues.get(key);
    if (waiting >= queueMax || (queue?.length ?? 0) >= queuePerKey) return Promise.resolve(busy());
    return new Promise<PatternVerdict>((resolve) => {
      const entry: Waiting = {
        key,
        pattern,
        flags,
        subject,
        groups,
        org,
        memory,
        resolve,
        timer: setTimeout(() => {
          const list = queues.get(key);
          const at = list?.indexOf(entry) ?? -1;
          if (!list || at < 0) return;
          list.splice(at, 1);
          waiting--;
          resolve(busy());
        }, waitMs),
      };
      if (queue) queue.push(entry);
      else {
        queues.set(key, [entry]);
        turns.push(key);
      }
      waiting++;
      pump();
    });
  };

  return {
    test: (key, pattern, flags, subject, org = key) => test(key, pattern, flags, subject, false, org),
    exec: (key, pattern, flags, subject, org = key) => test(key, pattern, flags, subject, true, org),
    async matches(key, left, right, org = key) {
      const prepared = prepareMatch(left, right);
      if (!prepared.ok) return prepared;
      return test(key, prepared.pattern, "", prepared.subject, false, org);
    },
    stats: () => ({ started, ended, alive: started - ended, waiting }),
    close() {
      closed = true;
      const gone: Array<Promise<void>> = [];
      for (const slot of slots) {
        const current = slot.current;
        slot.current = null;
        if (current) {
          clearTimeout(current.timer);
          current.resolve(busy());
        }
        gone.push(kill(slot, null));
      }
      for (const queue of queues.values()) {
        for (const entry of queue) {
          clearTimeout(entry.timer);
          entry.resolve(busy());
        }
      }
      queues.clear();
      turns.length = 0;
      waiting = 0;
      return Promise.all(gone).then(() => undefined);
    },
  };
}
