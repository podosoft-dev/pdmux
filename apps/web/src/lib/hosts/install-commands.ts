/**
 * The commands that install the agent on a host, with the enrollment code in them.
 *
 * ⚠ THE OS IS THE HOST'S, NOT THE BROWSER'S. The machine somebody administers a fleet from
 * is routinely not the machine they are enrolling.
 */
export type HostOs = "linux" | "macos" | "windows";

export type InstallCommands = {
  install: string;
  /** Without root or administrator rights: a per-user service, or a start at sign-in. */
  unprivileged: string;
  /**
   * For a host that reaches the server on another address. null on Windows, where the
   * installer downloads from the address it was fetched from and takes no other.
   */
  otherServer: string | null;
  /** Fetch once, read it, pin the digest, run only if the file still matches. */
  verify: string;
};

export function installCommands(os: HostOs, origin: string, code: string): InstallCommands {
  if (os === "windows") {
    // In the environment, because `iex` passes no arguments on.
    const withCode = `$env:PDMUX_CODE='${code}'`;
    const install = `${withCode}; irm ${origin}/install.ps1 | iex`;
    return {
      install,
      unprivileged: `$env:PDMUX_AT='logon'; ${install}`,
      otherServer: null,
      verify: [
        `irm ${origin}/install.ps1 -OutFile pdmux-install.ps1`,
        `$hash = (Get-FileHash pdmux-install.ps1).Hash; notepad pdmux-install.ps1`,
        `if ((Get-FileHash pdmux-install.ps1).Hash -eq $hash) { ${withCode}; Get-Content -Raw pdmux-install.ps1 | iex }`,
      ].join("\n"),
    };
  }
  /*
   * The install line is the same on both: `install.sh` detects the OS, the architecture and
   * the service manager.
   *
   * ⚠ `sha256sum` IS COREUTILS AND MACOS DOES NOT SHIP IT. The check is not that we publish
   * a digest — it is that the bytes that get executed are the bytes the operator read,
   * rather than a second fetch that a proxy could answer differently. `shasum -c` and
   * `sha256sum -c` read the same file format.
   */
  const install = `curl -fsSL ${origin}/install.sh | sh -s -- --code ${code}`;
  const hasher = os === "macos" ? "shasum -a 256" : "sha256sum";
  return {
    install,
    unprivileged: `${install} --user`,
    otherServer: `${install} --server ${origin}`,
    verify: [
      `curl -fsSL ${origin}/install.sh -o pdmux-install.sh`,
      `${hasher} pdmux-install.sh | tee pdmux-install.sha256`,
      `${hasher} -c pdmux-install.sha256 && sh pdmux-install.sh --code ${code}`,
    ].join("\n"),
  };
}
