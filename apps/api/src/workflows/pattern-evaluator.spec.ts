import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { compareCondition } from "@pdmux/core";

import {
  createPatternEvaluator,
  PATTERN_BUSY_MESSAGE,
  PATTERN_DEADLINE_MS,
  PATTERN_CHILD_SOURCE,
  PATTERN_BUDGET_MESSAGE,
  PATTERN_TIMEOUT_MESSAGE,
  patternChildCommand,
  patternChildSource,
  type PatternEvaluator,
} from "./pattern-evaluator";

const made: PatternEvaluator[] = [];
const evaluator = (options?: Parameters<typeof createPatternEvaluator>[0]): PatternEvaluator => {
  const created = createPatternEvaluator(options);
  made.push(created);
  return created;
};
// No spec may leave a worker behind, and none may leave a fixture running when it fails or the fix under test is reverted.
const kept = new Set<number>();
const strays: number[] = [];
/**
 * Kills with SIGKILL every `--eval` child of this process that was not there when the file began, and returns their pids.
 * A fixture that ignores SIGTERM and spins (TC-PDFLOW-504) would otherwise run on after the suite, with the parent gone.
 */
async function killStrays(): Promise<number[]> {
  const found = (await childPids()).filter((pid) => !kept.has(pid));
  for (const pid of found) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  return found;
}
beforeAll(async () => {
  for (const pid of await childPids()) kept.add(pid);
});
afterEach(async () => {
  await Promise.all(made.splice(0).map((each) => each.close()));
  // Whatever close left running is a leak of the product (or of a fixture): end it, and remember it for the end.
  strays.push(...(await killStrays()));
});
afterAll(() => {
  expect(strays, "a child was still running after its evaluator was closed").toEqual([]);
});

/**
 * The pids of this process's children that are pattern children (a `--eval` run of the runtime),
 * read from the system, not from the evaluator's own counters. Other specs in the same run may
 * have children of their own; those are not ours to count.
 */
async function childPids(): Promise<number[]> {
  const result = Bun.spawnSync(["pgrep", "-P", String(process.pid)]);
  return new TextDecoder()
    .decode(result.stdout)
    .split("\n")
    .filter(Boolean)
    .map(Number)
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes("--eval");
      } catch {
        return false;
      }
    });
}

/** How much later than the deadline an answer may come: a kill, a message and a timer tick. */
// On a quiet machine a timeout ends within 400 ms of the deadline. On a busy one the design gives a starved child up to
// the hard limit (2 s) before it calls anything, so the bound follows the load instead of failing from load alone.
const MARGIN_MS = loadavg()[0] / cpus().length > 0.5 ? 2_000 : 400;

const slow = {
  // Measured with the real `compareCondition` on Bun 1.4: none of these finishes in 10 s at these sizes.
  "a*a*b": { pattern: "a*a*b", text: "a".repeat(8 * 1024) + "!" },
  // The outer dot-stars are dropped before matching (see simplifyMatchPattern); the middle ones are the slow part.
  ".*.*x": { pattern: ".*x.*.*.*y", text: "x".repeat(4 * 1024) + "!" },
  // Not `(a+)+$`: the engine gives that one up after a fixed number of steps and answers "no match", which takes about
  // 250 ms on a fast machine, so it is not over the deadline everywhere.
  "a*a*a*b": { pattern: "a*a*a*b", text: "a".repeat(8 * 1024) + "!" },
};

describe("the pattern evaluator", () => {
  it("[TC-PDFLOW-412] a slow pattern ends as PATTERN_TIMEOUT within the deadline plus a margin", async () => {
    const patterns = evaluator();
    for (const [name, { pattern, text }] of Object.entries(slow)) {
      const started = performance.now();
      const verdict = await patterns.matches("w", text, pattern);
      const took = performance.now() - started;
      expect(verdict, name).toEqual({ ok: false, code: "PATTERN_TIMEOUT", message: PATTERN_TIMEOUT_MESSAGE });
      expect(took, name).toBeGreaterThanOrEqual(PATTERN_DEADLINE_MS - 5);
      expect(took, name).toBeLessThan(PATTERN_DEADLINE_MS + MARGIN_MS);
    }
    // Nothing of the text or the pattern is in what the step says.
    expect(PATTERN_TIMEOUT_MESSAGE).not.toContain("a*a*b");
  }, 10_000);

  it("[TC-PDFLOW-413] the main thread keeps its timers while a slow pattern runs", async () => {
    const patterns = evaluator();
    let latest = performance.now();
    let worstGap = 0;
    const tick = setInterval(() => {
      const now = performance.now();
      worstGap = Math.max(worstGap, now - latest);
      latest = now;
    }, 10);
    const marks: number[] = [];
    const started = performance.now();
    setTimeout(() => marks.push(performance.now() - started), 100);
    const verdict = await patterns.matches("w", slow["a*a*b"].text, "a*a*b");
    clearInterval(tick);
    expect(verdict).toMatchObject({ ok: false, code: "PATTERN_TIMEOUT" });
    // A 100 ms timer set before the match fires at about 100 ms, not when the match is over.
    expect(marks).toHaveLength(1);
    expect(marks[0]).toBeLessThan(160);
    // And the 10 ms interval never starved: before this change the gap was the length of the match, seconds.
    expect(worstGap).toBeLessThan(80);
  }, 10_000);

  it("[TC-PDFLOW-414] an ordinary pattern answers exactly as compareCondition does", async () => {
    const patterns = evaluator();
    const cut = 64 * 1024;
    const astral = "a".repeat(cut - 1) + "\u{1F600}tail";
    const texts: Array<[string, string]> = [
      ["empty", ""],
      ["short", "Deploy finished: 3 passed"],
      ["multiline", "first\nsecond line\nthird"],
      ["beyond the cut", "x".repeat(cut) + "needle"],
      ["at the cut", "x".repeat(cut - 6) + "needle"],
      ["astral at the cut", astral],
      ["astral before the cut", "\u{1F600}".repeat(10) + "end"],
      ["long", "lorem ipsum dolor ".repeat(5_000)],
      ["a lone surrogate", "ab\ud83dcd"],
    ];
    const rights = [
      "",
      "^\\d+$",
      "passed",
      "^Deploy",
      "needle",
      "needle$",
      "^x+$",
      "^a+.$",
      "a$",
      "\\ud83d$",
      "\\ud83d\\ude00",
      "\\u{1F600}",
      "^a+\u{1F600}",
      "(?i)deploy",
      "(?<=a)b",
      "end$",
      "@[a-z]+\\.com",
      "error|fail|passed",
      "(",
      "[",
      "a{2,1}",
      "*",
      "x".repeat(256),
      "x".repeat(257),
    ];
    let compared = 0;
    for (const [name, text] of texts) {
      for (const right of rights) {
        const expected = compareCondition(text, "matches", right, (pattern, flags, subject) => new RegExp(pattern, flags).test(subject));
        const got = await patterns.matches("w", text, right);
        expect(got as unknown, `${name} / ${right.slice(0, 30)}`).toEqual(expected);
        compared++;
      }
    }
    expect(compared).toBe(texts.length * rights.length);
    // The same table includes both kinds of answer.
    expect((await patterns.matches("w", "needle", "needle")).ok && true).toBe(true);
    expect(await patterns.matches("w", "x", "(")).toMatchObject({ ok: false, code: "BAD_PATTERN" });
    expect(await patterns.matches("w", "x".repeat(cut) + "needle", "needle")).toEqual({ ok: true, value: false });
  }, 20_000);

  it("[TC-PDFLOW-415] the worker is replaced after it was killed", async () => {
    const patterns = evaluator({ workers: 1 });
    expect(await patterns.matches("w", "abc", "b")).toEqual({ ok: true, value: true });
    expect(patterns.stats()).toMatchObject({ started: 1, ended: 0, alive: 1 });
    const verdict = await patterns.matches("w", slow["a*a*b"].text, "a*a*b");
    expect(verdict).toMatchObject({ code: "PATTERN_TIMEOUT" });
    expect(patterns.stats()).toMatchObject({ started: 1, ended: 1, alive: 0 });
    // The next request makes a new one, and it answers.
    expect(await patterns.matches("w", "abc", "^a")).toEqual({ ok: true, value: true });
    expect(patterns.stats()).toMatchObject({ started: 2, ended: 1, alive: 1 });
  }, 10_000);

  it("[TC-PDFLOW-507] no child starts before the first pattern is matched, and one that is slow to start does not use up the deadline", async () => {
    const patterns = evaluator();
    // Building an evaluator (the engine's module does it once per process) starts nothing.
    expect(patterns.stats()).toMatchObject({ started: 0, alive: 0 });
    expect(await childPids()).toEqual([]);
    // A cold start is not the pattern's time: a child that spends 400 ms starting still gets all 250 ms for the match.
    const sluggish = evaluator({ workers: 1, command: [process.execPath, "--eval", `await Bun.sleep(400); ${PATTERN_CHILD_SOURCE}`] });
    const began = performance.now();
    expect(await sluggish.matches("w", "abc", "^a")).toEqual({ ok: true, value: true });
    expect(performance.now() - began).toBeGreaterThan(350);
    // A start that never ends is busy, not slow.
    const stuck = evaluator({ workers: 1, beginMs: 100, command: [process.execPath, "--eval", "setInterval(() => {}, 1000)"] });
    expect(await stuck.matches("w", "abc", "^a")).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
    // The real cold start, as measured on this machine, against the deadline: it is not inside it.
    const cold = evaluator();
    const first = performance.now();
    await cold.matches("w", "abc", "^a");
    // Measured at about 25 to 100 ms; the point is that the start (and a stuck one is 3 s) is not a timeout.
    expect(performance.now() - first).toBeLessThan(1_500);
  }, 10_000);

  it("[TC-PDFLOW-416] fifty evaluations at once with one slow among them all answer, the slow one as a timeout", async () => {
    const patterns = evaluator();
    const started = performance.now();
    const all = Array.from({ length: 50 }, (_unused, index) =>
      index === 7 ? patterns.matches("w", slow["a*a*b"].text, "a*a*b") : patterns.matches(`w${index % 5}`, `item ${index}`, `^item ${index}$`),
    );
    // 50 at once is more than the queue holds (64 in all, 16 for one caller): spread over five callers it fits.
    const verdicts = await Promise.all(all);
    const took = performance.now() - started;
    verdicts.forEach((verdict, index) => {
      if (index === 7) expect(verdict).toMatchObject({ ok: false, code: "PATTERN_TIMEOUT" });
      else expect(verdict, `evaluation ${index}`).toEqual({ ok: true, value: true });
    });
    // One worker is busy for one deadline; the other serves the rest.
    expect(took).toBeLessThan(PATTERN_DEADLINE_MS + MARGIN_MS + 500);
  }, 10_000);

  it("[TC-PDFLOW-417] a full queue is PATTERN_BUSY, which says it is not a no-match, and a wait is bounded", async () => {
    const full = evaluator({ workers: 1, queueMax: 3, queuePerKey: 2, deadlineMs: 600, waitMs: 5_000 });
    await full.matches("warm", "x", "x"); // children ready before the slow request, so it runs at once
    const hold = full.matches("a", slow["a*a*b"].text, "a*a*b");
    await Bun.sleep(50);
    // One runs; two wait for the caller `a`, a third from the same caller is over its share.
    const queued = [full.matches("a", "x", "x"), full.matches("a", "x", "x")];
    const over = await full.matches("a", "x", "x");
    expect(over).toEqual({ ok: false, code: "PATTERN_BUSY", message: PATTERN_BUSY_MESSAGE });
    expect(PATTERN_BUSY_MESSAGE).toMatch(/not an answer that the pattern did not match/);
    expect(PATTERN_BUSY_MESSAGE).toMatch(/Try the step again/);
    // Another caller still fits until the total is reached.
    const other = full.matches("b", "x", "x");
    expect(await full.matches("c", "x", "x")).toMatchObject({ code: "PATTERN_BUSY" });
    expect(await hold).toMatchObject({ code: "PATTERN_TIMEOUT" });
    expect(await Promise.all([...queued, other])).toEqual([
      { ok: true, value: true },
      { ok: true, value: true },
      { ok: true, value: true },
    ]);

    // A request that waits longer than the bound is refused rather than left to wait.
    // The slow one is given 1.5 s and 300 ms to be on the child before the other asks, so a loaded machine cannot let "b" in first.
    const waits = evaluator({ workers: 1, deadlineMs: 1_500, waitMs: 60 });
    await waits.matches("warm", "x", "x"); // the child is ready, so the slow request runs at once
    const busyOne = waits.matches("a", slow["a*a*b"].text, "a*a*b");
    await Bun.sleep(300);
    const started = performance.now();
    const refused = await waits.matches("b", "x", "x");
    expect(refused).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
    expect(performance.now() - started).toBeLessThan(200);
    expect(await busyOne).toMatchObject({ code: "PATTERN_TIMEOUT" });
  }, 15_000);

  it("[TC-PDFLOW-418] a burst of slow patterns from one workflow leaves another workflow's ordinary pattern answered within two deadlines", async () => {
    const patterns = evaluator();
    const burst = Array.from({ length: 16 }, () => patterns.matches("noisy", slow["a*a*b"].text, "a*a*b"));
    const started = performance.now();
    const ordinary = await patterns.matches("quiet", "all is well", "^all");
    const took = performance.now() - started;
    expect(ordinary).toEqual({ ok: true, value: true });
    // One request per caller in turn: it waits for at most one running match, not for sixteen.
    expect(took).toBeLessThan(2 * PATTERN_DEADLINE_MS + MARGIN_MS);
    const verdicts = await Promise.all(burst);
    expect(verdicts.every((verdict) => !verdict.ok && verdict.code === "PATTERN_TIMEOUT")).toBe(true);
  }, 15_000);

  it("[TC-PDFLOW-419] a worker that cannot start is PATTERN_BUSY, never the main thread, and close ends everything", async () => {
    const refusing = evaluator({ command: ["/nonexistent/pattern-child"] });
    const started = performance.now();
    // Matched on the main thread this would take seconds.
    const verdict = await refusing.matches("w", slow["a*a*b"].text, "a*a*b");
    expect(verdict).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
    expect(performance.now() - started).toBeLessThan(200);

    const patterns = evaluator();
    const running = patterns.matches("w", slow["a*a*b"].text, "a*a*b");
    const second = patterns.matches("w", slow[".*.*x"].text, slow[".*.*x"].pattern);
    // Both workers are busy now, so this one waits.
    const waiting = patterns.matches("w", "x", "x");
    await Bun.sleep(30);
    const closing = patterns.close();
    expect(await Promise.all([running, second, waiting])).toEqual([
      { ok: false, code: "PATTERN_BUSY", message: PATTERN_BUSY_MESSAGE },
      { ok: false, code: "PATTERN_BUSY", message: PATTERN_BUSY_MESSAGE },
      { ok: false, code: "PATTERN_BUSY", message: PATTERN_BUSY_MESSAGE },
    ]);
    await closing;
    expect(patterns.stats()).toMatchObject({ alive: 0, waiting: 0 });
    expect(await childPids()).toEqual([]);
    expect(await patterns.matches("w", "x", "x")).toMatchObject({ code: "PATTERN_BUSY" });
  }, 10_000);
});

describe("the pattern evaluator as a process", () => {
  const entry = join(__dirname, "pattern-evaluator.ts");
  const script = (source: string) => `
    import { createPatternEvaluator } from ${JSON.stringify(entry)};
    const patterns = createPatternEvaluator();
    ${source}
  `;
  const run = async (source: string, cwd = __dirname): Promise<{ code: number; out: string; ms: number }> => {
    const started = performance.now();
    const child = Bun.spawn([process.execPath, "--eval", script(source)], { cwd, stdout: "pipe", stderr: "pipe" });
    const killer = setTimeout(() => child.kill(), 8_000);
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(killer);
    return { code, out: out + err, ms: performance.now() - started };
  };

  it("[TC-PDFLOW-420] a process that never closes the evaluator still exits, and close ends the workers", async () => {
    const left = await run(`
      console.log(JSON.stringify([await patterns.matches("w", "a".repeat(8192) + "!", "a*a*b"), await patterns.matches("w", "abc", "b"), patterns.stats()]));
    `);
    expect(left.code).toBe(0);
    expect(left.ms).toBeLessThan(6_000);
    expect(JSON.parse(left.out)[0]).toMatchObject({ code: "PATTERN_TIMEOUT" });
    // Idle children do not hold the process: it ended with a child alive and no close.
    expect(JSON.parse(left.out)[2].alive).toBeGreaterThanOrEqual(1);

    const closed = await run(`
      const slowOne = patterns.matches("w", "a".repeat(8192) + "!", "a*a*b");
      await Bun.sleep(30);
      await patterns.close();
      console.log(JSON.stringify([await slowOne, patterns.stats()]));
    `);
    expect(closed.code).toBe(0);
    const [verdict, stats] = JSON.parse(closed.out);
    expect(verdict).toMatchObject({ code: "PATTERN_BUSY" });
    expect(stats).toMatchObject({ alive: 0 });
    // Gone at once, not after the deadline.
    expect(closed.ms).toBeLessThan(3_000);
  }, 20_000);

  it("[TC-PDFLOW-421] the compiled bundle matches under the deadline", async () => {
    const dir = await Bun.$`mktemp -d`.text().then((text) => text.trim());
    try {
      // As apps/api/scripts/build.mjs builds the server: one bundle for Bun, NODE_ENV left to the runtime.
      const built = await Bun.build({
        entrypoints: [entry],
        outdir: dir,
        target: "bun",
        define: { "process.env.NODE_ENV": "process.env.NODE_ENV" },
      });
      expect(built.success).toBe(true);
      const compiled = join(dir, "pattern-evaluator.js");
      // Run the output, not the sources, from a folder with no sources and no node_modules.
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-install",
          "--eval",
          `
          const { createPatternEvaluator } = await import(${JSON.stringify(compiled)});
          const patterns = createPatternEvaluator();
          let late = 0, last = performance.now();
          const tick = setInterval(() => { const now = performance.now(); late = Math.max(late, now - last); last = now; }, 10);
          const started = performance.now();
          const slow = await patterns.matches("w", "a".repeat(8192) + "!", "a*a*b");
          const took = performance.now() - started;
          const ordinary = await patterns.matches("w", "abc", "^a");
          clearInterval(tick);
          console.log(JSON.stringify({ slow, ordinary, took, late }));
          await patterns.close();
        `,
        ],
        { cwd: dir, stdout: "pipe", stderr: "pipe" },
      );
      const killer = setTimeout(() => child.kill(), 8_000);
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      clearTimeout(killer);
      expect(err).toBe("");
      expect(code).toBe(0);
      const result = JSON.parse(out);
      expect(result.slow).toMatchObject({ ok: false, code: "PATTERN_TIMEOUT" });
      expect(result.ordinary).toEqual({ ok: true, value: true });
      expect(result.took).toBeLessThan(PATTERN_DEADLINE_MS + MARGIN_MS);
      expect(result.late).toBeLessThan(80);
    } finally {
      await Bun.$`rm -rf ${dir}`.quiet();
    }
  }, 30_000);
});

/** The CPU time, in ms, a process has used, from the system: user + system ticks of /proc/<pid>/stat. */
function cpuMs(pid: number): number {
  try {
    const fields = require("node:fs").readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return (Number(fields[11]) + Number(fields[12])) * 10;
  } catch {
    return 0;
  }
}
const threads = (): number => Number(/Threads:\s+(\d+)/.exec(require("node:fs").readFileSync("/proc/self/status", "utf8"))?.[1]);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * The CPU time, in ms, of this process's pattern children: the ones there now, and the ones that have ended (the system adds a
 * child's time to its parent's `cutime` and `cstime` when it is reaped). Without the second part a child that ends while it is
 * measured reads as less than nothing: matches that were never stopped once came to -4290 ms.
 */
async function childrenCpuMs(): Promise<number> {
  const running = (await childPids()).reduce((sum, pid) => sum + cpuMs(pid), 0);
  const fields = readFileSync("/proc/self/stat", "utf8").split(") ")[1]!.split(" ");
  return running + (Number(fields[13]) + Number(fields[14])) * 10;
}
/** How many cores this process, and its pattern children, kept busy while `wait` ran: 1 is one core all the time. */
async function coresDuring(wait: () => Promise<unknown>): Promise<{ own: number; children: number }> {
  const childrenBefore = await childrenCpuMs();
  const ownBefore = process.cpuUsage();
  const started = performance.now();
  await wait();
  const took = performance.now() - started;
  const own = process.cpuUsage(ownBefore);
  return { own: (own.user + own.system) / 1000 / took, children: ((await childrenCpuMs()) - childrenBefore) / took };
}
/**
 * What separates "a match goes on" from "nothing does": one match that was not stopped keeps a whole core busy (measured: 1.0),
 * so the line is a third of one. Over three seconds that is 1000 ms. With everything stopped this process used 5 ms alone and
 * 129 ms once in the whole suite, which shares it, and the children 10 to 30 ms (the `pgrep` that lists them).
 */
const RUNNING_CORES = 1 / 3;

/** A child that behaves as the test says; it answers like the real one when it is told nothing odd. */
const scripted = (body: string): string[] => [
  process.execPath,
  "--eval",
  `process.stdout.write("R\\n"); let buf = ""; for await (const c of Bun.stdin.stream()) { buf += new TextDecoder().decode(c); let at; while ((at = buf.indexOf("\\n")) >= 0) { const req = JSON.parse(buf.slice(0, at)); buf = buf.slice(at + 1); ${body} } }`,
];

describe("a match that is stopped is stopped", () => {
  it("[TC-PDFLOW-451] after a timeout the child's process does not exist within 200 ms", async () => {
    const patterns = evaluator({ workers: 1 });
    await patterns.matches("w", "abc", "^a");
    const [pid] = await childPids();
    expect(pid).toBeGreaterThan(0);
    const verdict = await patterns.matches("w", slow["a*a*b"].text, "a*a*b");
    expect(verdict).toMatchObject({ code: "PATTERN_TIMEOUT" });
    const gone = performance.now();
    while (alive(pid as number) && performance.now() - gone < 200) await Bun.sleep(5);
    expect(alive(pid as number)).toBe(false);
    // The replacement answers, and it is a different process.
    expect(await patterns.matches("w", "abc", "^a")).toEqual({ ok: true, value: true });
    expect(await childPids()).not.toContain(pid as number);
  }, 10_000);

  it("[TC-PDFLOW-452] in the three idle seconds after five real timeouts neither this process nor its children use a third of a core", async () => {
    const patterns = evaluator();
    const [a, x, g] = [slow["a*a*b"], slow[".*.*x"], slow["a*a*a*b"]];
    // Five different texts: a text that already timed out is answered from memory, with no child. None ends
    // by itself within seconds, so every one of them would still be running if it were not stopped.
    const five = [g, x, a, { ...x, text: `x${x.text}` }, { ...a, text: `a${a.text}` }];
    for (const { pattern, text } of five) expect(await patterns.matches("w", text, pattern)).toMatchObject({ code: "PATTERN_TIMEOUT" });
    expect(patterns.stats().ended, "children stopped").toBe(5);
    // Measured at once: a match that goes on is ended by its own child 3 s after it began, and waiting first would miss it.
    const busy = await coresDuring(() => Bun.sleep(3_000));
    expect(busy.own, "this process").toBeLessThan(RUNNING_CORES);
    expect(busy.children, "its children").toBeLessThan(RUNNING_CORES);
    await patterns.close();
    // And closing leaves no process behind.
    expect(await childPids()).toEqual([]);
  }, 30_000);

  // The three below are about the measure of TC-PDFLOW-452: it sees what goes on, and it does not see a little work of the suite.
  it("[TC-PDAUTO-419] a child whose match is not stopped measures as running, also when it ends itself meanwhile", async () => {
    const child = Bun.spawn(patternChildCommand(patternChildSource(1_000)), { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {}, cwd: "/" });
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toBe("R\n");
    const { pattern, text } = slow["a*a*b"];
    const busy = await coresDuring(async () => {
      child.stdin.write(`${JSON.stringify({ id: 1, pattern, flags: "", subject: text })}\n`);
      await child.stdin.flush();
      await child.exited;
    });
    expect(child.signalCode).toBe("SIGKILL");
    expect(busy.children).toBeGreaterThan(RUNNING_CORES);
  }, 30_000);

  it("[TC-PDAUTO-420] a thread of this process that goes on measures as running", async () => {
    // It ends by itself: a thread that did not would keep its core through every spec after this one.
    const source = `postMessage("on"); const end = Date.now() + 1_200; while (Date.now() < end); postMessage("off");`;
    const thread = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    const said = (word: string): Promise<void> => new Promise((resolve) => thread.addEventListener("message", (event) => event.data === word && resolve()));
    const off = said("off");
    await said("on");
    const busy = await coresDuring(() => Bun.sleep(1_000));
    await off;
    thread.terminate();
    expect(busy.own).toBeGreaterThan(RUNNING_CORES);
  }, 30_000);

  it("[TC-PDAUTO-421] 300 ms of this process's own work in three idle seconds does not measure as running", async () => {
    const busy = await coresDuring(async () => {
      const rest = Bun.sleep(3_000);
      const from = process.cpuUsage();
      for (let used = process.cpuUsage(from); used.user + used.system < 300_000; used = process.cpuUsage(from));
      await rest;
    });
    // The work is in the measure (300 ms of 3 s is 0.1 of a core), and it is under the line.
    expect(busy.own).toBeGreaterThan(0.05);
    expect(busy.own).toBeLessThan(RUNNING_CORES);
  }, 30_000);

  // What this guards: no thread or child is left behind after 48 stopped matches (a timeout, or busy on a starved host). It does NOT
  // guard the deadline: with the deadline timer removed the child's own 3 s stop answers busy and this still passes. The deadline is
  // guarded by TC-PDFLOW-412 and 508 (quiet host) and TC-PDFLOW-588 (wall clock only, so load cannot widen it).
  it("[TC-PDFLOW-454] after 24 stopped matches, and 24 more, the threads and child processes do not keep growing", async () => {
    const patterns = evaluator();
    // Both children running and settled: that is the idle count.
    await Promise.all([patterns.matches("w", "abc", "^a"), patterns.matches("w2", "abc", "^a")]);
    await Bun.sleep(300);
    const idleThreads = threads();
    // Each text differs, so the remembered timeouts do not answer in place of a child; each organization stays under its budget.
    const batch = async (round: number): Promise<number> => {
      const results = await Promise.all(Array.from({ length: 24 }, (_, at) => patterns.matches(`w${at % 3}`, `${"a".repeat(8 * 1024 + round * 40 + at)}!`, "a*a*b", `org${round}-${at}`)));
      // Under load a child can be starved of CPU and answer busy, which is the design's answer too: what is counted is that nothing waits or stays.
      expect(results.filter((verdict) => !verdict.ok && (verdict.code === "PATTERN_TIMEOUT" || verdict.code === "PATTERN_BUSY")).length).toBe(24);
      await Bun.sleep(500);
      expect((await childPids()).length).toBeLessThanOrEqual(2);
      return threads();
    };
    const first = await batch(0);
    const second = await batch(1);
    // The runtime's own pools grow once (measured: +8); a thread left behind per timeout would be 24 more (the worker version: 47 in all).
    expect(first).toBeLessThanOrEqual(idleThreads + 12);
    expect(second).toBeLessThanOrEqual(first + 2);
    await patterns.close();
    expect(await childPids()).toEqual([]);
  }, 60_000);
});

describe("patterns no count of repeats catches", () => {
  // Reviewed on another branch: `?` and `|` are not counted, so only the deadline protects.
  // Each shape costs far more than the 250 ms deadline on any machine. Measured with one bare `test()` in a fresh runtime:
  // pairs with dot-stars took 4.1 s at 200 emoji and grow about n^3, so 600 is nearly 2 minutes; the alternation took 0.36 s at
  // 23 repeats, the earlier size, which a quicker CI runner finished inside the deadline, and it grows about 2.2 times per
  // repeat, so 32 is about 7 minutes. Both new sizes were still running after 20 s.
  const shapes: Array<[string, string, string]> = [
    ["optional runs", `${"(?:a?a?a?a?a?a?a?a?a?a?)?".repeat(3)}b`, "a".repeat(40)],
    ["optional pairs, then dot-stars", `${"(?:\\s?\\S?\\s?\\S?)?".repeat(4)}.*.*x`, "😀".repeat(600)],
    ["alternation only", `${"(?:a|aa)".repeat(32)}b`, "a".repeat(64)],
  ];
  it("[TC-PDFLOW-508] each ends at the deadline with the child gone", async () => {
    const patterns = evaluator({ workers: 1 });
    await patterns.test("w", "^a", "", "abc");
    for (const [name, pattern, text] of shapes) {
      const [pid] = await childPids();
      const began = performance.now();
      const verdict = await patterns.test("w", pattern, "", text);
      expect(verdict, name).toMatchObject({ ok: false, code: "PATTERN_TIMEOUT" });
      expect(performance.now() - began, name).toBeLessThan(PATTERN_DEADLINE_MS + MARGIN_MS);
      expect(alive(pid as number), name).toBe(false);
      await patterns.test("w", "^a", "", "abc");
    }
  }, 20_000);

  it("[TC-PDFLOW-509] exec gives the named groups under the same deadline", async () => {
    const patterns = evaluator();
    expect(await patterns.exec("w", "(?<code>[A-Z]+)-(?<n>\\d+)", "", "see ABC-42 now")).toEqual({ ok: true, value: true, groups: { code: "ABC", n: "42" } });
    expect(await patterns.exec("w", "zzz", "", "abc")).toEqual({ ok: true, value: false });
    expect(await patterns.exec("w", shapes[2]![1], "", shapes[2]![2])).toMatchObject({ code: "PATTERN_TIMEOUT" });
  }, 10_000);
});

describe("the queue and the child's failures", () => {
  it("[TC-PDFLOW-455] a caller whose wait ran out is passed over, and the caller behind it is served", async () => {
    // One child that holds each request for as many ms as its subject says.
    const patterns = evaluator({ workers: 1, waitMs: 300, deadlineMs: 2_000, command: scripted(`await Bun.sleep(Number(req.subject)); process.stdout.write(JSON.stringify({ id: req.id, value: true }) + "\\n");`) });
    await patterns.test("warm", "x", "", "0");
    const holding = patterns.test("a", "x", "", "700");
    await Bun.sleep(20);
    const expired = patterns.test("b", "x", "", "0");
    expect(await expired).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
    await Bun.sleep(130); // 450 ms in; b gave up at 300, the child frees at 700
    const behind = patterns.test("c", "x", "", "0");
    expect(await holding).toEqual({ ok: true, value: true });
    expect(await behind).toEqual({ ok: true, value: true });
  }, 10_000);

  it("[TC-PDFLOW-456] a child that dies on a request is busy, not an answer, and is replaced", async () => {
    const patterns = evaluator({ workers: 1, command: scripted(`if (req.subject === "die") process.exit(3); process.stdout.write(JSON.stringify({ id: req.id, value: true }) + "\\n");`) });
    expect(await patterns.test("w", "x", "", "ok")).toEqual({ ok: true, value: true });
    expect(await patterns.test("w", "x", "", "die")).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
    expect(await patterns.test("w", "x", "", "ok")).toEqual({ ok: true, value: true });
    expect(patterns.stats().started).toBe(2);
  }, 10_000);

  it("[TC-PDFLOW-457] an answer that is not for the request the child holds is ignored", async () => {
    const patterns = evaluator({
      workers: 1,
      command: scripted(`process.stdout.write(JSON.stringify({ id: req.id + 1000, value: false }) + "\\n"); await Bun.sleep(30); process.stdout.write(JSON.stringify({ id: req.id, value: req.subject === "yes" }) + "\\n");`),
    });
    expect(await patterns.test("w", "x", "", "yes")).toEqual({ ok: true, value: true });
    expect(await patterns.test("w", "x", "", "no")).toEqual({ ok: true, value: false });
  }, 10_000);
});

/** A scratch folder of this spec only. */
const scratch = (): string => mkdtempSync(join(tmpdir(), "pdmux-pattern-spec-"));
const stateOf = (pid: number): string | null => {
  try {
    return (readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1] ?? "")[0] ?? null;
  } catch {
    return null;
  }
};
/** Gone: no process, or one that is dead and only waiting for its parent to collect it. */
const gone = (pid: number): boolean => {
  const state = stateOf(pid);
  return state === null || state === "Z";
};
const sleepsFor = scripted(`await Bun.sleep(Number(req.subject)); process.stdout.write(JSON.stringify({ id: req.id, value: true }) + "\\n");`);

describe("the child reads no configuration from a place another user can write", () => {
  it("[TC-PDFLOW-497] a planted bunfig preload and .env change nothing; the child has an empty environment and starts in /", async () => {
    const root = scratch();
    const savedTmp = process.env.TMPDIR;
    const savedCwd = process.cwd();
    try {
      const work = join(root, "api-cwd");
      mkdirSync(work);
      const marker = join(root, "preload-ran");
      // The same plants in the shared temp folder and in the API's own working folder.
      process.env.TMPDIR = root;
      for (const where of [root, work]) {
        writeFileSync(join(where, "plant.js"), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");`);
        writeFileSync(join(where, "bunfig.toml"), 'preload = ["./plant.js"]\n');
        writeFileSync(join(where, ".env"), "PDMUX_PLANT=1\n");
      }
      process.chdir(work);
      const probe = `console.log(JSON.stringify({ env: Object.keys(process.env).length, plant: process.env.PDMUX_PLANT ?? null, cwd: process.cwd() }));`;
      // Control: started the plain way from a folder holding the plants, Bun does read them (so this test can fail).
      const plain = Bun.spawnSync([process.execPath, "--eval", probe], { cwd: root, env: {} });
      expect(existsSync(marker), `the plain start runs the preload (stderr: ${new TextDecoder().decode(plain.stderr)})`).toBe(true);
      expect(JSON.parse(new TextDecoder().decode(plain.stdout)).plant).toBe("1");
      rmSync(marker);

      // The evaluator's own child, read from the real process: no folder of ours, flags, environment.
      const before = new Set(await childPids());
      const patterns = evaluator({ workers: 1 });
      expect(await patterns.matches("w", "abc", "^a")).toEqual({ ok: true, value: true });
      const pid = (await childPids()).find((candidate) => !before.has(candidate)) as number;
      expect(pid).toBeGreaterThan(0);
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      expect(cmdline).toContain("--no-env-file");
      expect(cmdline).toContain("--config=/dev/null");
      expect(readlinkSync(`/proc/${pid}/cwd`)).toBe("/");
      expect(readFileSync(`/proc/${pid}/environ`, "utf8")).toBe("");
      expect(existsSync(marker), "the evaluator's child did not run the planted preload").toBe(false);

      // The same command with the probe, started where the plants are: nothing planted is read.
      const guarded = Bun.spawnSync(patternChildCommand(probe), { cwd: "/", env: {} });
      expect(JSON.parse(new TextDecoder().decode(guarded.stdout))).toEqual({ env: 0, plant: null, cwd: "/" });
      expect(existsSync(marker)).toBe(false);
      await patterns.close();
    } finally {
      process.chdir(savedCwd);
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("[TC-PDFLOW-548] no folder of ours is made, so a temp cleaner has nothing to remove and an unclean end leaves nothing", async () => {
    const root = scratch();
    const savedTmp = process.env.TMPDIR;
    try {
      process.env.TMPDIR = root;
      const patterns = evaluator({ workers: 1 });
      expect(await patterns.matches("w", "abc", "^a")).toEqual({ ok: true, value: true });
      expect(readdirSync(root)).toEqual([]);
      // Whatever a cleaner does to the temp folder, the next pattern is answered.
      rmSync(root, { recursive: true, force: true });
      expect(await patterns.matches("w", "abc", "^a")).toEqual({ ok: true, value: true });
      await patterns.close();
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("a pattern that only waited for the CPU is not slow", () => {
  it("[TC-PDFLOW-498] a starved child gets more time, then is busy (retried), and where CPU cannot be read the clock decides", async () => {
    // A child that sleeps uses no CPU: its 250 ms of wall time are the host's fault, not the pattern's.
    const starved = evaluator({ workers: 1, command: sleepsFor });
    await starved.test("w", "x", "", "0");
    const began = performance.now();
    expect(await starved.test("w", "x", "", "600")).toEqual({ ok: true, value: true });
    expect(performance.now() - began).toBeGreaterThan(550);
    await starved.close();

    // Still not done at the hard limit: busy, which the engine tries again, never the permanent timeout.
    const forever = evaluator({ workers: 1, hardMs: 700, command: sleepsFor });
    await forever.test("w", "x", "", "0");
    const [pid] = await childPids();
    const hard = performance.now();
    expect(await forever.test("w", "x", "", "5000")).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
    expect(performance.now() - hard).toBeLessThan(1_400);
    expect(gone(pid as number)).toBe(true);

    // CPU time unreadable: behave as before.
    const blind = evaluator({ workers: 1, command: sleepsFor, readCpu: () => null });
    await blind.test("w", "x", "", "0");
    expect(await blind.test("w", "x", "", "900")).toMatchObject({ ok: false, code: "PATTERN_TIMEOUT" });
  }, 20_000);
});

describe("the bounds on repeated timeouts", () => {
  it("[TC-PDFLOW-499] a pattern and text that timed out answer the timeout at once, for a while, and only that text", async () => {
    const patterns = evaluator({ workers: 1, rememberMs: 400 });
    const { pattern, text } = slow["a*a*b"];
    expect(await patterns.test("w", pattern, "", text)).toMatchObject({ code: "PATTERN_TIMEOUT" });
    const started = patterns.stats().started;
    const again = performance.now();
    expect(await patterns.test("w", pattern, "", text)).toMatchObject({ code: "PATTERN_TIMEOUT", message: PATTERN_TIMEOUT_MESSAGE });
    expect(performance.now() - again).toBeLessThan(30);
    expect(patterns.stats().started).toBe(started);
    // The same pattern on a text it answers quickly is not blocked.
    expect(await patterns.test("w", pattern, "", "aab")).toEqual({ ok: true, value: true });
    // Forgotten after its time: it is run (and stopped) again.
    await Bun.sleep(450);
    const third = performance.now();
    expect(await patterns.test("w", pattern, "", text)).toMatchObject({ code: "PATTERN_TIMEOUT" });
    expect(performance.now() - third).toBeGreaterThan(200);
  }, 20_000);

  it("[TC-PDFLOW-500] a workflow past its budget is refused alone, with the permanent answer, and its neighbour is not", async () => {
    const patterns = evaluator({ workflowBudget: 2 });
    const texts = [1, 2, 3].map((n) => `${"a".repeat(8 * 1024 + n)}!`);
    for (const text of texts.slice(0, 2)) expect(await patterns.test("flowA", "a*a*b", "", text, "orgA")).toMatchObject({ code: "PATTERN_TIMEOUT", message: PATTERN_TIMEOUT_MESSAGE });
    const began = performance.now();
    expect(await patterns.test("flowA", "a*a*b", "", texts[2] as string, "orgA")).toEqual({ ok: false, code: "PATTERN_TIMEOUT", message: PATTERN_BUDGET_MESSAGE });
    // Its ordinary patterns wait too, until the minute ends.
    expect(await patterns.test("flowA", "^a", "", "abc", "orgA")).toMatchObject({ message: PATTERN_BUDGET_MESSAGE });
    expect(performance.now() - began).toBeLessThan(60);
    // Another workflow of the same organization, and another organization, are answered as usual.
    expect(await patterns.test("flowB", "^deploy", "", "deploy now", "orgA")).toEqual({ ok: true, value: true });
    expect(await patterns.test("flowC", "^deploy", "", "deploy now", "orgB")).toEqual({ ok: true, value: true });
  }, 20_000);

  it("[TC-PDFLOW-510] an organization past its larger budget holds back only a workflow that has timed out itself, with busy (tried again)", async () => {
    const patterns = evaluator({ workflowBudget: 100, orgBudget: 2 });
    for (const n of [1, 2]) expect(await patterns.test(`flow${n}`, "a*a*b", "", `${"a".repeat(8 * 1024 + n)}!`, "orgA")).toMatchObject({ code: "PATTERN_TIMEOUT" });
    const began = performance.now();
    expect(await patterns.test("flow1", "^deploy", "", "deploy now", "orgA")).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
    expect(performance.now() - began).toBeLessThan(60);
    // A workflow with no timeout of its own is evaluated as usual, and so is another organization.
    expect(await patterns.test("flow3", "^deploy", "", "deploy now", "orgA")).toEqual({ ok: true, value: true });
    expect(await patterns.test("flow3", "^deploy", "", "deploy now", "orgB")).toEqual({ ok: true, value: true });
  }, 20_000);

  it("[TC-PDFLOW-547] the remembered timeout belongs to one organization", async () => {
    const patterns = evaluator({ workers: 1 });
    const { pattern, text } = slow["a*a*b"];
    expect(await patterns.test("w", pattern, "", text, "orgA")).toMatchObject({ code: "PATTERN_TIMEOUT" });
    const began = performance.now();
    expect(await patterns.test("w", pattern, "", text, "orgA")).toMatchObject({ code: "PATTERN_TIMEOUT" });
    expect(performance.now() - began).toBeLessThan(30);
    // The other organization is not told that somebody ran this text: its answer takes the real time.
    const other = performance.now();
    expect(await patterns.test("w", pattern, "", text, "orgB")).toMatchObject({ code: "PATTERN_TIMEOUT" });
    expect(performance.now() - other).toBeGreaterThan(200);
  }, 20_000);

  it("[TC-PDFLOW-546] the CPU a pattern used across busy tries adds up, so the third try is the real timeout", async () => {
    // A fake clock of CPU: 40% of the wall time since the child was first looked at, so each try used 120 ms of its 300 ms.
    const first = new Map<number, number>();
    const readCpu = (pid: number): number => {
      const at = first.get(pid) ?? performance.now();
      first.set(pid, at);
      return Math.round(((performance.now() - at) * 0.4) / 10) * 10;
    };
    const patterns = evaluator({ workers: 1, hardMs: 300, readCpu, command: sleepsFor });
    const tries: string[] = [];
    for (let at = 0; at < 3; at++) {
      const verdict = await patterns.test("w", "x", "", "5000", "orgA");
      tries.push(verdict.ok ? "ok" : verdict.code);
    }
    // 120 ms, then 120 + 120 = 240 passes the budget: the second try already ends as the real timeout.
    expect(tries.slice(0, 2)).toEqual(["PATTERN_BUSY", "PATTERN_TIMEOUT"]);
    expect(tries[2]).toBe("PATTERN_TIMEOUT");
    // Another organization's tries add up on their own.
    expect(await patterns.test("w", "x", "", "5000", "orgB")).toMatchObject({ code: "PATTERN_BUSY" });
  }, 30_000);
});

describe("the CPU of busy tries", () => {
  // A child whose answer the test decides by a file: "ok" answers at once, anything else never answers.
  const controlled = (file: string): string[] =>
    scripted(`if (require("node:fs").readFileSync(${JSON.stringify(file)}, "utf8").trim() === "ok") process.stdout.write(JSON.stringify({ id: req.id, value: true }) + "\\n"); else await Bun.sleep(5000);`);
  // 40% of the wall time since the child was first looked at: each busy try used 120 ms of its 300.
  const fakeCpu = (): ((pid: number) => number) => {
    const first = new Map<number, number>();
    return (pid) => {
      const at = first.get(pid) ?? performance.now();
      first.set(pid, at);
      return Math.round(((performance.now() - at) * 0.4) / 10) * 10;
    };
  };
  const word = (verdict: Awaited<ReturnType<ReturnType<typeof evaluator>["test"]>>): string => (verdict.ok ? "ok" : verdict.code);

  it("[TC-PDFLOW-553] an answer clears the sum: busy, answered, busy, answered, busy never reaches the timeout", async () => {
    const dir = scratch();
    const file = join(dir, "mode");
    const patterns = evaluator({ workers: 1, hardMs: 300, readCpu: fakeCpu(), command: controlled(file) });
    const seen: string[] = [];
    for (const mode of ["stuck", "ok", "stuck", "ok", "stuck"]) {
      writeFileSync(file, mode);
      seen.push(word(await patterns.test("w", "x", "", "same text", "orgA")));
    }
    expect(seen).toEqual(["PATTERN_BUSY", "ok", "PATTERN_BUSY", "ok", "PATTERN_BUSY"]);
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("[TC-PDFLOW-554] a timeout clears the sum, and an entry past its time is ignored", async () => {
    const dir = scratch();
    const file = join(dir, "mode");
    writeFileSync(file, "stuck");
    const patterns = evaluator({ workers: 1, hardMs: 300, rememberMs: 600, sumMs: 10_000, readCpu: fakeCpu(), command: controlled(file) });
    // busy (120), timeout (120 + 120), then the remembered timeout lapses: the next try starts from nothing, so it is busy again.
    expect(word(await patterns.test("w", "x", "", "one", "orgA"))).toBe("PATTERN_BUSY");
    expect(word(await patterns.test("w", "x", "", "one", "orgA"))).toBe("PATTERN_TIMEOUT");
    await Bun.sleep(700);
    expect(word(await patterns.test("w", "x", "", "one", "orgA"))).toBe("PATTERN_BUSY");
    await patterns.close();

    const short = evaluator({ workers: 1, hardMs: 300, rememberMs: 600, sumMs: 700, readCpu: fakeCpu(), command: controlled(file) });
    expect(word(await short.test("w", "x", "", "two", "orgA"))).toBe("PATTERN_BUSY");
    await Bun.sleep(800);
    expect(word(await short.test("w", "x", "", "two", "orgA"))).toBe("PATTERN_BUSY");
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("[TC-PDFLOW-588] an expired sum is taken off at a longer hard limit, and the deadline holds where only the wall clock decides", async () => {
    const dir = scratch();
    const file = join(dir, "mode");
    writeFileSync(file, "stuck");
    // Hard limit 500 ms: each busy try used 200 ms of CPU, below the 230 ms line. If the expired 200 stayed on the sum the next try would be 400
    // and a real timeout; taken off, it is 200 and busy again.
    const patterns = evaluator({ workers: 1, hardMs: 500, rememberMs: 600, sumMs: 700, readCpu: fakeCpu(), command: controlled(file) });
    expect(word(await patterns.test("w", "x", "", "three", "orgA"))).toBe("PATTERN_BUSY");
    await Bun.sleep(800);
    expect(word(await patterns.test("w", "x", "", "three", "orgA"))).toBe("PATTERN_BUSY");
    await patterns.close();

    // No CPU reading: the wall clock decides, so a host's load cannot stretch the deadline. A deadline timer that is too long or missing
    // fails here (without it the child's own stop at 3 s answers busy, not timeout).
    const blind = evaluator({ workers: 1, readCpu: () => null, command: controlled(file) });
    writeFileSync(file, "ok");
    expect(word(await blind.test("w", "x", "", "warm", "orgA"))).toBe("ok");
    writeFileSync(file, "stuck");
    const began = performance.now();
    expect(word(await blind.test("w", "x", "", "never", "orgA"))).toBe("PATTERN_TIMEOUT");
    expect(performance.now() - began).toBeLessThan(PATTERN_DEADLINE_MS + 600);
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("[TC-PDFLOW-555] five workflows past the organization's budget do not hold back a sixth, and one timeout of its own does", async () => {
    const patterns = evaluator({ workflowBudget: 100, orgBudget: 3 });
    for (let n = 1; n <= 5; n++) expect(await patterns.test(`w${n}`, "a*a*b", "", `${"a".repeat(8 * 1024 + n)}!`, "orgA")).toMatchObject({ code: "PATTERN_TIMEOUT" });
    // Each of the five was evaluated for real (not answered busy) although the organization was over its budget from the fourth.
    expect(await patterns.test("w6", "^deploy", "", "deploy now", "orgA")).toEqual({ ok: true, value: true });
    expect(await patterns.test("w6", "a*a*b", "", `${"a".repeat(8 * 1024 + 9)}!`, "orgA")).toMatchObject({ code: "PATTERN_TIMEOUT" });
    expect(await patterns.test("w6", "^deploy", "", "deploy now", "orgA")).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
  }, 30_000);
});

describe("a child does not outlive the process that started it", () => {
  const parentScript = (folder: string, mode: string): string => {
    const file = join(folder, `parent-${mode}.ts`);
    writeFileSync(
      file,
      `import { createPatternEvaluator } from ${JSON.stringify(join(__dirname, "pattern-evaluator.ts"))};
const ev = createPatternEvaluator({ deadlineMs: 60_000, hardMs: 2_000, workers: 1 });
await ev.test("w", "x", "", "x");
void ev.test("w", "a*a*b", "", "a".repeat(8192) + "!");
await Bun.sleep(150);
const kids = require("node:child_process").execSync("pgrep -P " + process.pid).toString().trim().split("\\n");
console.log("CHILD", kids[0]);
await Bun.sleep(50);
const mode = ${JSON.stringify(mode)};
if (mode === "exit") process.exit(0);
if (mode === "throw") throw new Error("boom");
if (mode === "sigterm") process.kill(process.pid, "SIGTERM");
if (mode === "sigkill") process.kill(process.pid, "SIGKILL");
if (mode === "watch") console.log("READY");
await Bun.sleep(30_000);
`,
    );
    return file;
  };
  /** Starts the parent, waits for its child's pid, and returns how long the child took to be gone after the parent began to end. */
  const run = async (folder: string, _mode: string, args: string[], touch?: string): Promise<{ pid: number; ms: number }> => {
    const parent = Bun.spawn([process.execPath, ...args], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" }, stdout: "pipe", stderr: "inherit", cwd: folder });
    let out = "";
    let pid = 0;
    let began = 0;
    let touched = false;
    const reader = parent.stdout.getReader();
    const decoder = new TextDecoder();
    const watching = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        out += decoder.decode(value);
        const found = /CHILD (\d+)/.exec(out);
        if (found && !pid) {
          pid = Number(found[1]);
          began = performance.now();
        }
        if (touch && /READY/.test(out) && !touched) {
          touched = true;
          appendFileSync(touch, "\n// reload\n");
        }
      }
    })();
    try {
      const limit = performance.now() + 8_000;
      while (performance.now() < limit && !(pid && gone(pid))) await Bun.sleep(20);
      return { pid, ms: performance.now() - began };
    } finally {
      parent.kill("SIGKILL");
      void watching.catch(() => undefined);
      if (pid && !gone(pid)) process.kill(pid, "SIGKILL");
    }
  };

  it("[TC-PDFLOW-501] the parent ending by exit, an uncaught error, SIGTERM or SIGKILL leaves no child running", async () => {
    const folder = scratch();
    try {
      for (const mode of ["exit", "throw", "sigterm", "sigkill"]) {
        const { pid, ms } = await run(folder, mode, [parentScript(folder, mode)]);
        expect(pid, mode).toBeGreaterThan(0);
        expect(gone(pid), mode).toBe(true);
        expect(ms, mode).toBeLessThan(1_500);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 40_000);

  it("[TC-PDFLOW-502] a match that runs past the child's own limit ends the child, and so does a watch reload that forgot it", async () => {
    // The time rule alone: the parent check is taken out of the child's source.
    const source = patternChildSource(1_000).replace("if (process.ppid !== parent) end();", "");
    expect(source).not.toContain("process.ppid !== parent");
    const child = Bun.spawn([process.execPath, "--eval", source], { stdin: "pipe", stdout: "pipe", env: {} });
    const reader = child.stdout.getReader();
    await reader.read();
    const began = performance.now();
    child.stdin.write(`${JSON.stringify({ id: 1, pattern: "a*a*b", flags: "", subject: slow["a*a*b"].text })}\n`);
    child.stdin.flush();
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(performance.now() - began).toBeGreaterThan(900);
    expect(performance.now() - began).toBeLessThan(2_500);

    // A reload under `bun --watch` keeps the parent's pid, so only the time rule can end the child.
    const folder = scratch();
    try {
      const file = parentScript(folder, "watch");
      const { pid, ms } = await run(folder, "watch", ["--watch", file], file);
      expect(gone(pid)).toBe(true);
      expect(ms).toBeLessThan(4_500);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 40_000);
});

describe("a child is stopped, whatever it does about signals, and a request that gave up never runs", () => {
  it("[TC-PDFLOW-503] a request line sent to a child that is already gone leaves no unhandled rejection", async () => {
    const seen: unknown[] = [];
    const watch = (reason: unknown): void => {
      seen.push(reason);
    };
    process.on("unhandledRejection", watch);
    try {
      const patterns = evaluator({ workers: 1, command: [process.execPath, "--eval", 'process.stdout.write("R\\n"); await Bun.sleep(30); process.exit(0);'] });
      // The child said it is ready and then ends before it reads this (large) line.
      const verdict = await patterns.test("w", "x", "", "y".repeat(8 * 1024 * 1024));
      expect(verdict).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
      await Bun.sleep(200);
      expect(seen).toEqual([]);
    } finally {
      process.off("unhandledRejection", watch);
    }
  }, 20_000);

  it("[TC-PDFLOW-504] a child that ignores SIGTERM is still gone at the deadline", async () => {
    const stubborn = [process.execPath, "--eval", 'process.on("SIGTERM", () => {}); process.stdout.write("R\\n"); for await (const chunk of Bun.stdin.stream()) { for (;;) {} }'];
    const patterns = evaluator({ workers: 1, command: stubborn });
    const warm = patterns.test("w", "x", "", "x");
    void warm;
    await Bun.sleep(300);
    const [pid] = await childPids();
    try {
      const verdict = await patterns.test("w", "x", "", "x");
      expect(verdict).toMatchObject({ ok: false, code: "PATTERN_TIMEOUT" });
      expect(gone(pid as number)).toBe(true);
    } finally {
      // Also when an assertion fails or the product's kill is reverted: the fixture spins and ignores SIGTERM.
      if (pid && !gone(pid)) process.kill(pid, "SIGKILL");
    }
  }, 20_000);

  it("[TC-PDFLOW-720] a child left running after its evaluator is closed is killed and reported, so a reverted kill cannot leave a spinning fixture", async () => {
    const stubborn = Bun.spawn([process.execPath, "--eval", 'process.on("SIGTERM", () => {}); for (;;) {}'], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      await Bun.sleep(200);
      expect(gone(stubborn.pid)).toBe(false);
      const found = await killStrays();
      expect(found).toContain(stubborn.pid);
      await stubborn.exited;
      expect(gone(stubborn.pid)).toBe(true);
    } finally {
      // ⚠ ASKED OF THE CHILD, NOT OF /proc, which macOS does not have: there every child is `gone`, and this one took a core for good.
      if (stubborn.exitCode === null && stubborn.signalCode === null) stubborn.kill("SIGKILL");
      await stubborn.exited;
    }
  }, 20_000);

  it("[TC-PDFLOW-505] a request whose wait ran out is never run later", async () => {
    const folder = scratch();
    const log = join(folder, "seen.log");
    try {
      const patterns = evaluator({
        workers: 1,
        waitMs: 200,
        deadlineMs: 2_000,
        command: scripted(`require("node:fs").appendFileSync(${JSON.stringify(log)}, req.subject + "\\n"); await Bun.sleep(Number(req.subject) || 0); process.stdout.write(JSON.stringify({ id: req.id, value: true }) + "\\n");`),
      });
      await patterns.test("w", "x", "", "0");
      const holding = patterns.test("a", "x", "", "700");
      await Bun.sleep(30);
      expect(await patterns.test("b", "x", "", "1")).toMatchObject({ ok: false, code: "PATTERN_BUSY" });
      expect(await holding).toEqual({ ok: true, value: true });
      await Bun.sleep(300);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["0", "700"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 20_000);
});
