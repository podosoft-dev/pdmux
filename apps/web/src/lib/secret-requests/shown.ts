/** How the page of a secret request writes an address and a time. */

export interface ShownAddress {
  /** The host and its port, in the pieces a line may break between: the last labels are one piece. */
  host: string[];
  /** The whole address in the pieces a line may break between, after each "/". */
  full: string[];
}

/** `a.b.example.com:81` as `a.`, `b.`, `example.com:81`: what a host ends with tells whose it is, so it stays together. */
function hostPieces(host: string): string[] {
  if (host.startsWith("[")) return [host];
  const labels = host.split(".");
  // `example.co.kr` ends in three labels that belong together.
  const together = labels.length > 2 && (labels.at(-2) ?? "").length <= 3 ? 3 : 2;
  return [...labels.slice(0, -together).map((label) => `${label}.`), labels.slice(-together).join(".")];
}

/**
 * The address as the URL standard writes it: a host in other letters is its `xn--` form, so a look-alike letter shows.
 * One that is no address is written as it came.
 */
export function shownAddress(address: string): ShownAddress {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return { host: [address], full: [address] };
  }
  // `new URL` gives an address without a path a "/" nobody asked for.
  const path = url.pathname === "/" && !address.endsWith("/") ? "" : url.pathname;
  const segments = path.split(/(?<=\/)/).filter((segment) => segment !== "");
  if (segments[0] === "/") segments.shift();
  const host = hostPieces(url.host);
  const slash = path.startsWith("/") ? "/" : "";
  return {
    host,
    full: [`${url.protocol}//`, ...host.slice(0, -1), `${host.at(-1) ?? ""}${slash}`, ...segments],
  };
}

export interface Deadline {
  /** Whole minutes left, never more than the request takes a value for, whatever this device's clock says. */
  minutes: number;
  /** The time it ends, without year and seconds; with the day when that is not today. */
  until: string;
}

/** A time as the page writes it: the hour and the minute, and the day only when it is not the day of `now`. */
export function shortTime(value: string, now: number, locale: string, timeZone: string | null | undefined): string {
  const date = new Date(value);
  const write = (zone: string | undefined): string => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone, dateStyle: "short" });
    const sameDay = day.format(date) === day.format(new Date(now));
    return new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      hour: "numeric",
      minute: "2-digit",
      ...(sameDay ? {} : { month: "short", day: "numeric" }),
    }).format(date);
  };
  try {
    return write(timeZone || undefined);
  } catch {
    // A site timezone an administrator typed wrong.
    return write(undefined);
  }
}

export function deadline(
  request: { createdAt: string; expiresAt: string },
  now: number,
  locale: string,
  timeZone: string | null | undefined,
): Deadline {
  const end = Date.parse(request.expiresAt);
  const whole = Math.ceil((end - Date.parse(request.createdAt)) / 60_000);
  return {
    minutes: Math.max(1, Math.min(whole, Math.ceil((end - now) / 60_000))),
    until: shortTime(request.expiresAt, now, locale, timeZone),
  };
}
