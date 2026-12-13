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
 * Safe to call on an app that is already gone, so a `finally` can call it unconditionally.
 * If the process does not exit within `timeout`, it is killed and the call throws.
 *
 * @param {import("playwright").ElectronApplication} application
 * @param {{ timeout?: number }} [options]
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null }>}
 */
export async function quitElectron(application, { timeout = 15_000 } = {}) {
  const child = application.process();
  const release = () => { for (const stream of child.stdio) stream?.destroy(); };
  if (child.exitCode !== null || child.signalCode !== null) {
    release();
    return { code: child.exitCode, signal: child.signalCode };
  }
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
  release();
  await closed;
  return result;
}
