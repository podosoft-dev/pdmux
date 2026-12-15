import { expect, type Page } from "@playwright/test";

export type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/**
 * Every label of the drawn graph, measured in the browser: the chip and the "+" of each line, and the line itself sampled
 * every 2px. The rules: no two labels closer than 4px, no other line through a label, and a label centred on its own line.
 * (The chips are measured as rendered, in this language and with this pointer; the unit suite's model only estimates them.)
 */
export async function labelFacts(page: Page): Promise<{ labels: Array<{ id: string; rect: Rect }>; lines: Array<{ id: string; points: Array<[number, number]> }> }> {
  return page.evaluate(() => {
    const labels = [...document.querySelectorAll<HTMLElement>('[data-testid="workflow-edge"]')].map((node) => {
      const box = node.getBoundingClientRect();
      return { id: node.getAttribute("data-edge-id") ?? "", rect: { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } };
    });
    const lines = [...document.querySelectorAll<SVGGElement>(".svelte-flow__edge")].map((edge) => {
      const path = edge.querySelector<SVGPathElement>("path.svelte-flow__edge-path");
      const points: Array<[number, number]> = [];
      if (path) {
        const matrix = path.getScreenCTM();
        const length = path.getTotalLength();
        for (let at = 0; at <= length; at += 2) {
          const point = path.getPointAtLength(at);
          points.push(matrix ? [point.x * matrix.a + point.y * matrix.c + matrix.e, point.x * matrix.b + point.y * matrix.d + matrix.f] : [point.x, point.y]);
        }
      }
      return { id: edge.getAttribute("data-id") ?? "", points };
    });
    return { labels, lines };
  });
}

export async function expectLabelsClear(page: Page, where: string): Promise<void> {
  const { labels, lines } = await labelFacts(page);
  expect(labels.length, `${where}: the graph's labels are drawn`).toBeGreaterThanOrEqual(5);
  for (const one of labels) {
    const own = lines.find((line) => line.id === one.id);
    const centre: [number, number] = [(one.rect.left + one.rect.right) / 2, (one.rect.top + one.rect.bottom) / 2];
    const near = Math.min(...(own?.points ?? [[1e9, 1e9] as [number, number]]).map(([x, y]) => Math.hypot(x - centre[0], y - centre[1])));
    expect(near, `${where}: ${one.id}'s label is not on its own line`).toBeLessThan(3);
    for (const line of lines) {
      if (line.id === one.id) continue;
      const through = line.points.find(([x, y]) => x > one.rect.left && x < one.rect.right && y > one.rect.top && y < one.rect.bottom);
      expect(through, `${where}: ${line.id} runs through ${one.id}'s label ${JSON.stringify(one.rect)}`).toBeUndefined();
    }
    for (const other of labels) {
      if (other.id <= one.id) continue;
      const apart = one.rect.right + 4 <= other.rect.left || other.rect.right + 4 <= one.rect.left || one.rect.bottom + 4 <= other.rect.top || other.rect.bottom + 4 <= one.rect.top;
      expect(apart, `${where}: ${one.id} and ${other.id} are closer than 4px: ${JSON.stringify([one.rect, other.rect])}`).toBe(true);
    }
  }
}

