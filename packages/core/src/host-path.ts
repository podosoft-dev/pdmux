/**
 * An absolute path on a host: from the root on Linux and macOS, from a drive or a network
 * share on Windows. The server does not always know the host's platform when somebody types
 * the path, so all of them are taken; a path of the wrong kind is reported as missing.
 *
 * `C:work` is not one: Windows resolves it against the current folder of that drive.
 */
export const ABSOLUTE_HOST_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;
