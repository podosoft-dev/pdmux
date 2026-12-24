/** Download and disk sizes as people compare them with a disk or a data plan: in powers of ten. */
export function bytesText(bytes: number, locale: string): string {
  const megabytes = bytes / 1e6;
  const [value, unit, maximumFractionDigits] = megabytes >= 999.5 ? [megabytes / 1000, "gigabyte", 1] as const : [Math.max(1, megabytes), "megabyte", 0] as const;
  return new Intl.NumberFormat(locale, { style: "unit", unit, maximumFractionDigits }).format(value);
}

/** One size, or the smallest and the largest where the platforms differ. */
export function sizeRange(sizes: readonly number[], locale: string): string {
  if (sizes.length === 0) return "";
  const [least, most] = [bytesText(Math.min(...sizes), locale), bytesText(Math.max(...sizes), locale)];
  return least === most ? most : `${least} – ${most}`;
}

/** What an agent leaves free on the disk beside an install (`spareBytes`, `agent/internal/aicli/keeper.go`). */
export const SPARE_BYTES = 1024 ** 3;

/** What a host needs free before it begins: the download, the unpacked files, and what has to stay free. */
export function freeNeeded(files: readonly { size: number; unpackedSize: number }[]): number {
  return Math.max(0, ...files.map(({ size, unpackedSize }) => size + unpackedSize)) + SPARE_BYTES;
}
