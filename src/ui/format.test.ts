import { describe, expect, it } from 'vitest';
import { rt60For } from '../dsp/fx/Reverb';
import { formatParam } from './format';

describe('formatParam', () => {
  it('shows the reverb decay in seconds, on the same curve the reverb uses', () => {
    for (let v = 0; v <= 1.0001; v += 0.05) {
      const shown = parseFloat(formatParam('reverb.decay', v));
      expect(Math.abs(shown - rt60For(v))).toBeLessThanOrEqual(0.5);
      expect(Math.abs(shown - rt60For(v)) / rt60For(v)).toBeLessThan(0.17);
    }
    expect(formatParam('reverb.decay', 0)).toBe('0.3 s');
    expect(formatParam('reverb.decay', 1)).toBe('10 s');
  });

  it('shows plain knobs as 0 to 100 and pans as left, centre, right', () => {
    expect(formatParam('reverb.size', 0.6)).toBe('60');
    expect(formatParam('bass1.pan', 0.5)).toBe('Center');
    expect(formatParam('bass1.pan', 0.25)).toBe('L 25');
  });
});
