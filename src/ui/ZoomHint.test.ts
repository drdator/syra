import { describe, expect, it } from 'vitest';
import { phoneZoom } from './ZoomHint';

// An iPhone Pro Max: 440 × 956 points.
const phone = { screenW: 440, screenH: 956, touch: true };

describe('phoneZoom', () => {
  it('is null at 100%, sideways or upright, also with the sides beside the camera left out', () => {
    expect(phoneZoom({ ...phone, innerW: 956, innerH: 400 })).toBeNull();
    expect(phoneZoom({ ...phone, innerW: 832, innerH: 330 })).toBeNull();
    expect(phoneZoom({ ...phone, innerW: 440, innerH: 800 })).toBeNull();
  });

  it('reads Safari page zoom from the window being wider (zoomed out) or narrower (in)', () => {
    expect(phoneZoom({ ...phone, innerW: 1716, innerH: 790 })).toBeCloseTo(0.557, 2);
    expect(phoneZoom({ ...phone, innerW: 880, innerH: 1600 })).toBeCloseTo(0.5, 2);
    expect(phoneZoom({ ...phone, innerW: 637, innerH: 280 })).toBeCloseTo(1.5, 2);
  });

  it('is null on a desktop or tablet', () => {
    expect(phoneZoom({ screenW: 1512, screenH: 982, innerW: 2400, innerH: 1300, touch: false })).toBeNull();
    expect(phoneZoom({ screenW: 1024, screenH: 1366, innerW: 2000, innerH: 1400, touch: true })).toBeNull();
  });
});
