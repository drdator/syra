// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'solid-js/web';
import type { Actions } from '../app/types';
import { createMidi, type Midi, type MidiPort } from '../midi';
import { App } from './App';
import { createFakeStore, type FakeStore } from './dev/fakeStore';

let store: FakeStore;
let midi: Midi;
let root: HTMLDivElement;
let dispose: () => void;
let send: (data: number[]) => void;
let spies: { [K in keyof Actions]: ReturnType<typeof vi.fn> };

const $ = <T extends Element = HTMLElement>(sel: string) => {
  const el = root.querySelector<T & Element>(sel);
  if (!el) throw new Error(`not found: ${sel}`);
  return el as unknown as T;
};
const has = (sel: string) => root.querySelector(sel) !== null;

/** A press and the click that follows it, as a mouse makes them. */
function click(el: Element) {
  const Ctor = (globalThis.PointerEvent ?? MouseEvent) as typeof PointerEvent;
  el.dispatchEvent(new Ctor('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1 }));
  el.dispatchEvent(new Ctor('pointerup', { bubbles: true, cancelable: true, button: 0, pointerId: 1 }));
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}
function key(el: Element, k: string) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
}

function mount(withPort = true) {
  const port: MidiPort = {
    async open(on) {
      send = (data) => on.message(data);
      on.inputs(['Test Keys']);
      return () => {};
    },
  };
  midi = createMidi(store, { port: withPort ? port : null, storage: null });
  dispose = render(() => <App store={store} midi={midi} />, root);
}

beforeEach(() => {
  store = createFakeStore({ timers: false });
  spies = {} as typeof spies;
  for (const name of Object.keys(store.actions) as (keyof Actions)[]) {
    spies[name] = vi.spyOn(store.actions, name) as unknown as ReturnType<typeof vi.fn>;
  }
  root = document.createElement('div');
  document.body.appendChild(root);
});

afterEach(() => {
  dispose();
  midi.dispose();
  root.remove();
  store.dispose();
  vi.restoreAllMocks();
});

/** Choose a file in a file input, as the browser's dialog does. */
function choose(input: HTMLInputElement, name: string, text: string) {
  const file = new File([text], name, { type: 'application/json' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('MIDI mappings in the File menu', () => {
  it('saves the mappings to a file, when there are some', async () => {
    mount();
    const save = $<HTMLButtonElement>('[data-action="save-midi"]');
    expect(save.disabled).toBe(true);
    expect(save.textContent).toContain('none yet');
    midi.setLearning(true);
    await Promise.resolve();
    midi.select('bass1.cutoff');
    send([0xb0, 21, 64]);
    midi.setLearning(false);
    expect(save.disabled).toBe(false);
    expect(save.textContent).toContain('1 mapped');

    const saved: { blob: Blob; name: string }[] = [];
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ blob: new Blob(), name: this.download });
    });
    URL.createObjectURL ??= () => 'blob:test';
    URL.revokeObjectURL ??= () => {};
    click(save);
    await Promise.resolve();
    expect(anchorClick).toHaveBeenCalledTimes(1);
    expect(saved[0].name).toBe('syra-midi-mappings.json');
  });

  it('loads mappings from a file in place of those there, and says so; another file is refused', async () => {
    mount();
    const input = $<HTMLInputElement>('[data-input="midi-file"]');
    const text = JSON.stringify({ format: 'syra-midi', version: 1, maps: [{ source: 'cc:0:21', target: 'bass1.cutoff' }, { source: 'note:0:60', target: '@play' }] });
    choose(input, 'desk.json', text);
    await vi.waitFor(() => expect(midi.state.maps).toHaveLength(2));
    expect(spies.notify).toHaveBeenLastCalledWith('info', 'Loaded 2 MIDI mappings from desk.json.');
    // Loaded mappings work at once.
    await Promise.resolve();
    send([0xb0, 21, 127]);
    expect(spies.setParam).toHaveBeenLastCalledWith('bass1.cutoff', 1);

    choose(input, 'song.syra.json', store.actions.exportSongText());
    await vi.waitFor(() => expect(spies.notify).toHaveBeenLastCalledWith('error', 'song.syra.json is not a file of MIDI mappings.'));
    expect(midi.state.maps).toHaveLength(2);
  });
});

describe('MIDI learn', () => {
  it('is not offered where there is no MIDI', () => {
    mount(false);
    expect(has('[data-action="midi-learn"]')).toBe(false);
    expect(has('[data-action="save-midi"]')).toBe(false);
    expect(has('[data-action="load-midi"]')).toBe(false);
    expect(has('.midi-dock')).toBe(false);
  });

  it('the MIDI button turns learning on: the dock comes up and every mappable control is marked', async () => {
    mount();
    expect(has('.midi-dock')).toBe(false);
    expect(has('.midi-tag')).toBe(false);
    click($('[data-action="midi-learn"]'));
    await Promise.resolve();
    expect($('[data-action="midi-learn"]').getAttribute('aria-pressed')).toBe('true');
    expect($('.syra').classList.contains('midi-learning')).toBe(true);
    expect($('.midi-dock').textContent).toContain('Test Keys');
    expect($('.midi-dock').textContent).toContain('Click a knob');
    // Knobs, switches, menus, the transport's buttons and the pattern buttons.
    for (const sel of ['.knob[data-param="bass1.cutoff"]', '[data-param="bass1.mute"]', '.pselect:has([data-param="comp.target"])', '[data-midi="@play"]', '[data-midi="pattern:drumA:2"]']) {
      expect(has(`${sel} .midi-tag`), sel).toBe(true);
    }
  });

  it('a click picks a control instead of working it, and the next message is mapped to it', async () => {
    mount();
    click($('[data-action="midi-learn"]'));
    await Promise.resolve();

    const knob = $('.knob[data-param="bass1.cutoff"]');
    click(knob);
    expect(midi.state.selected).toBe('bass1.cutoff');
    expect(spies.beginGesture).not.toHaveBeenCalled();
    expect(knob.querySelector('.midi-tag')!.classList.contains('sel')).toBe(true);
    expect($('.midi-now').textContent).toContain('Bass 1 Cutoff');

    send([0xb0, 21, 64]);
    expect(knob.querySelector('.midi-tag')!.textContent).toBe('CC 21');
    expect($('.midi-now').textContent).toContain('is mapped to CC 21, channel 1');
    expect(spies.setParam).not.toHaveBeenCalled();

    // A switch, the Play button and a pattern button are picked, not worked.
    click($('[data-param="bass1.mute"]'));
    send([0x90, 36, 100]);
    click($('[data-midi="@play"]'));
    send([0x90, 60, 100]);
    click($('[data-midi="pattern:drumA:2"]'));
    send([0x90, 40, 100]);
    expect(spies.setParam).not.toHaveBeenCalled();
    expect(spies.togglePlay).not.toHaveBeenCalled();
    expect(spies.selectPattern).not.toHaveBeenCalled();
    expect($('[data-midi="@play"] .midi-tag').textContent).toBe('C3');
    expect(midi.state.maps.map((m) => m.target)).toEqual(['bass1.cutoff', 'bass1.mute', '@play', 'pattern:drumA:2']);

    // The keys of a focused control rest too; Enter picks it.
    key(knob, 'ArrowUp');
    expect(spies.setParam).not.toHaveBeenCalled();
    key(knob, 'Enter');
    expect(midi.state.selected).toBe('bass1.cutoff');
  });

  it('lists the mappings; Delete removes the picked one; Done and Escape leave, and then the controller plays', async () => {
    mount();
    click($('[data-action="midi-learn"]'));
    await Promise.resolve();
    click($('.knob[data-param="bass1.cutoff"]'));
    send([0xb0, 21, 0]);
    click($('[data-param="bass1.mute"]'));
    send([0xb0, 40, 127]);

    click($('[data-action="midi-list"]'));
    const rows = () => Array.from(root.querySelectorAll('.midi-list li:not(.midi-all)')).map((li) => li.querySelector('.midi-pick')!.textContent);
    expect(rows()).toEqual(['CC 21, channel 1Bass 1 Cutoff', 'CC 40, channel 1Bass 1 Mute']);
    // The switch's mapping can be set to follow the controller; the knob's has no such choice.
    const mode = $('.midi-list li:nth-child(2) [aria-pressed]');
    expect(mode.textContent).toBe('Flips');
    click(mode);
    expect(midi.mapOf('bass1.mute')?.follow).toBe(true);
    expect(has('.midi-list li:nth-child(1) [aria-pressed]')).toBe(false);

    key(document.body, 'Delete');
    expect(rows()).toEqual(['CC 21, channel 1Bass 1 Cutoff']);

    key(document.body, 'Escape');
    expect(has('.midi-dock')).toBe(false);
    expect(has('.midi-tag')).toBe(false);
    send([0xb0, 21, 127]);
    expect(spies.setParam).toHaveBeenLastCalledWith('bass1.cutoff', 1);

    // Out of learning the controls work as ever.
    click($('[data-midi="@play"]'));
    expect(spies.togglePlay).toHaveBeenCalledTimes(1);

    click($('[data-action="midi-learn"]'));
    click($('[data-action="midi-list"]'));
    click($('[data-action="midi-clear"]'));
    expect(midi.state.maps).toEqual([]);
    click($('[data-action="midi-done"]'));
    expect(midi.state.learning).toBe(false);
  });
});
