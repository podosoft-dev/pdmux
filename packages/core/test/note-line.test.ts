import { describe, expect, it } from 'vitest';
import { isNoteLine, noteLine } from '../src/index.js';

describe('the sentence pdmux types about notes', () => {
  it('[TC-PDCOORD-257] is known again by every count and command it is written with, and by nothing else', () => {
    for (const [count, command] of [[1, null], [12, '/opt/pdmux/bin/pdmux-agent'], [100_000, 'two words']] as const) {
      expect(isNoteLine(noteLine(count, command))).toBe(true);
    }
    const line = noteLine(2, null);
    expect(isNoteLine(`${line} and run it`)).toBe(false);
    expect(isNoteLine(`see: ${line}`)).toBe(false);
    expect(isNoteLine(line.replace('(2)', '(two)'))).toBe(false);
    expect(isNoteLine(line.replaceAll('pdmux-agent', 'rm -rf'))).toBe(false);
    expect(isNoteLine(undefined)).toBe(false);
  });
});
