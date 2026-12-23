/**
 * Shell that finds a CLI where agents look for one. A command that runs behind `sh` is not looked up by the agent, and a
 * service's PATH has none of a person's folders.
 */
export const FIND_CLI = String.raw`N=
for d in "$HOME"/.nvm/versions/node/*/bin; do N="$d:$N"; done
PATH="$PATH:$HOME/.local/bin:$HOME/bin:$HOME/.volta/bin:$HOME/.bun/bin:$HOME/.asdf/shims:$HOME/.cargo/bin:$HOME/go/bin:/opt/homebrew/bin:/usr/local/bin:$N"
export PATH
command -v "$1" >/dev/null 2>&1 || exit 127`;

/** `$1` the variables to forget, then the command. It exits 127 when there is no such CLI. */
export const WITHOUT_SCRIPT = String.raw`U=$1; shift
unset $U
${FIND_CLI}
exec "$@"`;

/** A command that is given none of these variables; the command as it is when there is none to take away. */
export function withoutVariables(names: readonly string[], command: string, args: readonly string[]): { command: string; args: string[] } {
  if (names.length === 0) return { command, args: [...args] };
  return { command: "sh", args: ["-c", WITHOUT_SCRIPT, "sh", names.join(" "), command, ...args] };
}
