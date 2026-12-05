import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeEditorsFull, closeEditorsFullOutsidePhoneLayout, editorsFull, toggleEditorsFull } from './editorFull';

afterEach(() => {
  closeEditorsFull();
  vi.unstubAllGlobals();
});

describe('the full-screen editors', () => {
  it('are a mode that is switched on and off', () => {
    expect(editorsFull()).toBe(false);
    toggleEditorsFull();
    expect(editorsFull()).toBe(true);
    toggleEditorsFull();
    expect(editorsFull()).toBe(false);
    toggleEditorsFull();
    closeEditorsFull();
    expect(editorsFull()).toBe(false);
  });

  it('close when the screen leaves the phone layout', () => {
    let listener: (() => void) | undefined;
    const query = {
      matches: true,
      addEventListener: (_type: string, fn: () => void) => {
        listener = fn;
      },
      removeEventListener: vi.fn(),
    };
    const matchMedia = vi.fn(() => query);
    vi.stubGlobal('window', { matchMedia });

    const stop = closeEditorsFullOutsidePhoneLayout();
    expect(matchMedia).toHaveBeenCalledWith('(orientation: landscape) and (max-height: 500px)');
    toggleEditorsFull();

    // A change that stays inside the phone layout leaves them open.
    listener!();
    expect(editorsFull()).toBe(true);

    query.matches = false;
    listener!();
    expect(editorsFull()).toBe(false);

    stop();
    expect(query.removeEventListener).toHaveBeenCalledWith('change', listener);
  });

  it('stay as they are where the browser has no matchMedia', () => {
    vi.stubGlobal('window', {});
    const stop = closeEditorsFullOutsidePhoneLayout();
    toggleEditorsFull();
    expect(editorsFull()).toBe(true);
    expect(() => stop()).not.toThrow();
  });
});
