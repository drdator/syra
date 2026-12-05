import { afterEach, describe, expect, it, vi } from 'vitest';
import { cameraSide, cameraSideOf, watchCameraSide } from './cameraSide';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cameraSideOf', () => {
  it('reads the side from the name of the orientation', () => {
    expect(cameraSideOf('landscape-primary', undefined)).toBe('left');
    expect(cameraSideOf('landscape-secondary', undefined)).toBe('right');
    expect(cameraSideOf('portrait-primary', undefined)).toBeNull();
    expect(cameraSideOf('portrait-secondary', undefined)).toBeNull();
  });

  it('trusts the name over the old angle (a web view in an app may leave the angle at 0)', () => {
    expect(cameraSideOf('landscape-primary', 0)).toBe('left');
    expect(cameraSideOf('landscape-secondary', 90)).toBe('right');
    expect(cameraSideOf('portrait-primary', 90)).toBeNull();
  });

  it('falls back on the old angle where the orientation has no name', () => {
    expect(cameraSideOf(undefined, 90)).toBe('left');
    expect(cameraSideOf(undefined, -90)).toBe('right');
    expect(cameraSideOf(undefined, 0)).toBeNull();
    expect(cameraSideOf(undefined, 180)).toBeNull();
    expect(cameraSideOf(undefined, undefined)).toBeNull();
  });
});

describe('watchCameraSide', () => {
  /** A stand-in for window with a screen that can be turned. */
  function fakeWindow(type: string | undefined) {
    const listeners = new Map<string, () => void>();
    const orientation = {
      type,
      addEventListener: (name: string, fn: () => void) => listeners.set(`screen:${name}`, fn),
      removeEventListener: vi.fn((name: string) => listeners.delete(`screen:${name}`)),
    };
    const win = {
      screen: type === undefined ? {} : { orientation },
      orientation: undefined as number | undefined,
      addEventListener: (name: string, fn: () => void) => listeners.set(`window:${name}`, fn),
      removeEventListener: vi.fn((name: string) => listeners.delete(`window:${name}`)),
    };
    return { win, orientation, listeners };
  }

  it('follows the screen as the phone is turned over', () => {
    const { win, orientation, listeners } = fakeWindow('landscape-primary');
    vi.stubGlobal('window', win);
    const stop = watchCameraSide();
    expect(cameraSide()).toBe('left');

    orientation.type = 'landscape-secondary';
    listeners.get('screen:change')!();
    expect(cameraSide()).toBe('right');

    orientation.type = 'portrait-primary';
    listeners.get('screen:change')!();
    expect(cameraSide()).toBeNull();

    stop();
    expect(listeners.size).toBe(0);
  });

  it('follows the old orientationchange event where the screen has no orientation', () => {
    const { win, listeners } = fakeWindow(undefined);
    vi.stubGlobal('window', win);
    const stop = watchCameraSide();
    expect(cameraSide()).toBeNull();

    win.orientation = -90;
    listeners.get('window:orientationchange')!();
    expect(cameraSide()).toBe('right');

    win.orientation = 90;
    listeners.get('window:orientationchange')!();
    expect(cameraSide()).toBe('left');
    stop();
  });
});
