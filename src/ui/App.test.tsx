// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'solid-js/web';
import type { Actions } from '../app/types';
import { DEMO_SONGS } from '../model/demo';
import { PARAMS, PARAM_IDS } from '../model/params';
import { App } from './App';
import { createFakeStore, type FakeStore } from './dev/fakeStore';

let store: FakeStore;
let root: HTMLDivElement;
let dispose: () => void;
let spies: { [K in keyof Actions]: ReturnType<typeof vi.fn> };

const $ = <T extends Element = HTMLElement>(sel: string) => {
  const el = root.querySelector<T & Element>(sel);
  if (!el) throw new Error(`not found: ${sel}`);
  return el as unknown as T;
};
const $$ = (sel: string) => Array.from(root.querySelectorAll<HTMLElement>(sel));

function pointer(type: string, el: Element, init: PointerEventInit = {}) {
  const Ctor = (globalThis.PointerEvent ?? MouseEvent) as typeof PointerEvent;
  el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, ...init }));
}
function key(el: Element, k: string, init: KeyboardEventInit = {}) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
}

beforeEach(() => {
  store = createFakeStore({ timers: false });
  spies = {} as typeof spies;
  for (const name of Object.keys(store.actions) as (keyof Actions)[]) {
    spies[name] = vi.spyOn(store.actions, name) as unknown as ReturnType<typeof vi.fn>;
  }
  root = document.createElement('div');
  document.body.appendChild(root);
  dispose = render(() => <App store={store} />, root);
});

afterEach(() => {
  dispose();
  root.remove();
  store.dispose();
  vi.restoreAllMocks();
});

describe('param coverage', () => {
  it('has exactly one [data-param] control for each of the params', () => {
    expect(PARAMS.length).toBe(129);
    const counts = new Map<string, number>();
    for (const el of $$('[data-param]')) {
      const id = el.dataset.param!;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const id of PARAM_IDS) expect(counts.get(id), id).toBe(1);
    expect([...counts.keys()].sort()).toEqual([...PARAM_IDS].sort());
  });
});

describe('integration hooks', () => {
  it('renders the expected number of cells and buttons', () => {
    expect($$('[data-track^="bass"][data-step][data-note]')).toHaveLength(2 * 16 * 13);
    for (const flag of ['down', 'up', 'accent', 'slide']) {
      expect($$(`[data-track^="bass"][data-step][data-flag="${flag}"]`)).toHaveLength(2 * 16);
    }
    expect($$('[data-track^="drum"][data-voice][data-step]')).toHaveLength(2 * 11 * 16);
    expect($$('[data-track^="drum"][data-audition]')).toHaveLength(22);
    expect($$('[data-track="pcf"][data-step]')).toHaveLength(16);
    expect($$('[data-track="chord"][data-step][data-note]')).toHaveLength(16 * 13);
    expect($$('select[data-track="chord"][data-step][data-chord]')).toHaveLength(16);
    for (const flag of ['down', 'up', 'accent', 'tie']) {
      expect($$(`[data-track="chord"][data-step][data-flag="${flag}"]`)).toHaveLength(16);
    }
    for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord']) {
      expect($$(`[data-track="${t}"][data-pattern]`), t).toHaveLength(8);
      expect($$(`[data-track="${t}"][data-bank]`), t).toHaveLength(4);
      expect($$(`[data-track="${t}"][data-length]`), t).toHaveLength(1);
      const ops = $$(`[data-track="${t}"][data-op]`).map((e) => e.dataset.op).sort();
      const expected = ['clear', 'copy', 'paste', 'randomize', 'shiftLeft', 'shiftRight'];
      if (t.startsWith('bass') || t === 'chord') expected.push('transposeDown', 'transposeUp');
      expect(ops, t).toEqual(expected.sort());
    }
    for (const a of ['toggle-play', 'record', 'mode-pattern', 'mode-song', 'undo', 'redo', 'new', 'save', 'load', 'share', 'export-wav', 'start-audio']) {
      expect($$(`[data-action="${a}"]`), a).toHaveLength(1);
    }
    // One menu item per demo song.
    expect($$('[data-action="demo"]').map((e) => e.dataset.demo)).toEqual(DEMO_SONGS.map((d) => d.id));
    expect($$('[data-arr-track][data-arr-bar]')).toHaveLength(6 * store.state.song.arrangement.length);
  });

  it('arrangement cells follow the song length', () => {
    store.actions.setSongLength(21);
    expect($$('[data-arr-track][data-arr-bar]')).toHaveLength(6 * 21);
    expect($$('[data-arr-track="pcf"][data-arr-bar="20"]')).toHaveLength(1);
    expect($$('[data-arr-track="chord"][data-arr-bar="20"]')).toHaveLength(1);
  });

  it('pattern buttons switch with the bank', () => {
    $('[data-track="drumA"][data-bank="2"]').click();
    const idx = $$('[data-track="drumA"][data-pattern]').map((e) => Number(e.dataset.pattern));
    expect(idx).toEqual([16, 17, 18, 19, 20, 21, 22, 23]);
  });
});

describe('actions', () => {
  it('bass note cell sets the note, auditions it, and a second click makes a rest', () => {
    const cell = $('[data-track="bass2"][data-step="3"][data-note="5"]');
    cell.click();
    expect(spies.setBassStep).toHaveBeenLastCalledWith('bass2', 3, { note: 5, gate: true });
    expect(spies.auditionBass).toHaveBeenLastCalledWith('bass2', 3);
    expect(cell.classList.contains('on')).toBe(true);
    cell.click();
    expect(spies.setBassStep).toHaveBeenLastCalledWith('bass2', 3, { gate: false });
    expect(cell.classList.contains('on')).toBe(false);
  });

  it('flag toggles patch the step', () => {
    $('[data-track="bass1"][data-step="2"][data-flag="accent"]').click();
    expect(spies.setBassStep).toHaveBeenLastCalledWith('bass1', 2, { accent: true });
    $('[data-track="bass1"][data-step="2"][data-flag="slide"]').click();
    expect(spies.setBassStep).toHaveBeenLastCalledWith('bass1', 2, { slide: true });
    $('[data-track="bass1"][data-step="2"][data-flag="down"]').click();
    expect(spies.setBassStep).toHaveBeenLastCalledWith('bass1', 2, { oct: -1 });
    $('[data-track="bass1"][data-step="2"][data-flag="up"]').click();
    expect(spies.setBassStep).toHaveBeenLastCalledWith('bass1', 2, { oct: 1 });
    $('[data-track="bass1"][data-step="2"][data-flag="up"]').click();
    expect(spies.setBassStep).toHaveBeenLastCalledWith('bass1', 2, { oct: 0 });
  });

  it('chord note cell places a chord on that root, auditions it, and a second click makes a rest', () => {
    const cell = $('[data-track="chord"][data-step="3"][data-note="0"]');
    cell.click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(3, { note: 0, gate: true });
    expect(spies.auditionChord).toHaveBeenLastCalledWith(3);
    expect(cell.classList.contains('on')).toBe(true);
    // The step's chord is the default minor seventh: C, D#, G, A#. Its other notes are marked.
    const tones = $$('[data-track="chord"][data-step="3"].tone').map((e) => Number(e.dataset.note)).sort((a, b) => a - b);
    expect(tones).toEqual([3, 7, 10]);
    expect($$('[data-track="chord"][data-step="4"].tone')).toHaveLength(0);
    cell.click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(3, { gate: false });
    expect(cell.classList.contains('on')).toBe(false);
    expect($$('[data-track="chord"][data-step="3"].tone')).toHaveLength(0);
  });

  it('the Chord row names the chord of a step, picks another, and removes it', () => {
    const pick = (step: number, value: number) => {
      const sel = $<HTMLSelectElement>(`select[data-track="chord"][data-step="${step}"]`);
      sel.value = String(value);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return sel;
    };
    const name = (step: number) => $(`select[data-track="chord"][data-step="${step}"]`).parentElement!.querySelector('.chord-cell-name')!.textContent!.trim();
    const sel = $<HTMLSelectElement>('select[data-track="chord"][data-step="5"]');
    expect(sel.options).toHaveLength(13);
    expect(sel.value).toBe('-1');
    expect(name(5)).toBe('');

    // Picking a chord on an empty step places it there.
    pick(5, 0);
    expect(spies.setChordStep).toHaveBeenLastCalledWith(5, { chord: 0, gate: true });
    expect(spies.auditionChord).toHaveBeenLastCalledWith(5);
    expect(sel.value).toBe('0');
    expect(name(5)).toBe('M');
    expect($$('[data-track="chord"][data-step="5"].tone').map((e) => Number(e.dataset.note)).sort((a, b) => a - b)).toEqual([4, 7]);

    // The next chord placed on an empty step is of the kind picked last; a step that has one keeps its own.
    $('[data-track="chord"][data-step="6"][data-note="5"]').click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(6, { note: 5, gate: true, chord: 0 });
    pick(6, 7);
    expect(name(6)).toBe('m9');
    $('[data-track="chord"][data-step="5"][data-note="2"]').click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(5, { note: 2, gate: true });
    expect(name(5)).toBe('M');

    pick(5, -1);
    expect(spies.setChordStep).toHaveBeenLastCalledWith(5, { gate: false });
    expect(name(5)).toBe('');
    expect(sel.value).toBe('-1');
  });

  it('chord flag toggles patch the step', () => {
    $('[data-track="chord"][data-step="2"][data-flag="accent"]').click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(2, { accent: true });
    $('[data-track="chord"][data-step="2"][data-flag="tie"]').click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(2, { tie: true });
    $('[data-track="chord"][data-step="2"][data-flag="down"]').click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(2, { oct: -1 });
    $('[data-track="chord"][data-step="2"][data-flag="up"]').click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(2, { oct: 1 });
    $('[data-track="chord"][data-step="2"][data-flag="up"]').click();
    expect(spies.setChordStep).toHaveBeenLastCalledWith(2, { oct: 0 });
  });

  it('drum cell cycles off -> hit -> accent -> off', () => {
    const cell = $('[data-track="drumB"][data-voice="4"][data-step="7"]');
    pointer('pointerdown', cell);
    pointer('pointerup', cell);
    expect(spies.setDrumHit).toHaveBeenLastCalledWith('drumB', 4, 7, 1);
    pointer('pointerdown', cell);
    pointer('pointerup', cell);
    expect(spies.setDrumHit).toHaveBeenLastCalledWith('drumB', 4, 7, 2);
    expect(cell.classList.contains('acc')).toBe(true);
    cell.click(); // keyboard-style activation (detail 0)
    expect(spies.setDrumHit).toHaveBeenLastCalledWith('drumB', 4, 7, 0);
  });

  it('drag-paints drum cells with the first cell\'s new value', () => {
    const a = $('[data-track="drumA"][data-voice="2"][data-step="0"]');
    const b = $('[data-track="drumA"][data-voice="2"][data-step="1"]');
    const c = $('[data-track="drumA"][data-voice="2"][data-step="2"]');
    pointer('pointerdown', a);
    pointer('pointerover', b);
    pointer('pointerover', c);
    window.dispatchEvent(new Event('pointerup'));
    expect(store.state.song.patterns.drumA[0].rows[2].slice(0, 3)).toEqual([1, 1, 1]);
  });

  it('re-entering the cell a drag started on does not hang, and a fast drag fills skipped cells', () => {
    const a = $('[data-track="drumA"][data-voice="3"][data-step="4"]');
    const far = $('[data-track="drumA"][data-voice="3"][data-step="8"]');
    const back = $('[data-track="drumA"][data-voice="3"][data-step="2"]');
    pointer('pointerdown', a);
    // The pointer leaves the cell and comes back while still pressed: same cell again. This used
    // to walk "towards" the cell from itself and never return, freezing the page.
    pointer('pointerover', a);
    pointer('pointerover', a);
    pointer('pointerover', far); // skips steps 5..7
    pointer('pointerover', far);
    pointer('pointerover', back); // and back again, right to left
    window.dispatchEvent(new Event('pointerup'));
    const row = store.state.song.patterns.drumA[0].rows[3];
    expect(row.slice(2, 9)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(row[1]).toBe(0);
    expect(row[9]).toBe(0);
  });

  it('voice name auditions the drum', () => {
    $('[data-track="drumA"][data-audition="6"]').click();
    expect(spies.auditionDrum).toHaveBeenLastCalledWith('drumA', 6);
  });

  it('pcf cell toggles', () => {
    const cell = $('[data-track="pcf"][data-step="1"]');
    pointer('pointerdown', cell);
    expect(spies.setPcfStep).toHaveBeenLastCalledWith(1, true);
  });

  it('pattern select, ops, copy/paste and length', () => {
    $('[data-track="drumA"][data-bank="1"]').click();
    $('[data-track="drumA"][data-pattern="9"]').click();
    expect(spies.selectPattern).toHaveBeenLastCalledWith('drumA', 9);
    $('[data-track="bass2"][data-op="transposeUp"]').click();
    expect(spies.patternOp).toHaveBeenLastCalledWith('bass2', 'transposeUp');
    $('[data-track="pcf"][data-op="shiftLeft"]').click();
    expect(spies.patternOp).toHaveBeenLastCalledWith('pcf', 'shiftLeft');
    const paste = $<HTMLButtonElement>('[data-track="bass2"][data-op="paste"]');
    expect(paste.disabled).toBe(true);
    $('[data-track="bass1"][data-op="copy"]').click();
    expect(spies.copyPattern).toHaveBeenLastCalledWith('bass1');
    expect(paste.disabled).toBe(false);
    paste.click();
    expect(spies.pastePattern).toHaveBeenLastCalledWith('bass2');
    const len = $('[data-track="drumB"][data-length]');
    key(len, 'ArrowDown');
    expect(spies.setPatternLength).toHaveBeenLastCalledWith('drumB', 15);
    expect(len.dataset.length).toBe('15');
  });

  it('shows a queued pattern while playing', () => {
    store.setState('transport', 'playing', true);
    store.actions.selectPattern('bass1', 2);
    store.setState('active', 'bass1', 0);
    const btn = $('[data-track="bass1"][data-pattern="2"]');
    expect(btn.classList.contains('queued')).toBe(true);
    expect($('[data-track="bass1"][data-pattern="0"]').classList.contains('sounding')).toBe(true);
  });

  it('transport buttons', () => {
    $('[data-action="start-audio"]').click();
    expect(spies.startAudio).toHaveBeenCalledTimes(1);
    $('[data-action="mode-song"]').click();
    expect(spies.setMode).toHaveBeenLastCalledWith('song');
    $('[data-action="record"]').click();
    expect(spies.setRecording).toHaveBeenLastCalledWith(true);
    $('[data-action="toggle-play"]').click();
    expect(spies.togglePlay).toHaveBeenCalledTimes(1);
    expect(store.state.transport.playing).toBe(true);
    $('[data-action="mode-pattern"]').click();
    expect(spies.setMode).toHaveBeenLastCalledWith('pattern');
  });

  it('the File menu lists the demo songs by name and style; picking one loads it and closes the menu', () => {
    const menu = $('.doc-items');
    expect(menu.classList.contains('open')).toBe(false);
    $('.doc-button').click();
    expect(menu.classList.contains('open')).toBe(true);
    const items = $$('[data-action="demo"]');
    expect(items.length).toBeGreaterThanOrEqual(4);
    items.forEach((item, i) => {
      expect(item.getAttribute('role')).toBe('menuitem');
      expect(item.textContent).toContain(DEMO_SONGS[i].name);
      expect(item.querySelector('small')!.textContent).toBe(DEMO_SONGS[i].style);
    });
    items[2].click();
    expect(spies.loadDemo).toHaveBeenCalledTimes(1);
    expect(spies.loadDemo).toHaveBeenCalledWith(DEMO_SONGS[2].id);
    expect(menu.classList.contains('open')).toBe(false);
  });

  it('keyboard shortcuts: space plays, mod+z undoes, shift+mod+z redoes', () => {
    key(document.body, ' ', { code: 'Space' });
    expect(spies.togglePlay).toHaveBeenCalledTimes(1);
    key(document.body, 'z', { ctrlKey: true });
    expect(spies.undo).toHaveBeenCalledTimes(1);
    key(document.body, 'z', { metaKey: true, shiftKey: true });
    expect(spies.redo).toHaveBeenCalledTimes(1);
    // Not while typing in the song name.
    const input = $<HTMLInputElement>('.song-name input');
    key(input, ' ', { code: 'Space' });
    expect(spies.togglePlay).toHaveBeenCalledTimes(1);
  });

  it('arrangement: select a cell, pick a pattern, keys and locate', () => {
    const cell = $('[data-arr-track="bass2"][data-arr-bar="3"]');
    pointer('pointerdown', cell);
    window.dispatchEvent(new Event('pointerup'));
    expect(cell.classList.contains('sel')).toBe(true);
    root.querySelectorAll<HTMLElement>('.arr-picker .bank')[1].click(); // bank B
    $('[data-arr-pick="10"]').click();
    expect(spies.setArrangementCell).toHaveBeenLastCalledWith('bass2', 3, 10);
    expect(cell.textContent).toBe('B3');
    $('[data-arr-pick="-1"]').click();
    expect(spies.setArrangementCell).toHaveBeenLastCalledWith('bass2', 3, -1);
    key(cell, '4');
    expect(spies.setArrangementCell).toHaveBeenLastCalledWith('bass2', 3, 11);
    key(cell, 'Delete');
    expect(spies.setArrangementCell).toHaveBeenLastCalledWith('bass2', 3, -1);
    $('[data-locate="5"]').click();
    expect(spies.locate).toHaveBeenLastCalledWith(5);
  });

  it('arrangement: dragging from a bar repeats it along the track', () => {
    const t = store.state.song.arrangement.tracks.drumB;
    expect(t[4]).toBe(0);
    pointer('pointerdown', $('[data-arr-track="drumB"][data-arr-bar="4"]'));
    pointer('pointerover', $('[data-arr-track="drumB"][data-arr-bar="5"]'));
    pointer('pointerover', $('[data-arr-track="bass1"][data-arr-bar="6"]')); // other track: ignored
    window.dispatchEvent(new Event('pointerup'));
    expect(spies.setArrangementCell).not.toHaveBeenCalledWith('bass1', 6, expect.anything());
    store.actions.setArrangementCell('drumB', 6, 3);
    pointer('pointerdown', $('[data-arr-track="drumB"][data-arr-bar="6"]'));
    pointer('pointerover', $('[data-arr-track="drumB"][data-arr-bar="7"]'));
    pointer('pointerover', $('[data-arr-track="drumB"][data-arr-bar="8"]'));
    window.dispatchEvent(new Event('pointerup'));
    expect(store.state.song.arrangement.tracks.drumB.slice(6, 9)).toEqual([3, 3, 3]);
  });

  it('song length and loop controls (arrangement opens in song mode)', () => {
    expect(root.querySelector('[data-song-length]')).toBeNull();
    store.actions.setMode('song');
    key($('[data-song-length]'), 'ArrowUp');
    expect(spies.setSongLength).toHaveBeenLastCalledWith(17);
    $('[data-loop="enabled"]').click();
    expect(spies.setLoop).toHaveBeenLastCalledWith({ enabled: false });
    key($('[data-loop="start"]'), 'ArrowUp');
    expect(spies.setLoop).toHaveBeenLastCalledWith({ start: 5 });
  });
});

describe('knob', () => {
  it('keyboard changes call setParam', () => {
    const knob = $('[data-param="bass1.cutoff"]');
    expect(knob.getAttribute('role')).toBe('slider');
    expect(knob.getAttribute('aria-label')).toBe('Bass 1 Cutoff');
    const v = store.state.live['bass1.cutoff'];
    key(knob, 'ArrowUp');
    expect(spies.setParam).toHaveBeenLastCalledWith('bass1.cutoff', v + 0.01);
    key(knob, 'End');
    expect(spies.setParam).toHaveBeenLastCalledWith('bass1.cutoff', 1);
    expect(knob.getAttribute('aria-valuenow')).toBe('1');
    key(knob, 'Home');
    expect(spies.setParam).toHaveBeenLastCalledWith('bass1.cutoff', 0);
  });

  it('drag is bracketed by begin/endGesture', () => {
    const knob = $('[data-param="drumA.bd.decay"]');
    pointer('pointerdown', knob, { clientY: 200 });
    expect(spies.beginGesture).toHaveBeenCalledWith('drumA.bd.decay');
    pointer('pointermove', knob, { clientY: 170 });
    expect(spies.setParam).toHaveBeenCalled();
    expect(spies.setParam.mock.calls.at(-1)![0]).toBe('drumA.bd.decay');
    pointer('pointerup', knob, { clientY: 170 });
    expect(spies.endGesture).toHaveBeenCalledWith('drumA.bd.decay');
    expect(store.state.live['drumA.bd.decay']).toBeGreaterThan(0.4);
  });

  it('reads live values, not song params', () => {
    store.setState('live', 'pcf.freq', 0.9);
    expect($('[data-param="pcf.freq"]').getAttribute('aria-valuenow')).toBe('0.9');
  });

  it('double-click resets, alt-click clears automation', () => {
    const knob = $('[data-param="bass1.cutoff"]');
    knob.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(spies.resetParam).toHaveBeenCalledWith('bass1.cutoff');
    expect(knob.querySelector('.auto-mark')).not.toBeNull();
    pointer('pointerdown', knob, { altKey: true });
    expect(spies.clearAutomation).toHaveBeenCalledWith('bass1.cutoff');
    expect(knob.querySelector('.auto-mark')).toBeNull();
  });

  it('Shift-click on Mute or Solo queues the change for the end of the pattern', () => {
    const shiftClick = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    store.setState('transport', 'playing', true);
    const mute = $('[data-param="drumB.mute"]');
    shiftClick(mute);
    expect(spies.queueParam).toHaveBeenLastCalledWith('drumB.mute', 1);
    expect(spies.setParam).not.toHaveBeenCalled();
    expect(mute.classList.contains('queued')).toBe(true);
    expect(mute.getAttribute('aria-checked')).toBe('false'); // not switched yet
    expect(mute.title).toContain('turns on when the pattern ends');
    shiftClick(mute); // again: take it back
    expect(spies.queueParam).toHaveBeenLastCalledWith('drumB.mute', 0);
    expect(mute.classList.contains('queued')).toBe(false);

    shiftClick($('[data-param="bass1.solo"]'));
    expect(spies.queueParam).toHaveBeenLastCalledWith('bass1.solo', 1);
    $('[data-param="bass1.solo"]').click(); // a plain click switches now and ends the wait
    expect(spies.setParam).toHaveBeenLastCalledWith('bass1.solo', 1);
    expect($('[data-param="bass1.solo"]').classList.contains('queued')).toBe(false);

    spies.queueParam.mockClear();
    shiftClick($('[data-param="bass2.dist"]')); // other switches do not queue
    expect(spies.queueParam).not.toHaveBeenCalled();
    expect(spies.setParam).toHaveBeenLastCalledWith('bass2.dist', 1);
  });

  it('switches and selects set their params', () => {
    $('[data-param="drumB.mute"]').click();
    expect(spies.setParam).toHaveBeenLastCalledWith('drumB.mute', 1);
    $('[data-param="bass2.solo"]').click();
    expect(spies.setParam).toHaveBeenLastCalledWith('bass2.solo', 1);
    $('[data-param="bass1.wave"]').click();
    expect(spies.setParam).toHaveBeenLastCalledWith('bass1.wave', 1);
    const sel = $<HTMLSelectElement>('[data-param="comp.target"]');
    sel.value = '4';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(spies.setParam).toHaveBeenLastCalledWith('comp.target', 4);
    const steps = $('[data-param="delay.steps"]');
    key(steps, 'ArrowUp');
    expect(spies.setParam).toHaveBeenLastCalledWith('delay.steps', 3);
  });
});

describe('playhead and rendering granularity', () => {
  const play = (step: number) => {
    store.setState('transport', { playing: true, mode: 'pattern', step, bar: Math.floor(step / 16) });
  };

  it('moves the playhead highlight with transport.step', () => {
    play(5);
    const cols = $$('.module-bass')[0].querySelectorAll('.roll-col');
    expect(cols[5].classList.contains('playing')).toBe(true);
    expect($('[data-track="drumA"][data-voice="0"][data-step="5"]').classList.contains('playing')).toBe(true);
    expect($('[data-track="pcf"][data-step="5"]').classList.contains('playing')).toBe(true);
    play(6);
    expect(cols[5].classList.contains('playing')).toBe(false);
    expect(cols[6].classList.contains('playing')).toBe(true);
    expect($$('.module-bass')[0].querySelectorAll('.roll-col.playing')).toHaveLength(1);
    // Pattern length wraps the playhead: bass1 A2 is 12 steps long.
    store.setState('active', 'bass1', 1);
    play(13);
    expect(cols[1].classList.contains('playing')).toBe(true);
    store.setState('transport', 'playing', false);
    expect($$('.playing')).toHaveLength(0);
  });

  it('a step change re-creates no cells and touches only the affected elements', async () => {
    play(0);
    const cells = $$('[data-step]');
    const arr = $$('[data-arr-bar]');
    const mutated = new Set<Node>();
    let childListChanges = 0;
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'childList') childListChanges++;
        mutated.add(r.target);
      }
    });
    mo.observe(root, { subtree: true, attributes: true, childList: true, characterData: true });
    for (let s = 1; s <= 20; s++) {
      play(s);
      store.setState('meters', 'devices', 'drumA', (s % 5) / 5);
    }
    await Promise.resolve();
    mo.disconnect();
    const after = $$('[data-step]');
    expect(after.length).toBe(cells.length);
    after.forEach((el, i) => expect(el).toBe(cells[i]));
    $$('[data-arr-bar]').forEach((el, i) => expect(el).toBe(arr[i]));
    // Only text nodes of the position readout change content; no element is added or removed.
    expect(childListChanges).toBe(0);
    // Per step at most: 2 bass columns x2, (11 cells + 1 header) x2 x2 drums, 2 pcf cells, 2 strip pads,
    // plus a few readouts. Over 16 distinct columns that bounds the set well below the grid size.
    const mutatedCells = [...mutated].filter((n) => n instanceof HTMLElement && n.matches('[data-note]'));
    expect(mutatedCells).toHaveLength(0); // the bass highlight is on the column, not on 208 cells
  });

  it('one step change mutates only the two affected columns and the readouts', async () => {
    play(3);
    const mutated = new Set<Node>();
    const mo = new MutationObserver((records) => records.forEach((r) => mutated.add(r.target)));
    mo.observe(root, { subtree: true, attributes: true, childList: true, characterData: true });
    play(4);
    await Promise.resolve();
    mo.disconnect();
    // 2 bass columns x 2 + 2 chord columns + (11 drum cells + 1 header) x 2 columns x 2 kits + 2 pcf cells
    // + 2 header strip pads + 1 step readout text node = 59, out of 1500+ elements.
    const kinds = [...mutated].map((n) => (n instanceof HTMLElement ? n.className.split(" ")[0] : n.nodeName));
    expect(mutated.size, JSON.stringify(kinds)).toBeLessThanOrEqual(59);
    const total = root.querySelectorAll('*').length;
    expect(total).toBeGreaterThan(1500);
  });
});
