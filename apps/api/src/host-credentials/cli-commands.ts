import { HOST_CREDENTIAL_LOGINS, type AiCliId, type HostCredentialLogin } from "@pdmux/core";
import type { ExecResult } from "@pdmux/protocol";

/**
 * Every command the server runs on a host to sign a CLI in or out. ⚠ NOBODY SENDS A COMMAND: a credential or a request
 * names an entry of these tables, and what is not in them is not run.
 */

export type LoginCli = (typeof HOST_CREDENTIAL_LOGINS)[HostCredentialLogin]["cli"];

/**
 * The variables with which a CLI refuses to sign in or out, because it uses their value instead. The host's own `env`
 * credentials are given to these commands too. Measured with gh 2.108.0; codex 0.180.0 signs in and out whatever
 * `OPENAI_API_KEY`, `CODEX_API_KEY` or `CODEX_ACCESS_TOKEN` says.
 */
const FORGET: Readonly<Record<LoginCli, readonly string[]>> = { codex: [], gh: ["GH_TOKEN", "GITHUB_TOKEN"] };

/** Reads the value from standard input. */
const LOGIN_ARGS: Readonly<Record<HostCredentialLogin, readonly string[]>> = {
  "codex-api-key": ["login", "--with-api-key"],
  "codex-access-token": ["login", "--with-access-token"],
  "gh-token": ["auth", "login", "--hostname", "github.com", "--with-token"],
};

export interface LogoutStep {
  args: readonly string[];
  /** The CLI's words for having no sign-in, which it calls a failure. */
  signedOut?: string;
  /** The CLI's words for not knowing an option of `args`, and the arguments for one that does not. */
  older?: { says: string; args: readonly string[] };
}

const GH_LOGOUT = ["auth", "logout", "--hostname", "github.com"] as const;
const LOGOUT: Readonly<Record<LoginCli, LogoutStep>> = {
  codex: { args: ["logout"] },
  // ⚠ `--no-revoke`: without it gh ends the token at GitHub, and with that every other host that was given the same one.
  // A gh from before the option never did.
  gh: { args: [...GH_LOGOUT, "--no-revoke"], signedOut: "not logged in to", older: { says: "unknown flag: --no-revoke", args: GH_LOGOUT } },
};

export function loginOf(target: string): { cli: LoginCli; args: readonly string[]; logout: LogoutStep; forget: readonly string[] } | null {
  if (!Object.hasOwn(HOST_CREDENTIAL_LOGINS, target)) return null;
  const { cli } = HOST_CREDENTIAL_LOGINS[target as HostCredentialLogin];
  return { cli, args: LOGIN_ARGS[target as HostCredentialLogin], logout: LOGOUT[cli], forget: FORGET[cli] };
}

export interface SignInQuestion {
  command: string;
  args: readonly string[];
  /** Whether it is signed in; null when what it said does not tell. ⚠ NOTHING ELSE OF IT IS READ: it names the account. */
  read(result: Pick<ExecResult, "exitCode" | "stdout" | "stderr" | "code" | "timedOut">): boolean | null;
  /** Variables it can work with and does not count as a sign-in. */
  unlessGiven: readonly string[];
}

/** How an AI CLI is asked whether it is signed in. Those that are not here cannot say. Read of Claude Code 2.1.357 and Codex 0.180.0. */
export const SIGN_IN_QUESTIONS: Readonly<Partial<Record<AiCliId, SignInQuestion>>> = {
  claude: {
    command: "claude", args: ["auth", "status"], unlessGiven: [],
    read: ({ stdout, code, timedOut }) => {
      if (code !== null || timedOut) return null;
      try {
        const said: unknown = JSON.parse(stdout);
        const loggedIn = typeof said === "object" && said !== null && "loggedIn" in said ? said.loggedIn : null;
        return typeof loggedIn === "boolean" ? loggedIn : null;
      } catch {
        return null;
      }
    },
  },
  codex: {
    command: "codex", args: ["login", "status"], unlessGiven: ["CODEX_API_KEY", "OPENAI_API_KEY"],
    read: ({ exitCode, stdout, stderr, code, timedOut }) => {
      if (code !== null || timedOut) return null;
      if (exitCode === 0) return true;
      return `${stdout}\n${stderr}`.split("\n").some((line) => line.trim() === "Not logged in") ? false : null;
    },
  },
};

/** The CLIs that can be signed in with a device code, as `POST /hosts/:hostId/sign-ins` names them. */
export const SIGN_IN_PROGRAMS = ["codex", "gh"] as const;
export type SignInProgram = (typeof SIGN_IN_PROGRAMS)[number];
/** Those of them that `hosts:ai-sign-in` lets an API key sign in: the AI programs. */
export const KEY_SIGN_IN_PROGRAMS = ["codex"] as const satisfies readonly SignInProgram[];

export interface DeviceSignIn {
  command: readonly string[];
  /** Turned off where the CLI has it: gh puts the code on the host's clipboard. */
  without?: string;
  /** Variables the command is not given. */
  forget: readonly string[];
  /** The one site whose address is shown. */
  domain: string;
}
export const DEVICE_SIGN_INS: Readonly<Record<SignInProgram, DeviceSignIn>> = {
  codex: { command: ["codex", "login", "--device-auth"], forget: FORGET.codex, domain: "auth.openai.com" },
  gh: { command: ["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], without: "--clipboard", forget: FORGET.gh, domain: "github.com" },
};
