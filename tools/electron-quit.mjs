/**
 * Quit an Electron app that Playwright launched, and return how its process ended.
 *
 * ⚠ NOT `application.close()`. The local agent's session engines outlive the app by design,
 * and they inherit the descriptors the app got from Playwright, its control pipes included.
 * Playwright's `close` waits for those pipes to close, which happens only when the engines
 * end, so on a machine where they stay up `close()` never returns (smoke-desktop-preferences
 * hung until its timeout on Linux). This is the ending `smoke-desktop.mjs` uses: ask the app
 * to quit, wait for the process to exit, then let go of the fixture's streams.
 *
 * `streamsEnded` says whether the launcher's streams closed on their own within
 * `streamsGrace` of the exit, before they are released here. They close only when no
 * process still holds them, so `false` means something outlived the app with the
 * launcher's descriptors: the session engines did, until the agent stopped passing on
 * what it inherited (TC-PDDESKTOP-032). `null` when the app was already gone.
 *
 * Safe to call on an app that is already gone, so a `finally` can call it unconditionally.
 * If the process does not exit within `timeout`, it is killed and the call throws.
 *
 * @param {import("playwright").ElectronApplication} application
 * @param {{ timeout?: number, streamsGrace?: number }} [options]
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null, streamsEnded: boolean | null }>}
 */
export async function quitElectron(application, { timeout = 15_000, streamsGrace = 3_000 } = {}) {
  const child = application.process();
  const release = () => { for (const stream of child.stdio) stream?.destroy(); };
  if (child.exitCode !== null || child.signalCode !== null) {
    release();
    return { code: child.exitCode, signal: child.signalCode, streamsEnded: null };
  }
  // `close` fires once every stream of the child has ended, after `exit`.
  const streamsClosed = new Promise(resolve => child.once("close", () => resolve(true)));
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  const closed = application.waitForEvent("close", { timeout }).catch(() => undefined);
  // Not awaited: the connection may end before the evaluation answers.
  application.evaluate(({ app }) => { setTimeout(() => app.quit(), 50); }).catch(() => undefined);
  let timer;
  const expired = new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); });
  const result = await Promise.race([exited, expired]);
  clearTimeout(timer);
  if (result === null) {
    child.kill("SIGKILL");
    release();
    throw new Error(`Electron (pid ${child.pid}) did not exit within ${timeout}ms of quitting`);
  }
  let graceTimer;
  const streamsEnded = await Promise.race([streamsClosed, new Promise(resolve => { graceTimer = setTimeout(() => resolve(false), streamsGrace); })]);
  clearTimeout(graceTimer);
  release();
  await closed;
  return { ...result, streamsEnded };
}
