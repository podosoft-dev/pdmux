/** The hosts both the page and its server know: thirty with one tag, some of them away, off, or with a very long name. */
export interface FleetHost {
  id: string;
  label: string;
  tags: string[];
  connected: boolean;
  enabled?: boolean;
  desktop?: boolean;
}
const id = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
export const LONG = "a-build-machine-with-a-very-long-name-that-has-no-place-to-break-0001.internal.example.test";
export const TAG = "build";
export const FLEET: FleetHost[] = [
  { id: id(1), label: "build-01", tags: ["ci", TAG], connected: true },
  { id: id(2), label: "build-02", tags: [TAG], connected: true },
  { id: id(3), label: LONG, tags: [TAG], connected: true },
  { id: id(4), label: "away-04", tags: [TAG], connected: false },
  { id: id(5), label: "off-05", tags: [TAG], connected: false, enabled: false },
  ...Array.from({ length: 25 }, (_, index) => ({ id: id(index + 6), label: `pool-${String(index + 6).padStart(2, "0")}`, tags: [TAG], connected: true })),
  { id: id(31), label: "plain-31", tags: [], connected: true },
  { id: id(32), label: "laptop-32", tags: [TAG], connected: true, desktop: true },
];
