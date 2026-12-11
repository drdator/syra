// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'solid-js/web';
import { unwrap } from 'solid-js/store';
import type { Actions } from '../app/types';
import { CHORD_TYPES } from '../model/chords';
import { DEMO_SONGS } from '../model/demo';
import { PARAMS, PARAM_IDS, type ParamId } from '../model/params';
import { App } from './App';
import { createFakeStore, type FakeStore } from './dev/fakeStore';
import { closeEditorsFull, editorsFull } from './editorFull';
import { phoneLayout, watchPhoneLayout } from './phoneLayout';
import { showPage } from './page';
import { forgetSongFiles, type SongFileHandle } from './songFile';
import { songFromFile, songToFile } from '../model/file';
import { sampleBank, sampleFromAudio } from '../model/samples';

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
  closeEditorsFull();
  showPage('bass1');
  vi.restoreAllMocks();
});

describe('help', () => {
  it('explains what is offered here, and shows the open-source licences when asked', async () => {
    const fetched = vi.fn(async () => new Response('SYRA is built with the open-source software below.'));
    vi.stubGlobal('fetch', fetched);
    try {
      $('.help-button').click();
      const heads = $$('.help-sheet dt').map((d) => d.textContent);
      expect(heads).toContain('Knobs');
      // No MIDI here (the test has no controller port), so no word about it.
      expect(heads).not.toContain('MIDI');
      expect(root.querySelector('.licences pre')).toBeNull();
      $('[data-action="licences"]').click();
      expect(fetched).toHaveBeenCalledWith('./licenses.txt');
      await vi.waitFor(() => expect($('.licences pre').textContent).toContain('open-source software'));
      // Closed and opened again, it is not fetched twice.
      $('[data-action="licences"]').click();
      $('[data-action="licences"]').click();
      expect(fetched).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('param coverage', () => {
  it('has exactly one [data-param] control for each of the params, beside the mixer page', () => {
    expect(PARAMS.length).toBe(194);
    const counts = new Map<string, number>();
    for (const el of $$('[data-param]')) {
      if (el.closest('.mixer')) continue;
      const id = el.dataset.param!;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const id of PARAM_IDS) expect(counts.get(id), id).toBe(1);
    expect([...counts.keys()].sort()).toEqual([...PARAM_IDS].sort());
  });

  it('the mixer has each channel\'s mixer controls and the master level a second time; the level as a fader and as a knob', () => {
    const ids = $$('.mixer [data-param]').map((el) => el.dataset.param!);
    // The board shows the fader and a phone's page the knob: each layout its one.
    const want = ['bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler'].flatMap((d) =>
      ['level', 'level', 'pan', 'filter', 'delaySend', 'reverbSend', 'duck', 'dist', 'mute', 'solo'].map((k) => `${d}.${k}`),
    );
    expect(ids).toEqual([...want, 'master.level', 'master.level']);
    for (const id of ['bass1.level', 'bass2.level', 'drumA.level', 'drumB.level', 'chord.level', 'sampler.level', 'master.level']) {
      expect($$(`.mixer [data-param="${id}"]`).map((el) => el.className.split(' ')[0]), id).toEqual(['fader', 'knob']);
    }
    expect($$('.mixer .fader')).toHaveLength(7);
    expect($$('.module .fader')).toHaveLength(0);
  });
});

describe('chord synth: mode', () => {
  it('Mode picks how the synth makes its sound, and the first two controls are named after what they do in it', () => {
    store.actions.setParams({ 'chord.mode': 0, 'chord.ratio': 2, 'chord.fm': 0.4 });
    // A switch with both names printed on it, like Wave on the basses.
    const mode = $('[data-param="chord.mode"]');
    expect(mode.tagName).toBe('BUTTON');
    expect(mode.getAttribute('role')).toBe('switch');
    expect(mode.closest('.ctl-group.sound')).not.toBeNull();
    expect(mode.getAttribute('aria-label')).toBe('Chords Mode: FM');
    expect(mode.getAttribute('aria-checked')).toBe('false');
    const names = () => Array.from(mode.querySelectorAll('.choice-opt')).map((o) => [o.textContent, o.classList.contains('sel')]);
    expect(names()).toEqual([['FM', true], ['VA', false]]);
    expect(mode.closest('.ctl')!.querySelector('.ctl-label')!.textContent).toBe('Mode');
    const selector = $('[data-param="chord.ratio"]');
    const bright = $('[data-param="chord.fm"]');
    expect(selector.getAttribute('aria-label')).toBe('Chords Ratio');
    expect(selector.getAttribute('aria-valuetext')).toBe('2');
    expect(selector.textContent).toContain('Ratio');
    expect(bright.getAttribute('aria-label')).toBe('Chords FM');
    expect(bright.textContent).toContain('FM');

    mode.click();
    expect(spies.setParam).toHaveBeenLastCalledWith('chord.mode', 1);
    expect(mode.getAttribute('aria-label')).toBe('Chords Mode: VA');
    expect(mode.getAttribute('aria-checked')).toBe('true');
    expect(names()).toEqual([['FM', false], ['VA', true]]);
    expect(mode.getAttribute('title')).toContain('virtual analog');
    expect(selector.getAttribute('aria-label')).toBe('Chords Wave');
    expect(selector.getAttribute('aria-valuetext')).toBe('Square');
    expect(selector.getAttribute('title')).toContain('Chords Wave: Square');
    expect(selector.textContent).toContain('Wave');
    expect(selector.textContent).not.toContain('Ratio');
    expect(bright.getAttribute('aria-label')).toBe('Chords Cutoff');
    expect(bright.textContent).toContain('Cutoff');
    // The value of the knob is the same; so are the other controls.
    expect(bright.getAttribute('aria-valuetext')).toBe('40');
    expect($('[data-param="chord.decay"]').getAttribute('aria-label')).toBe('Chords Decay');
    expect($('[data-param="bass1.cutoff"]').getAttribute('aria-label')).toBe('Bass 1 Cutoff');
    // The selector steps through the waves.
    key(selector, 'ArrowUp');
    expect(spies.setParam).toHaveBeenLastCalledWith('chord.ratio', 3);
    expect(selector.getAttribute('aria-valuetext')).toBe('Pulse');
    // And back.
    mode.click();
    expect(spies.setParam).toHaveBeenLastCalledWith('chord.mode', 0);
    expect(selector.getAttribute('aria-label')).toBe('Chords Ratio');
    expect(bright.getAttribute('aria-label')).toBe('Chords FM');
  });

  it('Arp and its Rate are lists among the tools of the pattern, and say how the chords are played', () => {
    const arp = $<HTMLSelectElement>('select[data-param="chord.arp"]');
    // Not among the controls of the sound, which are as they were (and the panel as tall as it was)...
    expect($$('.module-chord .ctl-group.sound [data-param]').map((el) => el.dataset.param!.split('.')[1])).toEqual(['mode', 'ratio', 'fm', 'decay', 'attack', 'release', 'detune', 'accent']);
    // ...but in a box of their own at the right of the tools, before the ones every track has there.
    const box = arp.closest<HTMLElement>('.module-chord .pattern-tools .arp-tools')!;
    expect(box).not.toBeNull();
    expect([box.getAttribute('role'), box.getAttribute('aria-label')]).toEqual(['group', 'Arpeggiator']);
    expect(Array.from(box.querySelectorAll<HTMLElement>('[data-param]')).map((el) => el.dataset.param)).toEqual(['chord.arp', 'chord.arpRate']);
    expect(box.previousElementSibling!.className).toBe('tool-spacer');
    expect(box.nextElementSibling!.querySelector('[data-op="randomize"]')).not.toBeNull();
    // The other tracks have no such tools.
    expect($$('.arp-tools')).toHaveLength(1);
    expect(arp.getAttribute('aria-label')).toBe('Chords Arp');
    expect(arp.closest('.ctl')!.querySelector('.ctl-label')!.textContent).toBe('Arp');
    expect(arp.closest('.ctl')!.getAttribute('title')).toContain('one at a time');
    expect(Array.from(arp.options).map((o) => o.textContent!.trim())).toEqual(['Off', 'Up', 'Down', 'Up-Down', 'Random']);
    // Off until it is asked for.
    expect(arp.value).toBe('0');
    arp.value = '3';
    arp.dispatchEvent(new Event('change', { bubbles: true }));
    expect(spies.setParam).toHaveBeenLastCalledWith('chord.arp', 3);
    expect(arp.value).toBe('3');
    // A preset is a sound: it leaves the arpeggiator as it is.
    const presets = $<HTMLSelectElement>('.module-chord [data-preset]');
    presets.value = '2';
    presets.dispatchEvent(new Event('change', { bubbles: true }));
    expect(Object.keys(spies.setParams.mock.calls.at(-1)![0] as object).filter((id) => id.startsWith('chord.arp'))).toEqual([]);
    expect(arp.value).toBe('3');
    // How often it plays a note: a note a step until another rate is asked for.
    const rate = $<HTMLSelectElement>('select[data-param="chord.arpRate"]');
    expect(rate.closest('.ctl')!.previousElementSibling).toBe(arp.closest('.ctl'));
    expect(rate.getAttribute('aria-label')).toBe('Chords Arp Rate');
    expect(rate.closest('.ctl')!.querySelector('.ctl-label')!.textContent).toBe('Rate');
    expect(rate.closest('.ctl')!.getAttribute('title')).toContain('How often');
    expect(Array.from(rate.options).map((o) => o.textContent!.trim())).toEqual(['1/4', '3/16', '1/8', '1/12', '1/16', '1/24', '1/32']);
    expect(rate.selectedOptions[0].textContent!.trim()).toBe('1/16');
    rate.value = '1';
    rate.dispatchEvent(new Event('change', { bubbles: true }));
    expect(spies.setParam).toHaveBeenLastCalledWith('chord.arpRate', 1);
    expect(rate.selectedOptions[0].textContent!.trim()).toBe('3/16');
    // The automation lane lists it among the controls of the chords.
    expect($<HTMLOptionElement>('[data-lane-param] optgroup[label="Chords"] option[value="chord.arp"]').textContent!.trim()).toBe('Chords Arp');
    expect($<HTMLOptionElement>('[data-lane-param] optgroup[label="Chords"] option[value="chord.arpRate"]').textContent!.trim()).toBe('Chords Arp Rate');
  });

  it('on a phone the arpeggiator is under the knobs: the tools of the pattern have no room for it there', () => {
    let listener: (() => void) | undefined;
    const query = {
      matches: true,
      addEventListener: (_type: string, fn: () => void) => {
        listener = fn;
      },
      removeEventListener: vi.fn(),
    };
    const matchMedia = vi.fn(() => query);
    vi.stubGlobal('matchMedia', matchMedia);
    try {
      const stop = watchPhoneLayout();
      expect(matchMedia).toHaveBeenCalledWith('(orientation: landscape) and (max-height: 500px)');
      expect(phoneLayout()).toBe(true);
      // After the synth's own controls, in the order of the panel; each control once on the page.
      expect($$('.module-chord .ctl-group.sound [data-param]').map((el) => el.dataset.param!.split('.')[1])).toEqual(['mode', 'ratio', 'fm', 'decay', 'attack', 'release', 'detune', 'accent', 'arp', 'arpRate']);
      expect($$('.arp-tools')).toHaveLength(0);
      expect($$('[data-param="chord.arp"], [data-param="chord.arpRate"]')).toHaveLength(2);
      // They are the same controls there.
      const rate = $<HTMLSelectElement>('select[data-param="chord.arpRate"]');
      rate.value = '0';
      rate.dispatchEvent(new Event('change', { bubbles: true }));
      expect(spies.setParam).toHaveBeenLastCalledWith('chord.arpRate', 0);
      // The phone is turned upright, or the window made larger: back among the tools, as it was set.
      query.matches = false;
      listener!();
      expect(phoneLayout()).toBe(false);
      expect($$('.module-chord .ctl-group.sound .pselect')).toHaveLength(0);
      expect($<HTMLSelectElement>('.arp-tools select[data-param="chord.arpRate"]').value).toBe('0');
      stop();
      expect(query.removeEventListener).toHaveBeenCalledWith('change', listener);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the automation lane and the control menu call them the same', () => {
    const option = () => $<HTMLOptionElement>('[data-lane-param] optgroup[label="Chords"] option[value="chord.fm"]').textContent!.trim();
    store.actions.setParam('chord.mode', 0);
    expect(option()).toBe('Chords FM');
    store.actions.setParam('chord.mode', 1);
    expect(option()).toBe('Chords Cutoff');
    expect($<HTMLOptionElement>('[data-lane-param] option[value="chord.ratio"]').textContent!.trim()).toBe('Chords Wave');
    $('[data-param="chord.fm"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect($('.ctx-menu .ctx-title').textContent).toBe('Chords Cutoff');
  });
});

describe('the song as a file', () => {
  /** A file on a disk that is only here: what was written to it, and how often it was asked for. */
  class DiskFile implements SongFileHandle {
    /** Counts every write and every refusal, of any file. */
    static touched = 0;
    bytes: Uint8Array;
    writes = 0;
    /** Set to make the next write fail the way a browser would. */
    fails: string | null = null;
    constructor(
      readonly name: string,
      text = '',
    ) {
      this.bytes = new TextEncoder().encode(text);
    }
    /** The song the file holds, as JSON text. */
    get text(): string {
      return JSON.stringify(songFromFile(this.bytes).song);
    }
    async getFile() {
      return new File([this.bytes as Uint8Array<ArrayBuffer>], this.name);
    }
    async createWritable() {
      if (this.fails) {
        DiskFile.touched++;
        throw new DOMException('no', this.fails);
      }
      let pending = new Uint8Array(0);
      return {
        write: async (data: Uint8Array | string) => {
          const more = typeof data === 'string' ? new TextEncoder().encode(data) : data;
          pending = Uint8Array.from([...pending, ...more]);
        },
        close: async () => {
          this.bytes = pending;
          this.writes++;
          DiskFile.touched++;
        },
      };
    }
  }
  const win = window as unknown as Record<string, unknown>;
  let toSave: (DiskFile | 'cancel')[] = [];
  let toOpen: (DiskFile | 'cancel')[] = [];
  let saveAsked: { suggestedName?: string }[] = [];
  let downloads: string[] = [];

  /** The app again, in a browser that can pick files to write to (Chrome, Edge). */
  function withPickers() {
    win.showSaveFilePicker = async (options: { suggestedName?: string }) => {
      saveAsked.push(options);
      const next = toSave.shift();
      if (!next || next === 'cancel') throw new DOMException('closed', 'AbortError');
      return next;
    };
    win.showOpenFilePicker = async () => {
      const next = toOpen.shift();
      if (!next || next === 'cancel') throw new DOMException('closed', 'AbortError');
      return [next];
    };
    dispose();
    dispose = render(() => <App store={store} />, root);
  }
  const item = (action: string) => $<HTMLButtonElement>(`.doc-items [data-action="${action}"]`);
  const labels = () => $$('.doc-items [data-action="save"], .doc-items [data-action="save-as"], .doc-items [data-action="load"]')
      .map((b) => Array.from(b.childNodes, (n) => n.textContent!.trim()).filter(Boolean).join(' '));
  // Saving and opening take a few turns of the event loop: wait until nothing more happens,
  // which is when two looks in a row, some time apart, see the same.
  const settle = async () => {
    let seen = '';
    await vi.waitFor(() => {
      const now = JSON.stringify([store.state.notice, store.state.doc, toSave.length, toOpen.length, saveAsked.length, downloads.length, DiskFile.touched]);
      const same = now === seen;
      seen = now;
      expect(same).toBe(true);
    });
  };
  const click = async (action: string) => {
    item(action).click();
    await settle();
  };
  const savedSong = (file: DiskFile) => JSON.parse(file.text) as { name: string; tempo: number };

  beforeEach(() => {
    toSave = [];
    toOpen = [];
    saveAsked = [];
    downloads = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:x');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
  });
  afterEach(() => {
    delete win.showSaveFilePicker;
    delete win.showOpenFilePicker;
    forgetSongFiles();
  });

  it('is a new download every time where the browser cannot write to a file', async () => {
    expect(labels()).toEqual(['Save to file', 'Open file…']);
    store.actions.setSongName('My Song!');
    await click('save');
    await click('save');
    expect(downloads).toEqual(['My-Song.syra', 'My-Song.syra']);
    // Ctrl or Cmd + S is Save there too, and the browser does not get to save the page.
    const e = new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(downloads).toHaveLength(3));
  });

  it('asks once where the song goes, then writes to that file', async () => {
    withPickers();
    expect(labels()).toEqual(['Save choose a file', 'Save as…', 'Open file…']);
    store.actions.setSongName('Night Drive');
    const file = new DiskFile('night-drive.syra');
    toSave = [file];
    await click('save');
    expect(saveAsked).toHaveLength(1);
    expect(saveAsked[0].suggestedName).toBe('Night-Drive.syra');
    expect(file.writes).toBe(1);
    expect(savedSong(file).name).toBe('Night Drive');
    expect(store.state.notice).toEqual({ kind: 'info', text: 'Saved night-drive.syra.' });
    expect(labels()[0]).toBe('Save to night-drive.syra');

    // From now on Save does not ask, and nothing is downloaded.
    store.actions.setTempo(141);
    await click('save');
    store.actions.setTempo(142);
    await click('save');
    expect(saveAsked).toHaveLength(1);
    expect(file.writes).toBe(3);
    expect(savedSong(file).tempo).toBe(142);
    expect(downloads).toEqual([]);

    // The key does the same; in the song's name field too.
    store.actions.setTempo(143);
    const field = $<HTMLInputElement>('.song-name input');
    const e = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(file.writes).toBe(4));
    expect(savedSong(file).tempo).toBe(143);
    // Held down, it is one save.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true, repeat: true }));
    await settle();
    expect(file.writes).toBe(4);
  });

  it('Save as picks another file and goes on with that one', async () => {
    withPickers();
    const first = new DiskFile('one.syra');
    const second = new DiskFile('two.syra');
    toSave = [first, second];
    await click('save');
    await click('save-as');
    expect(saveAsked).toHaveLength(2);
    expect([first.writes, second.writes]).toEqual([1, 1]);
    expect(labels()[0]).toBe('Save to two.syra');
    await click('save');
    expect([first.writes, second.writes]).toEqual([1, 2]);
    // Shift with the key is Save as. Closing the dialog saves nothing and keeps the file.
    toSave = ['cancel'];
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'S', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(saveAsked).toHaveLength(3));
    await settle();
    expect([first.writes, second.writes]).toEqual([1, 2]);
    expect(labels()[0]).toBe('Save to two.syra');
    expect(store.state.notice?.kind).not.toBe('error');
  });

  it('an opened file is the file Save writes to', async () => {
    withPickers();
    const song = { ...unwrap(store.state.song), name: 'From Disk', tempo: 99 };
    const file = new DiskFile('from-disk.syra', JSON.stringify(song));
    toOpen = [file];
    await click('load');
    expect(store.state.song.name).toBe('From Disk');
    expect(store.state.notice).toEqual({ kind: 'info', text: 'Loaded from-disk.syra.' });
    expect(labels()[0]).toBe('Save to from-disk.syra');
    store.actions.setTempo(100);
    await click('save');
    expect(saveAsked).toHaveLength(0);
    expect(file.writes).toBe(1);
    expect(savedSong(file)).toMatchObject({ name: 'From Disk', tempo: 100 });

    // A file that is no song changes nothing, and closing the dialog neither.
    toOpen = [new DiskFile('notes.json', '{"hello":1}'), 'cancel'];
    await click('load');
    expect(store.state.notice?.kind).toBe('error');
    await click('load');
    expect(store.state.song.name).toBe('From Disk');
    expect(labels()[0]).toBe('Save to from-disk.syra');
  });

  it('never writes one song over the file of another', async () => {
    withPickers();
    const mine = new DiskFile('mine.syra');
    toSave = [mine];
    store.actions.setSongName('Mine');
    await click('save');
    expect(mine.writes).toBe(1);

    // A new song, a demo: no file yet, so Save asks.
    store.actions.newSong();
    expect(labels()[0]).toBe('Save choose a file');
    toSave = ['cancel'];
    await click('save');
    expect(saveAsked).toHaveLength(2);
    expect(mine.writes).toBe(1);
    const other = new DiskFile('other.syra');
    toSave = [other];
    store.actions.setSongName('Other');
    await click('save');
    expect(other.writes).toBe(1);
    store.actions.loadDemo();
    expect(labels()[0]).toBe('Save choose a file');

    // Undo brings a song back with its file.
    store.actions.undo();
    expect(store.state.song.name).toBe('Other');
    expect(labels()[0]).toBe('Save to other.syra');
    store.actions.undo(); // the name
    store.actions.undo(); // New
    expect(store.state.song.name).toBe('Mine');
    expect(labels()[0]).toBe('Save to mine.syra');
    await click('save');
    expect([mine.writes, other.writes]).toEqual([2, 1]);
    expect(savedSong(mine).name).toBe('Mine');
    expect(savedSong(other).name).toBe('Other');
  });

  it('says so when a file cannot be written, and asks again when it is gone', async () => {
    withPickers();
    const file = new DiskFile('song.syra');
    toSave = [file];
    await click('save');
    store.actions.setTempo(150);
    file.fails = 'NotAllowedError';
    await click('save');
    expect(store.state.notice).toEqual({ kind: 'error', text: 'Not saved: the browser was not allowed to change song.syra.' });
    expect(file.writes).toBe(1);
    expect(labels()[0]).toBe('Save to song.syra');
    file.fails = 'NotFoundError';
    await click('save');
    expect(store.state.notice).toEqual({ kind: 'error', text: 'Not saved: song.syra is no longer there. Save again to choose a file.' });
    expect(labels()[0]).toBe('Save choose a file');
    const again = new DiskFile('again.syra');
    toSave = [again];
    await click('save');
    expect(savedSong(again).tempo).toBe(150);
    expect(downloads).toEqual([]);
  });
});

describe('presets', () => {
  const change = (sel: HTMLSelectElement, value: string) => {
    sel.value = value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const menu = (device: string) => $<HTMLSelectElement>(`[data-preset="${device}"]`);
  const shown = (device: string) => menu(device).selectedOptions[0].textContent!.trim();
  const option = (device: string, name: string, group?: string) =>
    Array.from(menu(device).querySelectorAll<HTMLOptionElement>(group ? `optgroup[label="${group}"] option` : 'option')).find(
      (o) => o.textContent!.trim() === name,
    )!;

  it('every instrument has its presets in the corner of its head, where the pattern label was', () => {
    const names: Record<string, string> = { bass1: 'Bass 1', bass2: 'Bass 2', drumA: 'Drum A', drumB: 'Drum B', chord: 'Chords' };
    expect($$('[data-preset]').map((m) => m.dataset.preset)).toEqual(['bass1', 'bass2', 'drumA', 'drumB', 'chord']);
    for (const [device, name] of Object.entries(names)) {
      const select = menu(device);
      expect(select.getAttribute('aria-label')).toBe(`${name} preset`);
      const head = select.closest('.mod-head')!;
      expect(head.closest('.module')!.getAttribute('data-page')).toBe(device);
      // Straight after the pattern choice, and the last thing to be seen in the head.
      const box = select.closest('.head-preset')!;
      expect(box.previousElementSibling!.classList.contains('pattern-select')).toBe(true);
      expect(Array.from(head.children).filter((c) => !c.classList.contains('visually-hidden')).at(-1)).toBe(box);
      expect(box.getAttribute('title')).toContain('leaves the mixer as it is');
      // What an empty song starts with is the first of them.
      expect(select.querySelector('option:not([disabled])')!.textContent!.trim()).toBe(device === 'chord' ? 'E-Piano' : 'Classic');
    }
    // The filter is no instrument: no presets, and no label either.
    const filter = $('[data-page="pcf"] .mod-head');
    expect(filter.querySelector('[data-preset]')).toBeNull();
    expect(Array.from(filter.children).filter((c) => !c.classList.contains('visually-hidden')).map((c) => c.className)).toEqual(['mod-title', 'pattern-select']);
    // The name of the pattern is no longer printed; a screen reader still hears of it.
    expect($$('.pattern-name')).toHaveLength(0);
    for (const status of $$('.pattern-status')) {
      expect(status.classList.contains('visually-hidden')).toBe(true);
      expect(status.getAttribute('aria-live')).toBe('polite');
    }
    expect($('[data-page="bass1"] .pattern-status').textContent).toBe('A1');
    store.actions.selectPattern('bass1', 10);
    expect($('[data-page="bass1"] .pattern-status').textContent).toBe('B3');
  });

  it('a bass preset sets the knobs of that bass, all but Tune, in one go', () => {
    store.actions.setParams({ 'bass1.tune': 0.3, 'bass1.level': 0.5, 'bass1.dist': 1 });
    const before = { ...store.state.live };
    expect(Array.from(menu('bass1').querySelectorAll('option:not([data-op])')).map((o) => o.textContent!.trim())).toEqual([
      'Custom', 'Classic', 'Acid', 'Squelch', 'Scream', 'Hollow', 'Electro', 'Round', 'Roll', 'Warm', 'Pluck', 'Sub',
    ]);
    expect(menu('bass1').querySelector('optgroup')).toBeNull();
    change(menu('bass1'), option('bass1', 'Round').value);
    expect(spies.setParams).toHaveBeenLastCalledWith({
      'bass1.wave': 1, 'bass1.cutoff': 0.08, 'bass1.reso': 0.25, 'bass1.envmod': 0.22, 'bass1.decay': 0.55, 'bass1.accent': 0.45, 'bass1.slide': 0.55,
    });
    expect(shown('bass1')).toBe('Round');
    expect($('[data-param="bass1.wave"]').getAttribute('aria-label')).toBe('Bass 1 Wave: Square');
    expect($('[data-param="bass1.cutoff"]').getAttribute('aria-valuetext')).toBe('8');
    // Tune and the mixer are the song's, and the other bass is another instrument.
    for (const id of ['bass1.tune', 'bass1.level', 'bass1.dist', 'bass2.cutoff', 'bass2.wave'] as const) expect(store.state.live[id], id).toBe(before[id]);
    expect(shown('bass2')).not.toBe('Round');
    // One step back is the whole preset.
    store.actions.undo();
    expect(store.state.live['bass1.cutoff']).toBe(before['bass1.cutoff']);
    expect(store.state.live['bass1.wave']).toBe(before['bass1.wave']);
  });

  it('the menu ends with copy and paste of the sound, which are not presets', () => {
    const ops = (device: string) => Array.from(menu(device).querySelectorAll<HTMLOptionElement>('option[data-op]'));
    for (const device of ['bass1', 'bass2', 'drumA', 'drumB', 'chord']) {
      const word = device.startsWith('drum') ? 'kit' : 'sound';
      expect(ops(device).map((o) => o.textContent!.trim()), device).toEqual([`Copy ${word}`, `Paste ${word}`]);
      // The last things in the menu, after a rule, and nothing to paste yet.
      expect(Array.from(menu(device).children).slice(-3).map((c) => c.tagName)).toEqual(['HR', 'OPTION', 'OPTION']);
      expect(ops(device).map((o) => o.disabled)).toEqual([false, true]);
    }

    change(menu('bass1'), option('bass1', 'Round').value);
    store.actions.setParams({ 'bass1.cutoff': 0.21, 'bass1.tune': 0.3, 'bass1.level': 0.4 });
    expect(shown('bass1')).toBe('Custom');
    change(menu('bass1'), 'copy');
    expect(spies.copySettings).toHaveBeenLastCalledWith('bass1');
    // Copying is not a choice: the menu still reads what the controls are, and it says what it did.
    expect(shown('bass1')).toBe('Custom');
    expect(store.state.notice).toEqual({ kind: 'info', text: 'Copied the sound of Bass 1.' });
    // It can go into either bass, and nowhere else.
    expect(['bass1', 'bass2', 'drumA', 'drumB', 'chord'].filter((d) => !ops(d)[1].disabled)).toEqual(['bass1', 'bass2']);

    const before = { ...store.state.live };
    change(menu('bass2'), 'paste');
    expect(spies.pasteSettings).toHaveBeenLastCalledWith('bass2');
    expect(store.state.notice).toEqual({ kind: 'info', text: 'Pasted into the sound of Bass 2.' });
    for (const name of ['wave', 'cutoff', 'reso', 'envmod', 'decay', 'accent', 'slide']) {
      expect(store.state.live[`bass2.${name}` as ParamId], name).toBe(store.state.live[`bass1.${name}` as ParamId]);
    }
    expect(store.state.live['bass2.cutoff']).toBe(0.21);
    // The sound, not the tuning or the place in the mix.
    expect(store.state.live['bass2.tune']).toBe(before['bass2.tune']);
    expect(store.state.live['bass2.level']).toBe(before['bass2.level']);
    expect(shown('bass2')).toBe('Custom');
    // One step back is the whole paste.
    store.actions.undo();
    expect(store.state.live['bass2.cutoff']).toBe(before['bass2.cutoff']);
    expect(store.state.live['bass2.wave']).toBe(before['bass2.wave']);

    // A kit is copied as a kit.
    change(menu('drumB'), option('drumB', 'Techno').value);
    change(menu('drumB'), 'copy');
    expect(store.state.notice!.text).toBe('Copied the Drum B kit.');
    expect(shown('drumB')).toBe('Techno');
    expect(['bass1', 'bass2', 'drumA', 'drumB', 'chord'].filter((d) => !ops(d)[1].disabled)).toEqual(['drumB']);
    change(menu('drumB'), option('drumB', 'Classic').value);
    change(menu('drumB'), 'paste');
    expect(shown('drumB')).toBe('Techno');
  });

  it('Ctrl or Cmd + C and V copy and paste the settings under the pointer', () => {
    const copy = (el: Element, init: KeyboardEventInit = { metaKey: true }) => {
      const e = new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true, ...init });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const paste = (el: Element, init: KeyboardEventInit = { ctrlKey: true }) => {
      const e = new KeyboardEvent('keydown', { key: 'v', bubbles: true, cancelable: true, ...init });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const text = () => store.state.notice?.text;

    // Every part of the page that has settings says which.
    expect([...new Set($$('[data-settings]').map((el) => el.dataset.settings))].sort()).toEqual(
      [
        'bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler', 'pcf',
        'bass1.channel', 'bass2.channel', 'drumA.channel', 'drumB.channel', 'chord.channel', 'sampler.channel',
        'delay', 'reverb', 'dist', 'comp', 'duck',
      ].sort(),
    );
    // The steps of a pattern are not settings, and neither is the master.
    expect($('[data-page="bass1"] .mod-window').closest('[data-settings]')).toBeNull();
    expect($('.unit-master').closest('[data-settings]')).toBeNull();

    // With the pointer over nothing that has settings, the keys are the browser's.
    pointer('pointerover', $('.unit-master'));
    expect(copy(document.body)).toBe(false);
    expect(spies.copySettings).not.toHaveBeenCalled();

    // Over the knobs of an instrument: its sound.
    store.actions.setParams({ 'bass1.cutoff': 0.21, 'bass1.reso': 0.66 });
    pointer('pointerover', $('[data-param="bass1.cutoff"]'));
    expect(copy(document.body)).toBe(true);
    expect(spies.copySettings).toHaveBeenLastCalledWith('bass1');
    expect(text()).toBe('Copied the sound of Bass 1.');
    // Over the name of the other bass: into it.
    pointer('pointerover', $('[data-page="bass2"] .mod-title'));
    expect(paste(document.body)).toBe(true);
    expect(spies.pasteSettings).toHaveBeenLastCalledWith('bass2');
    expect(text()).toBe('Pasted into the sound of Bass 2.');
    expect(store.state.live['bass2.cutoff']).toBe(0.21);
    expect(store.state.live['bass2.reso']).toBe(0.66);

    // Where it does not fit, nothing is pasted, and it says what would.
    const pan = store.state.live['chord.pan'];
    pointer('pointerover', $('[data-page="chord"] [data-param="chord.pan"]'));
    expect(paste(document.body)).toBe(true);
    expect(spies.pasteSettings).toHaveBeenCalledTimes(1);
    expect(text()).toBe('Nothing to paste here: copy a mixer channel first.');
    pointer('pointerover', $('.unit-reverb'));
    paste(document.body);
    expect(text()).toBe('Nothing to paste here: copy the Reverb settings first.');
    pointer('pointerover', $('[data-page="drumA"] .mod-title'));
    paste(document.body);
    expect(text()).toBe('Nothing to paste here: copy the Drum A kit first.');

    // The strip of an instrument is its mixer channel, there and in the mixer; one goes into any other.
    store.actions.setParams({ 'bass1.level': 0.33, 'bass1.pan': 0.8, 'bass1.delaySend': 0.4, 'bass1.mute': 1 });
    pointer('pointerover', $('[data-page="bass1"] [data-param="bass1.pan"]'));
    copy(document.body);
    expect(spies.copySettings).toHaveBeenLastCalledWith('bass1.channel');
    expect(text()).toBe('Copied the Bass 1 mixer channel.');
    pointer('pointerover', $('.mixer [data-param="chord.level"]'));
    paste(document.body);
    expect(spies.pasteSettings).toHaveBeenLastCalledWith('chord.channel');
    expect(text()).toBe('Pasted into the Chords mixer channel.');
    expect(store.state.live['chord.level']).toBe(0.33);
    expect(store.state.live['chord.pan']).toBe(0.8);
    expect(store.state.live['chord.pan']).not.toBe(pan);
    expect(store.state.live['chord.delaySend']).toBe(0.4);
    expect(store.state.live['chord.mute']).toBe(0);
    // The sound that was copied before is replaced: there is one thing copied at a time.
    pointer('pointerover', $('[data-page="bass2"] .mod-title'));
    paste(document.body);
    expect(text()).toBe('Nothing to paste here: copy the sound of a bass first.');

    // An effect, and the filter.
    store.actions.setParams({ 'delay.feedback': 0.77 });
    pointer('pointerover', $('[data-param="delay.feedback"]'));
    copy(document.body);
    expect(spies.copySettings).toHaveBeenLastCalledWith('delay');
    expect(text()).toBe('Copied the Delay settings.');
    store.actions.setParams({ 'delay.feedback': 0.1 });
    paste(document.body);
    expect(store.state.live['delay.feedback']).toBe(0.77);
    pointer('pointerover', $('[data-param="pcf.freq"]'));
    copy(document.body);
    expect(spies.copySettings).toHaveBeenLastCalledWith('pcf');
    expect(text()).toBe('Copied the Filter settings.');

    // Without a pointer over anything, the group the keyboard focus is in.
    pointer('pointerover', document.body);
    const knob = $('[data-param="reverb.size"]');
    knob.focus();
    copy(knob);
    expect(spies.copySettings).toHaveBeenLastCalledWith('reverb');

    // Not while typing, not with other modifiers, and not when text is selected to be copied.
    const copies = spies.copySettings.mock.calls.length;
    pointer('pointerover', $('[data-param="bass1.cutoff"]'));
    $('.help-button').click();
    const field = $<HTMLInputElement>('.song-name input');
    expect(copy(field)).toBe(false);
    expect(paste(field)).toBe(false);
    expect(copy(document.body, { metaKey: true, shiftKey: true })).toBe(false);
    expect(copy(document.body, { metaKey: true, altKey: true })).toBe(false);
    expect(copy(document.body, {})).toBe(false);
    const range = document.createRange();
    range.selectNodeContents($('.help-sheet'));
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(window.getSelection()!.toString().length).toBeGreaterThan(0);
    expect(copy(document.body)).toBe(false);
    window.getSelection()!.removeAllRanges();
    expect(spies.copySettings.mock.calls.length).toBe(copies);
    expect(copy(document.body)).toBe(true);
  });

  it('a kit preset sets every voice of that kit', () => {
    expect(Array.from(menu('drumA').querySelectorAll('option:not([disabled]):not([data-op])')).map((o) => o.textContent!.trim())).toEqual(['Classic', 'House', 'Electro', 'Boom', 'Tight']);
    expect(Array.from(menu('drumB').querySelectorAll('option:not([disabled]):not([data-op])')).map((o) => o.textContent!.trim())).toEqual(['Classic', 'Techno', 'Deep', 'Crisp', 'Hard']);
    change(menu('drumA'), option('drumA', 'Classic').value);
    change(menu('drumB'), option('drumB', 'Classic').value);
    const level = store.state.live['drumB.level'];
    change(menu('drumB'), option('drumB', 'Techno').value);
    const sent = spies.setParams.mock.calls.at(-1)![0] as Record<string, number>;
    expect(Object.keys(sent).every((id) => id.startsWith('drumB.'))).toBe(true);
    expect(sent).toMatchObject({ 'drumB.bd.level': 1, 'drumB.bd.attack': 0.7, 'drumB.ch.decay': 0.3, 'drumB.accent': 0.6 });
    expect(sent['drumB.level']).toBeUndefined();
    expect(shown('drumB')).toBe('Techno');
    expect(shown('drumA')).toBe('Classic');
    expect(store.state.live['drumB.bd.attack']).toBe(0.7);
    expect(store.state.live['drumB.level']).toBe(level);
    // The knobs of the voice on the panel show it.
    expect($('[data-param="drumB.bd.attack"]').getAttribute('aria-valuetext')).toBe('70');
    // One knob of one voice turned, and it is no preset any more.
    store.actions.setParam('drumB.rd.tune', 0.2);
    expect(shown('drumB')).toBe('Custom');
    store.actions.resetParam('drumB.rd.tune');
    expect(shown('drumB')).toBe('Techno');
  });

  it('a chord preset sets the mode and the seven controls after it; they are listed by mode', () => {
    store.actions.setParams({ 'chord.level': 0.5, 'chord.pan': 0.3 });
    const preset = menu('chord');
    expect(Array.from(preset.querySelectorAll('optgroup')).map((g) => g.label)).toEqual(['FM', 'VA']);
    expect(option('chord', 'E-Piano', 'FM')).toBeDefined();
    expect(option('chord', 'E-Piano', 'VA')).toBeUndefined();

    change(preset, option('chord', 'Strings', 'VA').value);
    expect(spies.setParams).toHaveBeenLastCalledWith({
      'chord.mode': 1, 'chord.ratio': 1, 'chord.fm': 0.72, 'chord.decay': 0.9, 'chord.attack': 0.8, 'chord.release': 0.72, 'chord.detune': 0.85, 'chord.accent': 0.6,
    });
    expect(store.state.live['chord.mode']).toBe(1);
    expect(store.state.live['chord.fm']).toBe(0.72);
    expect($('[data-param="chord.mode"]').getAttribute('aria-label')).toBe('Chords Mode: VA');
    expect($('[data-param="chord.ratio"]').getAttribute('aria-valuetext')).toBe('Saw');
    expect(shown('chord')).toBe('Strings');
    // The mixer is the song's.
    expect(store.state.live['chord.level']).toBe(0.5);
    expect(store.state.live['chord.pan']).toBe(0.3);

    // The same name in the other mode is another preset.
    change(preset, option('chord', 'Pad', 'FM').value);
    expect(store.state.live['chord.mode']).toBe(0);
    expect(preset.selectedOptions[0]).toBe(option('chord', 'Pad', 'FM'));
    // One step back is the whole preset before it.
    store.actions.undo();
    expect(store.state.live['chord.mode']).toBe(1);
    expect(store.state.live['chord.fm']).toBe(0.72);
    expect(shown('chord')).toBe('Strings');
  });

  it('the menu reads Custom once a control has been turned, and the name again when it is back', () => {
    const preset = menu('chord');
    change(preset, option('chord', 'E-Piano').value);
    expect(shown('chord')).toBe('E-Piano');
    store.actions.setParam('chord.decay', 0.33);
    expect(preset.value).toBe('-1');
    expect(shown('chord')).toBe('Custom');
    expect(preset.selectedOptions[0].disabled).toBe(true);
    store.actions.resetParam('chord.decay');
    expect(shown('chord')).toBe('E-Piano');
    // The mixer is no part of a preset; Accent is.
    store.actions.setParam('chord.reverbSend', 0.9);
    expect(shown('chord')).toBe('E-Piano');
    store.actions.setParam('chord.accent', 0.2);
    expect(shown('chord')).toBe('Custom');
    store.actions.resetParam('chord.accent');
    // Changing the mode alone leaves every preset.
    store.actions.setParam('chord.mode', 1);
    expect(shown('chord')).toBe('Custom');
    // A bass: its Tune is no part of a preset.
    change(menu('bass2'), option('bass2', 'Acid').value);
    store.actions.setParam('bass2.tune', 0.9);
    expect(shown('bass2')).toBe('Acid');
    store.actions.setParam('bass2.reso', 0.1);
    expect(shown('bass2')).toBe('Custom');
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
    // The sampler is played from a grid like theirs: a row for each of its eight pads.
    expect($$('[data-track="sampler"][data-voice][data-step]')).toHaveLength(8 * 16);
    expect($$('[data-track="sampler"][data-audition]')).toHaveLength(8);
    expect($$('[data-track="pcf"][data-step]')).toHaveLength(16);
    expect($$('[data-track="chord"][data-step][data-note]')).toHaveLength(16 * 13);
    expect($$('select[data-track="chord"][data-step][data-chord]')).toHaveLength(16);
    for (const flag of ['down', 'up', 'accent', 'tie']) {
      expect($$(`[data-track="chord"][data-step][data-flag="${flag}"]`)).toHaveLength(16);
    }
    for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord', 'sampler']) {
      expect($$(`[data-track="${t}"][data-pattern]`), t).toHaveLength(8);
      expect($$(`[data-track="${t}"][data-bank]`), t).toHaveLength(4);
      expect($$(`[data-track="${t}"][data-length]`), t).toHaveLength(1);
      const ops = $$(`[data-track="${t}"][data-op]`).map((e) => e.dataset.op).sort();
      const expected = ['clear', 'copy', 'full', 'paste', 'randomize', 'shiftLeft', 'shiftRight'];
      if (t.startsWith('bass') || t === 'chord') expected.push('transposeDown', 'transposeUp');
      expect(ops, t).toEqual(expected.sort());
    }
    for (const a of ['toggle-play', 'mode-pattern', 'mode-song', 'undo', 'redo', 'new', 'save', 'load', 'share', 'export-wav', 'start-audio']) {
      expect($$(`[data-action="${a}"]`), a).toHaveLength(1);
    }
    // Song mode has two more.
    for (const a of ['record', 'live']) expect($$(`[data-action="${a}"]`), a).toHaveLength(0);
    store.actions.setMode('song');
    for (const a of ['record', 'live']) expect($$(`[data-action="${a}"]`), a).toHaveLength(1);
    store.actions.setMode('pattern');
    // One menu item per demo song.
    expect($$('[data-action="demo"]').map((e) => e.dataset.demo)).toEqual(DEMO_SONGS.map((d) => d.id));
    expect($$('[data-arr-track][data-arr-bar]')).toHaveLength(7 * store.state.song.arrangement.length);
  });

  it('arrangement cells follow the song length', () => {
    store.actions.setSongLength(21);
    expect($$('[data-arr-track][data-arr-bar]')).toHaveLength(7 * 21);
    expect($$('[data-arr-track="pcf"][data-arr-bar="20"]')).toHaveLength(1);
    expect($$('[data-arr-track="chord"][data-arr-bar="20"]')).toHaveLength(1);
  });

  it('arrangement rows: the instruments in their order, then the filter, last', () => {
    const rows = $$('.arr-row').map((r) => r.querySelector<HTMLElement>('[data-arr-track]')?.dataset.arrTrack);
    expect(rows.filter(Boolean)).toEqual(['bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler', 'pcf']);
    // A drag down over the last two rows takes those two, as they lie.
    const cell = (t: string, b: number) => $(`[data-arr-track="${t}"][data-arr-bar="${b}"]`);
    pointer('pointerdown', cell('sampler', 1));
    pointer('pointerover', cell('pcf', 2));
    window.dispatchEvent(new Event('pointerup'));
    expect($$('.arr-cell.sel').map((c) => `${c.dataset.arrTrack}:${c.dataset.arrBar}`)).toEqual(['sampler:1', 'sampler:2', 'pcf:1', 'pcf:2']);
  });

  it('pattern buttons switch with the bank', () => {
    $('[data-track="drumA"][data-bank="2"]').click();
    const idx = $$('[data-track="drumA"][data-pattern]').map((e) => Number(e.dataset.pattern));
    expect(idx).toEqual([16, 17, 18, 19, 20, 21, 22, 23]);
  });
});

describe('phone tabs', () => {
  /** The pages the phone layout shows: all but one are hidden there (by the class, in styles.css). */
  const shown = () => $$('.rack [data-page].shown').map((p) => p.dataset.page);

  it('has a tab for every page, each with its page in the rack; the first shows', () => {
    const tabs = $$('.mob-tab');
    expect(tabs.map((t) => t.dataset.tab)).toEqual(['bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler', 'pcf', 'fx', 'mix', 'song']);
    for (const t of tabs) expect(root.querySelector(`.rack [data-page="${t.dataset.tab}"]`), t.dataset.tab).not.toBeNull();
    expect($$('.rack [data-page]')).toHaveLength(tabs.length);
    expect($('.mob-tab.on').dataset.tab).toBe('bass1');
    expect(shown()).toEqual(['bass1']);
  });

  it('a tap on a tab shows its page and no other, at once and without scrolling the rack there', () => {
    const rack = $('.rack');
    const scrollTo = vi.fn();
    rack.scrollTo = scrollTo as unknown as typeof rack.scrollTo;
    const scrollIntoView = vi.fn();
    for (const p of $$('.rack [data-page]')) p.scrollIntoView = scrollIntoView;

    for (const id of ['song', 'fx', 'pcf', 'drumA', 'bass1']) {
      $(`[data-tab="${id}"]`).click();
      // In the same turn: there is no way there to wait for.
      expect(shown(), id).toEqual([id]);
      expect($$('.mob-tab.on').map((t) => t.dataset.tab), id).toEqual([id]);
      expect($(`[data-tab="${id}"]`).getAttribute('aria-current')).toBe('page');
    }
    expect($$('.mob-tab[aria-current]')).toHaveLength(1);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('a tap on the tab of the page that shows leaves it there', () => {
    $('[data-tab="chord"]').click();
    $('[data-tab="chord"]').click();
    expect(shown()).toEqual(['chord']);
  });

  it('a swipe over the rack changes nothing: the rack listens for none', () => {
    const rack = $('.rack');
    const touch = (type: string) => rack.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    touch('touchstart');
    touch('touchmove');
    touch('touchend');
    rack.dispatchEvent(new Event('scroll'));
    expect(shown()).toEqual(['bass1']);
    expect($('.mob-tab.on').dataset.tab).toBe('bass1');
  });

  it('"Show in automation lane" in a knob\'s menu shows the Song page, where the lane is', () => {
    $('[data-tab="bass2"]').click();
    const knob = $('[data-param="bass2.reso"]');
    knob.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    (document.querySelector('[data-menu="show-lane"]') as HTMLElement).click();
    expect(shown()).toEqual(['song']);
    expect($('.mob-tab.on').dataset.tab).toBe('song');
  });
});

describe('actions', () => {
  it('a key of the bass or chord keyboard plays its note; a drag along the keys plays each', () => {
    const key = (t: string, n: number) => $(`.roll-key[data-track="${t}"][data-key="${n}"]`);
    pointer('pointerdown', key('bass1', 9));
    expect(spies.auditionBassNote).toHaveBeenLastCalledWith('bass1', 9);
    pointer('pointerenter', key('bass1', 8));
    expect(spies.auditionBassNote).toHaveBeenLastCalledWith('bass1', 8);
    window.dispatchEvent(new Event('pointerup'));
    pointer('pointerenter', key('bass1', 7)); // button up: nothing
    expect(spies.auditionBassNote).toHaveBeenCalledTimes(2);
    // Chords: the default kind until one is picked in the Chord row.
    pointer('pointerdown', key('chord', 12));
    window.dispatchEvent(new Event('pointerup'));
    expect(spies.auditionChordNote).toHaveBeenLastCalledWith(12, 3);
  });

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
    // A new step gets the chord named at the label of the Chord row: a minor seventh until another is picked.
    expect(spies.setChordStep).toHaveBeenLastCalledWith(3, { note: 0, gate: true, chord: 3 });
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
    // No chord, and the thirteen there are; the last is the octave, made for the arpeggiator.
    expect(sel.options).toHaveLength(14);
    expect(sel.options[13].textContent!.trim()).toBe('Octave');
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

  describe('painting in the bass and chord rolls with a mouse', () => {
    const note = (t: string, step: number, n: number) => $(`.note-cell[data-track="${t}"][data-step="${step}"][data-note="${n}"]`);
    const flag = (t: string, step: number, f: string) => $(`.flag-cell[data-track="${t}"][data-step="${step}"][data-flag="${f}"]`);
    /** A move with the button still down (the right one: 2). */
    const held = { buttons: 1 };
    const up = () => window.dispatchEvent(new Event('pointerup'));
    const bass = () => unwrap(store.state.song.patterns.bass2[store.state.song.selected.bass2]).steps;
    const chords = () => unwrap(store.state.song.patterns.chord[store.state.song.selected.chord]).steps;
    const notes = (steps: readonly { gate: boolean; note: number }[], n = 10) => steps.slice(0, n).map((s) => (s.gate ? s.note : '-')).join(' ');
    const which = (steps: readonly object[], key: string) => steps.flatMap((s, i) => ((s as Record<string, unknown>)[key] ? [i] : []));
    /** The click a browser sends after the button of a mouse went down and up on a cell. */
    const clicked = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));

    beforeEach(() => {
      // Patterns with nothing in them.
      store.actions.selectPattern('bass2', 20);
      store.actions.selectPattern('chord', 20);
      expect(notes(bass(), 16) + notes(chords(), 16)).not.toMatch(/\d/);
      for (const name of ['setBassStep', 'setChordStep', 'auditionBass', 'auditionChord', 'beginStroke', 'endStroke'] as const) spies[name].mockClear();
    });

    it('a drag among the notes draws them: every step crossed takes the note of the row, as one undo step', () => {
      pointer('pointerdown', note('bass2', 2, 5));
      expect(spies.setBassStep).toHaveBeenLastCalledWith('bass2', 2, { note: 5, gate: true });
      expect(spies.auditionBass).toHaveBeenLastCalledWith('bass2', 2);
      // Along the row: the same note again, which is not played again.
      pointer('pointerover', note('bass2', 3, 5), held);
      expect(notes(bass())).toBe('- - 5 5 - - - - - -');
      expect(spies.auditionBass).toHaveBeenCalledTimes(1);
      // Up and down in a step moves its note, and the new one is heard.
      pointer('pointerover', note('bass2', 3, 7), held);
      expect(notes(bass())).toBe('- - 5 7 - - - - - -');
      expect(spies.auditionBass).toHaveBeenLastCalledWith('bass2', 3);
      // A fast drag skips cells: the steps in between are on the line to where it is now.
      pointer('pointerover', note('bass2', 7, 11), held);
      expect(notes(bass())).toBe('- - 5 7 8 9 10 11 - -');
      expect(spies.auditionBass).toHaveBeenLastCalledWith('bass2', 7);
      expect(spies.auditionBass).toHaveBeenCalledTimes(3);
      // And back down to the left, over the notes that are there.
      pointer('pointerover', note('bass2', 5, 0), held);
      expect(notes(bass())).toBe('- - 5 7 8 0 6 11 - -');
      // Off the notes nothing is drawn, and nothing else is done to the steps there.
      const before = JSON.stringify(bass());
      pointer('pointerover', flag('bass2', 4, 'accent'), held);
      pointer('pointerover', flag('bass2', 9, 'slide'), held);
      expect(JSON.stringify(bass())).toBe(before);
      up();
      expect(spies.beginStroke).toHaveBeenCalledTimes(1);
      expect(spies.endStroke).toHaveBeenCalledTimes(1);

      // The click that comes after the button is not one more edit, and nothing is drawn with the button up.
      const calls = spies.setBassStep.mock.calls.length;
      clicked(note('bass2', 5, 0));
      pointer('pointerover', note('bass2', 9, 3), held);
      pointer('pointerover', note('bass2', 9, 4));
      expect(spies.setBassStep).toHaveBeenCalledTimes(calls);
      expect(note('bass2', 5, 0).classList.contains('on')).toBe(true);

      store.actions.undo();
      expect(notes(bass(), 16)).not.toMatch(/\d/);
      expect(store.state.canUndo).toBe(false);
    });

    it('a button let go where nothing heard it ends the drag at the next move', () => {
      pointer('pointerdown', note('bass2', 2, 5));
      pointer('pointerover', note('bass2', 4, 5)); // no button down
      pointer('pointerover', note('bass2', 6, 5), held);
      expect(notes(bass())).toBe('- - 5 - - - - - - -');
      expect(spies.endStroke).toHaveBeenCalledTimes(1);
    });

    it('started on a note, or with the right button, a drag erases', () => {
      for (let i = 1; i <= 8; i++) store.actions.setBassStep('bass2', i, { note: i, gate: true });
      pointer('pointerdown', note('bass2', 2, 2));
      expect(spies.setBassStep).toHaveBeenLastCalledWith('bass2', 2, { gate: false });
      // On any row, and over the steps in between.
      pointer('pointerover', note('bass2', 4, 9), held);
      expect(notes(bass())).toBe('- 1 - - - 5 6 7 8 -');
      up();
      // The right button erases from a cell with no note as well, and on its way over the settings.
      pointer('pointerdown', note('bass2', 6, 0), { button: 2 });
      pointer('pointerover', flag('bass2', 7, 'slide'), { buttons: 2 });
      expect(notes(bass())).toBe('- 1 - - - 5 - - 8 -');
      up();
      // So does Ctrl with the only button of a Mac's mouse; neither opens the menu of the browser.
      pointer('pointerdown', note('bass2', 5, 12), { ctrlKey: true });
      up();
      expect(notes(bass())).toBe('- 1 - - - - - - 8 -');
      const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      note('bass2', 5, 12).dispatchEvent(menu);
      expect(menu.defaultPrevented).toBe(true);
      expect(spies.auditionBass).not.toHaveBeenCalled();
      // Three drags: three steps to undo.
      for (let k = 0; k < 3; k++) store.actions.undo();
      expect(notes(bass())).toBe('- 1 2 3 4 5 6 7 8 -');
    });

    it('a drag along a row of settings sets every step crossed the same as the first', () => {
      pointer('pointerdown', flag('bass2', 2, 'slide'));
      expect(spies.setBassStep).toHaveBeenLastCalledWith('bass2', 2, { slide: true });
      pointer('pointerover', flag('bass2', 5, 'slide'), held);
      // Strayed up among the notes: the row it started on still counts, and no note is drawn.
      pointer('pointerover', note('bass2', 7, 4), held);
      up();
      expect(which(bass(), 'slide')).toEqual([2, 3, 4, 5, 6, 7]);
      expect(notes(bass(), 16)).not.toMatch(/\d/);
      // From one that is on, the drag switches off.
      pointer('pointerdown', flag('bass2', 4, 'slide'));
      pointer('pointerover', flag('bass2', 2, 'slide'), held);
      up();
      expect(which(bass(), 'slide')).toEqual([5, 6, 7]);
      // The right button switches off wherever it starts.
      pointer('pointerdown', flag('bass2', 9, 'slide'), { button: 2 });
      pointer('pointerover', flag('bass2', 6, 'slide'), { buttons: 2 });
      up();
      expect(which(bass(), 'slide')).toEqual([5]);
      clicked(flag('bass2', 5, 'slide'));
      expect(which(bass(), 'slide')).toEqual([5]);

      // Octave up and down are one setting: switching one off leaves a step that has the other.
      const octs = () => bass().slice(0, 5).map((s) => s.oct);
      pointer('pointerdown', flag('bass2', 1, 'up'));
      pointer('pointerover', flag('bass2', 3, 'up'), held);
      up();
      expect(octs()).toEqual([0, 1, 1, 1, 0]);
      pointer('pointerdown', flag('bass2', 0, 'down'), { button: 2 });
      pointer('pointerover', flag('bass2', 4, 'down'), { buttons: 2 });
      up();
      expect(octs()).toEqual([0, 1, 1, 1, 0]);
      pointer('pointerdown', flag('bass2', 0, 'down'));
      pointer('pointerover', flag('bass2', 2, 'down'), held);
      up();
      expect(octs()).toEqual([-1, -1, -1, 1, 0]);
    });

    it('the rows of the chords are painted the same way', () => {
      pointer('pointerdown', flag('chord', 0, 'tie'));
      pointer('pointerover', flag('chord', 3, 'tie'), held);
      up();
      pointer('pointerdown', flag('chord', 1, 'up'));
      pointer('pointerover', flag('chord', 2, 'up'), held);
      up();
      // Down switched off along the row leaves the steps that are up.
      pointer('pointerdown', flag('chord', 0, 'down'), { button: 2 });
      pointer('pointerover', flag('chord', 3, 'down'), { buttons: 2 });
      up();
      expect(which(chords(), 'tie')).toEqual([0, 1, 2, 3]);
      expect(chords().slice(0, 4).map((s) => s.oct)).toEqual([0, 1, 1, 0]);
      pointer('pointerdown', flag('chord', 2, 'up'));
      up();
      expect(chords().slice(0, 4).map((s) => s.oct)).toEqual([0, 1, 0, 0]);
      expect(notes(chords(), 16)).not.toMatch(/\d/);
      // Three drags and a click.
      for (let k = 0; k < 4; k++) store.actions.undo();
      expect(store.state.canUndo).toBe(false);
      expect(which(chords(), 'tie')).toEqual([]);
    });

    it('Option-drag repeats the step it started on, whole, on the steps crossed', () => {
      store.actions.setChordStep(4, { note: 9, oct: 1, chord: 12, gate: true, accent: true, tie: true });
      const source = { ...chords()[4] };
      spies.setChordStep.mockClear();
      // The step it starts on is left as it is, whatever cell of it is pressed.
      pointer('pointerdown', note('chord', 4, 2), { altKey: true });
      expect(spies.setChordStep).not.toHaveBeenCalled();
      pointer('pointerover', flag('chord', 6, 'tie'), { ...held, altKey: true });
      pointer('pointerover', note('chord', 2, 0), held);
      up();
      expect(chords().map((s, i) => (s.gate ? i : -1)).filter((i) => i >= 0)).toEqual([2, 3, 4, 5, 6]);
      for (const i of [2, 3, 5, 6]) expect(chords()[i], `step ${i + 1}`).toEqual(source);
      expect(spies.auditionChord).not.toHaveBeenCalled();
      // A rest is repeated like any step: it clears.
      pointer('pointerdown', flag('chord', 8, 'accent'), { altKey: true });
      pointer('pointerover', flag('chord', 5, 'accent'), held);
      up();
      expect(notes(chords())).toBe('- - 9 9 9 - - - - -');
      expect(chords()[8].accent).toBe(false);
      store.actions.undo();
      store.actions.undo();
      expect(notes(chords())).toBe('- - - - 9 - - - - -');
    });

    it('a finger does not paint: its tap is a click on one cell', () => {
      pointer('pointerdown', note('bass2', 2, 5), { pointerType: 'touch' });
      pointer('pointerover', note('bass2', 3, 5), { pointerType: 'touch', buttons: 1 });
      up();
      expect(spies.setBassStep).not.toHaveBeenCalled();
      expect(spies.beginStroke).not.toHaveBeenCalled();
      clicked(note('bass2', 2, 5));
      clicked(flag('bass2', 2, 'accent'));
      expect(notes(bass())).toBe('- - 5 - - - - - - -');
      expect(which(bass(), 'accent')).toEqual([2]);
      clicked(note('bass2', 2, 5));
      expect(notes(bass())).toBe('- - - - - - - - - -');
      // A key on a focused cell is a click too, also after the mouse has been at work.
      pointer('pointerdown', note('bass2', 4, 1));
      up();
      note('bass2', 6, 3).click();
      expect(notes(bass())).toBe('- - - - 1 - 3 - - -');
    });

    it('the label of the Chord row names the chord a new step gets, and picks it', () => {
      const brush = $<HTMLSelectElement>('.chord-roll select[data-chord-brush]');
      const named = () => $('.chord-roll .chord-brush-name').textContent!.trim();
      const kinds = () => chords().slice(0, 8).map((s) => (s.gate ? s.chord : '-')).join(' ');
      expect(brush.getAttribute('aria-label')).toBe('Chord of a new step');
      expect(brush.closest('[aria-hidden="true"]')).toBeNull();
      expect(Array.from(brush.options).map((o) => o.textContent!.trim())).toEqual(CHORD_TYPES.map((c) => c.name));
      expect([brush.value, named()]).toEqual(['3', 'm7']);
      // Picked there, nothing is changed yet: it is for the chords drawn from now on.
      brush.value = '12';
      brush.dispatchEvent(new Event('change', { bubbles: true }));
      expect(named()).toBe('8');
      expect(brush.closest('label')!.getAttribute('title')).toContain('Octave');
      expect(spies.setChordStep).not.toHaveBeenCalled();
      pointer('pointerdown', note('chord', 1, 9));
      expect(spies.setChordStep).toHaveBeenLastCalledWith(1, { note: 9, gate: true, chord: 12 });
      pointer('pointerover', note('chord', 3, 9), held);
      up();
      expect(kinds()).toBe('- 12 12 12 - - - -');
      // The keys at the side play that chord.
      pointer('pointerdown', $('.roll-key[data-track="chord"][data-key="7"]'));
      up();
      expect(spies.auditionChordNote).toHaveBeenLastCalledWith(7, 12);

      // A chord picked on a step is the one for new steps from then on, and the label says so.
      const cell = $<HTMLSelectElement>('select[data-track="chord"][data-step="2"]');
      cell.value = '0';
      cell.dispatchEvent(new Event('change', { bubbles: true }));
      expect([brush.value, named()]).toEqual(['0', 'M']);
      // Drawn across steps with and without a chord: the new ones take it, the others keep their own.
      pointer('pointerdown', note('chord', 0, 4));
      pointer('pointerover', note('chord', 5, 4), held);
      up();
      expect(kinds()).toBe('0 12 0 12 0 0 - -');
      expect(notes(chords(), 8)).toBe('4 4 4 4 4 4 - -');
      // The list of a step opens at a press: without Option that is no start of a drag.
      spies.beginStroke.mockClear();
      pointer('pointerdown', cell);
      pointer('pointerover', $('select[data-track="chord"][data-step="4"]'), held);
      up();
      expect(spies.beginStroke).not.toHaveBeenCalled();
      expect(kinds()).toBe('0 12 0 12 0 0 - -');
    });

    it('Option-drag from the chord of a step along the Chord row gives the chords crossed its kind', () => {
      const list = (step: number) => $<HTMLSelectElement>(`select[data-track="chord"][data-step="${step}"]`);
      const pressed = (el: Element, init: MouseEventInit = {}) => {
        const e = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...init });
        el.dispatchEvent(e);
        return e.defaultPrevented;
      };
      const kinds = () => chords().slice(0, 8).map((s) => (s.gate ? s.chord : '-')).join(' ');
      // Chords of four kinds on four notes, one of them accented and tied, and a rest among them.
      store.actions.setChordStep(0, { note: 0, chord: 0, gate: true });
      store.actions.setChordStep(1, { note: 2, chord: 7, gate: true });
      store.actions.setChordStep(3, { note: 5, oct: 1, chord: 4, gate: true, accent: true, tie: true });
      store.actions.setChordStep(4, { note: 7, chord: 9, gate: true });
      store.actions.setChordStep(6, { note: 9, chord: 9, gate: true });
      const before = chords().map((s) => ({ ...s, chord: 0 }));
      for (const name of ['setChordStep', 'beginStroke', 'endStroke'] as const) spies[name].mockClear();

      // With Option the press does not open the list; without it, it does as ever.
      expect(pressed(list(1), { altKey: true })).toBe(true);
      expect(pressed(list(1))).toBe(false);
      expect(pressed(note('chord', 1, 2), { altKey: true })).toBe(false);
      pointer('pointerdown', list(1), { altKey: true });
      expect(spies.beginStroke).toHaveBeenCalledTimes(1);
      expect(spies.setChordStep).not.toHaveBeenCalled();
      // To the right over a rest, and strayed down among the settings; then back to the first step.
      pointer('pointerover', list(3), { ...held, altKey: true });
      pointer('pointerover', flag('chord', 5, 'accent'), held);
      pointer('pointerover', list(0), held);
      up();
      expect(kinds()).toBe('7 7 - 7 7 - 9 -');
      // Nothing but the kind of chord has changed: the notes, octaves, accents and ties are as they were.
      expect(chords().map((s) => ({ ...s, chord: 0 }))).toEqual(before);
      expect(spies.auditionChord).not.toHaveBeenCalled();
      // It is the chord picked last now: the next new step takes it.
      expect($('.chord-roll .chord-brush-name').textContent!.trim()).toBe('m9');
      // The click that ends the press changes nothing, and the whole drag is one step to undo.
      clicked(list(1));
      store.actions.undo();
      expect(kinds()).toBe('0 7 - 4 9 - 9 -');

      // From a step with no chord there is nothing to paint with (and the list stays shut all the same).
      spies.beginStroke.mockClear();
      spies.setChordStep.mockClear();
      expect(pressed(list(2), { altKey: true })).toBe(true);
      pointer('pointerdown', list(2), { altKey: true });
      pointer('pointerover', list(4), held);
      up();
      // Nor with the right button, or with Ctrl for it.
      pointer('pointerdown', list(1), { altKey: true, button: 2 });
      pointer('pointerover', list(4), { buttons: 2 });
      up();
      pointer('pointerdown', list(1), { altKey: true, ctrlKey: true });
      pointer('pointerover', list(4), held);
      up();
      expect(spies.beginStroke).not.toHaveBeenCalled();
      expect(spies.setChordStep).not.toHaveBeenCalled();
    });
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

  it('the Roll and Chance rows under a drum grid set what the hits of the picked voice have', () => {
    const grid = (sel: string) => $(`.module-drum[data-page="drumB"] ${sel}`);
    const cell = (v: number, s: number) => $(`.drum-cell[data-track="drumB"][data-voice="${v}"][data-step="${s}"]`);
    const lane = (name: 'roll' | 'chance', s: number) => $<HTMLButtonElement>(`.lane-cell[data-track="drumB"][data-lane="${name}"][data-step="${s}"]`);
    const press = (el: HTMLElement) => {
      pointer('pointerdown', el);
      window.dispatchEvent(new Event('pointerup'));
    };
    const row = (name: 'roll' | 'chance') => Array.from({ length: 16 }, (_, s) => (lane(name, s).classList.contains('none') ? '.' : lane(name, s).textContent || '-')).join(' ');
    const pattern = () => store.state.song.patterns.drumB[store.state.song.selected.drumB];
    store.actions.patternOp('drumB', 'clear');
    // Two rows of sixteen, under the eleven voices, with names that say what they are.
    expect($$('.module-drum[data-page="drumB"] .drum-lane .lane-name').map((el) => el.textContent)).toEqual(['Roll', 'Chance']);
    expect(grid('.drum-lane .lane-name').title).toContain('Bass Drum');
    expect(grid('.drum-grid').lastElementChild!.getAttribute('data-lane-row')).toBe('chance');
    expect(row('roll')).toBe(Array(16).fill('.').join(' '));

    // Hits of the snare (voice 1) and of the hat (voice 10).
    store.actions.setDrumHit('drumB', 1, 4, 1);
    store.actions.setDrumHit('drumB', 10, 2, 1);
    store.actions.setDrumHit('drumB', 10, 3, 2);
    store.actions.setDrumHit('drumB', 10, 6, 1);
    // The rows are for the voice that is picked: the bass drum has no hits.
    expect(row('roll')).toBe(Array(16).fill('.').join(' '));
    press(lane('roll', 2));
    expect(spies.setDrumRoll).not.toHaveBeenCalled();
    $('.voice-name[data-track="drumB"][data-audition="10"]').click();
    expect(grid('.drum-lane .lane-name').title).toContain('Closed Hat');
    expect(row('roll')).toBe('. . - - . . - . . . . . . . . .');
    expect(lane('roll', 0).getAttribute('aria-disabled')).toBe('true');
    expect(lane('roll', 2).getAttribute('aria-disabled')).toBe('false');
    expect(lane('roll', 2).getAttribute('aria-label')).toBe('Roll of Closed Hat step 3: once');
    expect(lane('roll', 0).getAttribute('aria-label')).toBe('Roll of Closed Hat step 1: no hit');

    // A press steps a hit through 2, 3, 4 and back to the one hit.
    press(lane('roll', 2));
    expect(spies.setDrumRoll).toHaveBeenLastCalledWith('drumB', 10, 2, 2);
    expect(row('roll')).toBe('. . 2 - . . - . . . . . . . . .');
    press(lane('roll', 2));
    press(lane('roll', 2));
    expect(spies.setDrumRoll).toHaveBeenLastCalledWith('drumB', 10, 2, 4);
    expect(lane('roll', 2).classList.contains('set')).toBe(true);
    expect(lane('roll', 2).getAttribute('aria-label')).toBe('Roll of Closed Hat step 3: 4 times');
    press(lane('roll', 2));
    expect(spies.setDrumRoll).toHaveBeenLastCalledWith('drumB', 10, 2, 1);
    expect(lane('roll', 2).classList.contains('set')).toBe(false);
    expect(pattern().rolls).toBeUndefined();
    // Where the voice has no hit, a press does nothing.
    const calls = spies.setDrumRoll.mock.calls.length;
    press(lane('roll', 5));
    lane('roll', 5).click();
    expect(spies.setDrumRoll.mock.calls.length).toBe(calls);
    // A drag along the row gives the hits it passes the value of the first; no others.
    pointer('pointerdown', lane('roll', 2));
    pointer('pointerover', lane('roll', 3));
    pointer('pointerover', lane('roll', 4));
    pointer('pointerover', lane('chance', 6)); // the other row: not this drag's
    pointer('pointerover', lane('roll', 6));
    pointer('pointerover', cell(10, 9)); // nor the grid's
    window.dispatchEvent(new Event('pointerup'));
    expect(row('roll')).toBe('. . 2 2 . . 2 . . . . . . . . .');
    expect(row('chance')).toBe('. . - - . . - . . . . . . . . .');
    expect(pattern().rows[10][9]).toBe(0);
    pointer('pointerover', lane('roll', 3)); // the button is up
    expect(row('roll')).toBe('. . 2 2 . . 2 . . . . . . . . .');

    // Chance: 75, 50, 25 and back to always. With a keyboard, the step is clicked.
    press(lane('chance', 3));
    expect(spies.setDrumChance).toHaveBeenLastCalledWith('drumB', 10, 3, 75);
    lane('chance', 3).click();
    expect(spies.setDrumChance).toHaveBeenLastCalledWith('drumB', 10, 3, 50);
    expect(row('chance')).toBe('. . - 50 . . - . . . . . . . . .');
    expect(lane('chance', 3).getAttribute('aria-label')).toBe('Chance of Closed Hat step 4: 50%');
    press(lane('chance', 6));
    press(lane('chance', 6));
    press(lane('chance', 6));
    expect(spies.setDrumChance).toHaveBeenLastCalledWith('drumB', 10, 6, 25);
    press(lane('chance', 6));
    expect(spies.setDrumChance).toHaveBeenLastCalledWith('drumB', 10, 6, 100);

    // The grid shows it on the hit, and says it.
    expect([cell(10, 2).dataset.roll, cell(10, 2).dataset.chance]).toEqual(['2', undefined]);
    expect([cell(10, 3).dataset.roll, cell(10, 3).dataset.chance]).toEqual(['2', '50']);
    expect([cell(10, 6).dataset.roll, cell(10, 6).dataset.chance]).toEqual(['2', undefined]);
    expect([cell(1, 4).dataset.roll, cell(1, 4).dataset.chance]).toEqual([undefined, undefined]);
    expect(cell(10, 3).getAttribute('aria-label')).toBe('Closed Hat step 4: accented hit, played 2 times, 50% chance');
    expect(cell(10, 2).getAttribute('aria-label')).toBe('Closed Hat step 3: hit, played 2 times');
    expect(cell(1, 4).getAttribute('aria-label')).toBe('Snare step 5: hit');

    // Another voice, its own rows; and back.
    $('.voice-name[data-track="drumB"][data-audition="1"]').click();
    expect(row('roll')).toBe('. . . . - . . . . . . . . . . .');
    press(lane('chance', 4));
    expect(spies.setDrumChance).toHaveBeenLastCalledWith('drumB', 1, 4, 75);
    expect(cell(1, 4).dataset.chance).toBe('75');
    $('.voice-name[data-track="drumB"][data-audition="10"]').click();
    expect(row('roll')).toBe('. . 2 2 . . 2 . . . . . . . . .');

    // Taking a hit away in the grid takes its roll and its chance with it.
    press(cell(10, 3)); // accented -> off
    expect(row('roll')).toBe('. . 2 . . . 2 . . . . . . . . .');
    expect(row('chance')).toBe('. . - . . . - . . . . . . . . .');
    expect(cell(10, 3).dataset.roll).toBeUndefined();
    press(cell(10, 3)); // a hit again: a plain one
    expect(row('roll')).toBe('. . 2 - . . 2 . . . . . . . . .');
    // The arrow keys reach the rows from the grid.
    expect([lane('roll', 0).dataset.r, lane('chance', 0).dataset.r, lane('chance', 15).dataset.c]).toEqual(['11', '12', '15']);
    // Drum A has rows of its own.
    expect($$('.lane-cell[data-track="drumA"]')).toHaveLength(32);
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
    // Rec and Live work on the song: pattern mode does not show them.
    expect(root.querySelector('[data-action="record"]') ?? root.querySelector('[data-action="live"]')).toBeNull();
    $('[data-action="mode-song"]').click();
    expect(spies.setMode).toHaveBeenLastCalledWith('song');
    $('[data-action="record"]').click();
    expect(spies.setRecording).toHaveBeenLastCalledWith(true);
    $('[data-action="live"]').click();
    expect(spies.setLive).toHaveBeenLastCalledWith(true);
    $('[data-action="toggle-play"]').click();
    expect(spies.togglePlay).toHaveBeenCalledTimes(1);
    expect(store.state.transport.playing).toBe(true);
    $('[data-action="mode-pattern"]').click();
    expect(spies.setMode).toHaveBeenLastCalledWith('pattern');
    // Back in song mode they are as they were left.
    expect(root.querySelector('[data-action="live"]')).toBeNull();
    $('[data-action="mode-song"]').click();
    expect($('[data-action="live"]').getAttribute('aria-pressed')).toBe('true');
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

  it('space plays and stops with a menu or a button in focus too, and does not open or press it', () => {
    const press = (el: Element, type: 'keydown' | 'keyup') => {
      const e = new KeyboardEvent(type, { key: ' ', code: 'Space', bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      return e.defaultPrevented;
    };
    // Every menu of the page: after one was used it has the focus, and Space would open it again.
    const menus = $$('select');
    expect(menus.length).toBeGreaterThan(5);
    let plays = 0;
    for (const menu of menus) {
      menu.focus();
      expect(press(menu, 'keydown'), menu.getAttribute('aria-label') ?? '').toBe(true);
      expect(press(menu, 'keyup')).toBe(true);
      expect(spies.togglePlay).toHaveBeenCalledTimes(++plays);
    }
    const button = $('[data-action="undo"]');
    expect(press(button, 'keydown')).toBe(true);
    expect(press(button, 'keyup')).toBe(true);
    expect(spies.togglePlay).toHaveBeenCalledTimes(++plays);
    // Held down, it is one press.
    menus[0].dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true, repeat: true }));
    expect(spies.togglePlay).toHaveBeenCalledTimes(plays);
    // The other keys of a menu are its own.
    for (const k of ['ArrowDown', 'ArrowUp', 'Enter']) {
      const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
      menus[0].dispatchEvent(e);
      expect(e.defaultPrevented, k).toBe(false);
    }
    // A text field keeps its spaces.
    const input = $<HTMLInputElement>('.song-name input');
    expect(press(input, 'keydown')).toBe(false);
    expect(press(input, 'keyup')).toBe(false);
    expect(spies.togglePlay).toHaveBeenCalledTimes(plays);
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
    expect(spies.locate).toHaveBeenLastCalledWith(5, false);
    expect($('[data-locate="5"]').classList.contains('start')).toBe(true);
    expect($('[data-locate="5"]').classList.contains('queued')).toBe(false); // stopped: nothing to wait for
  });

  it('arrangement: while the song plays a click on a bar number waits for the bar to end, a Shift-click does not', () => {
    store.setState('transport', { mode: 'song', playing: true });
    const bar = $('[data-locate="6"]');
    expect(bar.title).toContain('Go to bar 7 when this bar ends');
    bar.click();
    expect(spies.locate).toHaveBeenLastCalledWith(6, false);
    expect(bar.classList.contains('queued')).toBe(true);
    expect(bar.title).toContain('Playback goes to bar 7 when this bar ends');
    // Another bar takes the wait over.
    $('[data-locate="2"]').click();
    expect(bar.classList.contains('queued')).toBe(false);
    expect($('[data-locate="2"]').classList.contains('queued')).toBe(true);
    // With Shift, at once.
    bar.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    expect(spies.locate).toHaveBeenLastCalledWith(6, true);
    expect($$('.ruler-bar.queued').length).toBe(0);
  });

  it('arrangement: Option-dragging from a bar repeats it along the track', () => {
    const t = store.state.song.arrangement.tracks.drumB;
    expect(t[4]).toBe(0);
    pointer('pointerdown', $('[data-arr-track="drumB"][data-arr-bar="4"]'), { altKey: true });
    pointer('pointerover', $('[data-arr-track="drumB"][data-arr-bar="5"]'));
    pointer('pointerover', $('[data-arr-track="bass1"][data-arr-bar="6"]')); // other track: ignored
    window.dispatchEvent(new Event('pointerup'));
    expect(spies.setArrangementCell).not.toHaveBeenCalledWith('bass1', 6, expect.anything());
    store.actions.setArrangementCell('drumB', 6, 3);
    pointer('pointerdown', $('[data-arr-track="drumB"][data-arr-bar="6"]'), { altKey: true });
    pointer('pointerover', $('[data-arr-track="drumB"][data-arr-bar="7"]'));
    pointer('pointerover', $('[data-arr-track="drumB"][data-arr-bar="8"]'));
    window.dispatchEvent(new Event('pointerup'));
    expect(store.state.song.arrangement.tracks.drumB.slice(6, 9)).toEqual([3, 3, 3]);
  });

  it('arrangement: a drag selects a block of bars, Shift-click adds one; a pick or key changes them all', () => {
    const cell = (t: string, b: number) => $(`[data-arr-track="${t}"][data-arr-bar="${b}"]`);
    const selected = () => $$('.arr-cell.sel').map((c) => `${c.dataset.arrTrack}:${c.dataset.arrBar}`);
    const before = store.state.song.arrangement.tracks.bass1.slice();
    pointer('pointerdown', cell('bass1', 2));
    pointer('pointerover', cell('bass1', 3));
    pointer('pointerover', cell('bass2', 4));
    window.dispatchEvent(new Event('pointerup'));
    // A plain drag only selects: nothing changed.
    expect(store.state.song.arrangement.tracks.bass1).toEqual(before);
    expect(selected()).toEqual(['bass1:2', 'bass1:3', 'bass1:4', 'bass2:2', 'bass2:3', 'bass2:4']);
    expect($('.arr-picker-label').textContent).toMatch(/^6 bars: /);
    // Moving on after the pointer is up changes nothing.
    pointer('pointerover', cell('drumA', 6));
    expect(selected()).toHaveLength(6);
    // Shift-click adds a bar, and again takes it out.
    pointer('pointerdown', cell('chord', 9), { shiftKey: true });
    expect(selected()).toContain('chord:9');
    pointer('pointerdown', cell('chord', 9), { shiftKey: true });
    expect(selected()).not.toContain('chord:9');
    pointer('pointerdown', cell('chord', 9), { shiftKey: true });
    // A pattern goes into all seven, as one action.
    root.querySelectorAll<HTMLElement>('.arr-picker .bank')[1].click(); // bank B
    $('[data-arr-pick="10"]').click();
    expect(spies.setArrangementCells).toHaveBeenCalledTimes(1);
    for (const k of selected()) {
      const [t, b] = k.split(':');
      expect(store.state.song.arrangement.tracks[t as 'bass1'][Number(b)], k).toBe(10);
    }
    expect($('.arr-picker-label').textContent).toBe('7 bars: B3');
    // Keys on one of them change them all.
    key(cell('bass2', 3), 'Delete');
    expect(store.state.song.arrangement.tracks.bass2.slice(2, 5)).toEqual([-1, -1, -1]);
    expect(store.state.song.arrangement.tracks.chord[9]).toBe(-1);
    // A plain click goes back to one bar.
    pointer('pointerdown', cell('drumB', 1));
    window.dispatchEvent(new Event('pointerup'));
    expect(selected()).toEqual(['drumB:1']);
  });

  it('arrangement: Ctrl or Cmd + C and V copy the selected bars and paste them at the selected bar', () => {
    const cell = (t: string, b: number) => $(`[data-arr-track="${t}"][data-arr-bar="${b}"]`);
    const selected = () => $$('.arr-cell.sel').map((c) => `${c.dataset.arrTrack}:${c.dataset.arrBar}`);
    const row = (t: 'bass1' | 'bass2' | 'drumA' | 'drumB' | 'chord' | 'pcf', from = 0, to = 16) => store.state.song.arrangement.tracks[t].slice(from, to);
    const drag = (from: HTMLElement, to: HTMLElement) => {
      pointer('pointerdown', from);
      from.focus(); // as a press on a button does
      pointer('pointerover', to);
      window.dispatchEvent(new Event('pointerup'));
    };
    const click = (el: HTMLElement) => drag(el, el);
    // A key goes to whatever has the focus, as in a browser: a bar that was clicked, or the page.
    const press = (k: 'c' | 'v', init: KeyboardEventInit = { metaKey: true }, on: Element = document.activeElement ?? document.body) => {
      const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
      on.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const text = () => store.state.notice?.text;
    expect(store.state.song.arrangement.length).toBe(16);
    // A song to work on: bass 1 has a line of four bars, bass 2 two bars under its start, the rest is silent.
    const all = (['bass1', 'bass2', 'drumA', 'drumB', 'chord', 'pcf'] as const).flatMap((track) => Array.from({ length: 16 }, (_, bar) => ({ track, bar, pattern: -1 })));
    store.actions.setArrangementCells(all);
    store.actions.setArrangementCells([
      { track: 'bass1', bar: 0, pattern: 0 },
      { track: 'bass1', bar: 1, pattern: 1 },
      { track: 'bass1', bar: 2, pattern: 2 },
      { track: 'bass1', bar: 3, pattern: 9 },
      { track: 'bass2', bar: 0, pattern: 4 },
      { track: 'bass2', bar: 1, pattern: 5 },
    ]);
    const calls = () => spies.setArrangementCells.mock.calls.length;
    const seeded = calls();

    // Nothing copied yet: pasting says so, and changes nothing.
    click(cell('bass1', 8));
    expect(press('v')).toBe(true);
    expect(text()).toBe('Nothing to paste: select bars and copy them first.');
    expect(calls()).toBe(seeded);

    // Bars of one track go into the track that is pasted on, from the selected bar.
    drag(cell('bass1', 0), cell('bass1', 3));
    expect(press('c')).toBe(true);
    expect(text()).toBe('Copied 4 bars.');
    expect(calls()).toBe(seeded); // copying changes nothing
    click(cell('drumA', 6));
    expect(press('v', { ctrlKey: true })).toBe(true);
    expect(row('drumA', 6, 10)).toEqual([0, 1, 2, 9]);
    expect(row('bass1', 0, 4)).toEqual([0, 1, 2, 9]);
    expect(calls()).toBe(seeded + 1);
    // The pasted bars are selected, and one step back takes them all away.
    expect(selected()).toEqual(['drumA:6', 'drumA:7', 'drumA:8', 'drumA:9']);
    store.actions.undo();
    expect(row('drumA', 6, 10)).toEqual([-1, -1, -1, -1]);

    // Pasting again while they are still selected puts the next copy right after: repeats.
    click(cell('bass1', 4));
    press('v');
    press('v');
    press('v');
    expect(row('bass1')).toEqual([0, 1, 2, 9, 0, 1, 2, 9, 0, 1, 2, 9, 0, 1, 2, 9]);
    expect(selected()).toEqual(['bass1:12', 'bass1:13', 'bass1:14', 'bass1:15']);
    // At the end of the song there is no room for another.
    const full = calls();
    press('v');
    expect(text()).toBe('No room to paste: the song ends here.');
    expect(calls()).toBe(full);
    // What would go past the end is left out; the song does not grow.
    click(cell('bass2', 14));
    press('v');
    expect(row('bass2', 12)).toEqual([-1, -1, 0, 1]);
    expect(store.state.song.arrangement.length).toBe(16);
    expect(selected()).toEqual(['bass2:14', 'bass2:15']);
    store.actions.undo();

    // Bars of several tracks keep their tracks, whichever row is clicked, silent bars included.
    drag(cell('bass1', 0), cell('bass2', 1));
    press('c');
    expect(text()).toBe('Copied 4 bars.');
    store.actions.setArrangementCells([
      { track: 'bass2', bar: 8, pattern: 20 },
      { track: 'bass2', bar: 9, pattern: 21 },
    ]);
    click(cell('chord', 8));
    press('v');
    expect(row('bass1', 8, 10)).toEqual([0, 1]);
    expect(row('bass2', 8, 10)).toEqual([4, 5]);
    expect(row('chord', 8, 10)).toEqual([-1, -1]);
    expect(selected()).toEqual(['bass1:8', 'bass1:9', 'bass2:8', 'bass2:9']);
    // A selection of loose bars (Shift-click) keeps its shape: the gap is not pasted over.
    click(cell('bass1', 0));
    pointer('pointerdown', cell('bass1', 2), { shiftKey: true });
    press('c');
    expect(text()).toBe('Copied 2 bars.');
    store.actions.setArrangementCells([{ track: 'drumB', bar: 5, pattern: 30 }]);
    click(cell('drumB', 4));
    press('v');
    expect(row('drumB', 4, 7)).toEqual([0, 30, 2]);
    // One bar is "1 bar".
    click(cell('bass1', 3));
    press('c');
    expect(text()).toBe('Copied 1 bar.');
    // With Ctrl or Cmd the letter is the command, not a bank (C) for the bar that has the focus.
    expect(document.activeElement).toBe(cell('bass1', 3));
    expect(row('bass1', 3, 4)).toEqual([9]);
    expect(spies.setArrangementCell).not.toHaveBeenCalled();
    key(cell('bass1', 3), 'c');
    expect(row('bass1', 3, 4)).toEqual([17]); // without, it is: bank C, same slot
    store.actions.undo();

    // The same keys copy and paste settings where the pointer is over a panel that has them. So
    // the pointer decides: over such a panel it is the settings, though a bar has the focus.
    const before = calls();
    pointer('pointerover', $('[data-param="bass1.cutoff"]'));
    expect(document.activeElement).toBe(cell('bass1', 3));
    expect(press('c')).toBe(true);
    expect(spies.copySettings).toHaveBeenLastCalledWith('bass1');
    expect(text()).toBe('Copied the sound of Bass 1.');
    expect(press('v')).toBe(true);
    expect(spies.pasteSettings).toHaveBeenLastCalledWith('bass1');
    expect(calls()).toBe(before);
    // Over nothing of the kind, the bars: one of them has the focus.
    pointer('pointerover', $('.unit-master'));
    cell('bass1', 5).focus();
    expect(press('v')).toBe(true);
    expect(row('bass1', 5, 6)).toEqual([9]);
    expect(spies.pasteSettings).toHaveBeenCalledTimes(1);
    store.actions.undo();
    // Over the arrangement, the bars, though the focus is still on a knob of an effect.
    pointer('pointerover', cell('bass1', 5));
    $('[data-param="reverb.size"]').focus();
    expect(press('c')).toBe(true);
    expect(text()).toBe('Copied 1 bar.');
    expect(spies.copySettings).toHaveBeenCalledTimes(1);
    // Not with other modifiers, while typing, or when text is selected to be copied.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(press('v', { metaKey: true, shiftKey: true })).toBe(false);
    expect(press('v', { metaKey: true, altKey: true })).toBe(false);
    expect(press('v', {})).toBe(false);
    expect(press('v', { metaKey: true }, $('.song-name input'))).toBe(false);
    const words = document.createRange();
    words.selectNodeContents($('.arr-title'));
    const marked = window.getSelection()!;
    marked.empty();
    marked.addRange(words);
    expect(press('c')).toBe(false);
    marked.empty();
    expect(calls()).toBe(before + 1);
    expect(press('c')).toBe(true);
  });

  it('song length and loop controls (arrangement opens in song mode)', () => {
    // Closed in pattern mode: the controls are there but hidden (a phone shows them on the Song page).
    expect($('.arr-controls').classList.contains('closed')).toBe(true);
    store.actions.setMode('song');
    expect($('.arr-controls').classList.contains('closed')).toBe(false);
    key($('[data-song-length]'), 'ArrowUp');
    expect(spies.setSongLength).toHaveBeenLastCalledWith(17);
    $('[data-loop="enabled"]').click();
    expect(spies.setLoop).toHaveBeenLastCalledWith({ enabled: false });
    key($('[data-loop="start"]'), 'ArrowUp');
    expect(spies.setLoop).toHaveBeenLastCalledWith({ start: 5 });
  });

  it('Live: its controls are in the arrangement toolbar, and only those that do something', () => {
    const has = (sel: string) => root.querySelector(sel) !== null;
    store.actions.setMode('song');
    expect(has('.live-strip')).toBe(false);
    // The arrangement closed by hand: turning Live on opens it, since that is where Live's controls are.
    $('.arr-toggle').click();
    expect($('.arr-controls').classList.contains('closed')).toBe(true);
    store.actions.setLive(true);
    expect($('.arr-controls').classList.contains('closed')).toBe(false);

    // A song without sections: the tempo and the agent. Nothing about sections.
    expect(has('[data-action="tempo-up"]') && has('[data-action="agent"]')).toBe(true);
    expect(has('[data-live-current]') || has('[data-action="hold"]') || has('[data-action="skip-section"]')).toBe(false);
    const tempo = store.state.transport.tempo;
    $('[data-action="tempo-up"]').click();
    expect(spies.setTempo).toHaveBeenLastCalledWith(tempo + 1);

    // Sections arrive (from an agent): what plays and what is next, Hold and Skip.
    store.actions.appendSections([
      { name: 'Build', mode: 'once', bars: 2, tracks: {}, automation: [] },
      { name: 'Drop', mode: 'loop', bars: 2, tracks: {}, automation: [] },
    ]);
    expect($('[data-live-current]').textContent).toBe('Start');
    expect($('.live-next').textContent).toContain('Build');
    $('[data-action="hold"]').click();
    expect(spies.setHold).toHaveBeenLastCalledWith(true);
    $('[data-action="next-section"]').click();
    expect(spies.nextSection).toHaveBeenCalled();
    $('[data-action="skip-section"]').click();
    expect(spies.skipSection).toHaveBeenCalled();

    // What only a set played with an agent needs is with the agent, not in the strip.
    expect(has('[data-action="rolling"]') || has('[data-action="drop-queued"]')).toBe(false);
    $('[data-action="agent"]').click();
    expect($('[data-action="rolling"]').getAttribute('aria-pressed')).toBe('false');
    $('[data-action="rolling"]').click();
    expect(spies.setRolling).toHaveBeenLastCalledWith(true);
    expect($('[data-action="rolling"]').getAttribute('aria-pressed')).toBe('true');
    expect(has('[data-live-played]')).toBe(false);
    store.setState('transport', 'played', 3);
    expect($('[data-live-played]').textContent).toBe('3 played');
    expect($('[data-action="drop-queued"]').textContent).toBe('Drop the 2 queued sections');
    $('[data-action="drop-queued"]').click();
    expect(spies.dropPendingSections).toHaveBeenCalled();

    // Live off: the strip goes; the arrangement stays as it is.
    store.actions.setLive(false);
    expect(has('.live-strip')).toBe(false);
    expect($('.arr-controls').classList.contains('closed')).toBe(false);
  });

  it('the ruler of a song with sections has a line for their names above the bar numbers', () => {
    store.actions.setMode('song');
    expect($('.arr-ruler').classList.contains('sectioned')).toBe(false);
    store.actions.appendSections([{ name: 'Drop', mode: 'loop', bars: 2, tracks: {}, automation: [] }]);
    expect($('.arr-ruler').classList.contains('sectioned')).toBe(true);
    expect($$('.section-band').map((b) => b.textContent)).toEqual(['↻ Drop']);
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

  it('every channel strip has a Duck knob that shows how far it dips', () => {
    const knobs = $$('.module [data-param$=".duck"]');
    expect(knobs.map((k) => k.dataset.param)).toEqual(['bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler'].map((d) => `${d}.duck`));
    for (const k of knobs) {
      expect(k.closest('.ctl-group.mix'), k.dataset.param).not.toBeNull();
      expect(k.getAttribute('aria-valuetext')).toBe('Off');
      expect(k.textContent).toContain('Duck');
    }
    const knob = $('[data-param="chord.duck"]');
    expect(knob.getAttribute('aria-label')).toBe('Chords Duck');
    key(knob, 'ArrowUp');
    expect(spies.setParam).toHaveBeenLastCalledWith('chord.duck', 0.01);
    store.actions.setParam('chord.duck', 0.5);
    expect(knob.getAttribute('aria-valuetext')).toBe('−12 dB');
    expect(knob.getAttribute('title')).toContain('Chords Duck: −12 dB');
  });

  it('the Ducker unit picks what sets the duck off', () => {
    const select = $<HTMLSelectElement>('[data-param="duck.source"]');
    expect(select.closest('.unit')!.getAttribute('aria-label')).toBe('Ducker');
    expect(select.getAttribute('aria-label')).toBe('Ducker Trigger');
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['Every beat', 'Drum A kick', 'Drum B kick']);
    expect(select.value).toBe('0');
    select.value = '2';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(spies.setParam).toHaveBeenLastCalledWith('duck.source', 2);
    expect(select.value).toBe('2');
    const unit = select.closest('.unit')!;
    const amount = unit.querySelector<HTMLElement>('[data-param="duck.amount"]')!;
    expect(amount.getAttribute('aria-label')).toBe('Ducker Amount');
    expect(amount.getAttribute('aria-valuetext')).toBe('100');
    key(amount, 'ArrowDown');
    expect(spies.setParam).toHaveBeenLastCalledWith('duck.amount', 0.99);
    const release = unit.querySelector<HTMLElement>('[data-param="duck.release"]')!;
    const shape = unit.querySelector<HTMLElement>('[data-param="duck.shape"]')!;
    expect(release.getAttribute('aria-label')).toBe('Ducker Release');
    expect(release.getAttribute('aria-valuetext')).toBe('0.70 beat');
    expect(shape.getAttribute('aria-label')).toBe('Ducker Shape');
    expect(shape.getAttribute('aria-valuetext')).toBe('Smooth');
    key(release, 'End');
    expect(spies.setParam).toHaveBeenLastCalledWith('duck.release', 1);
    expect(release.getAttribute('aria-valuetext')).toBe('2.0 beats');
    key(shape, 'Home');
    expect(spies.setParam).toHaveBeenLastCalledWith('duck.shape', 0);
    expect(shape.getAttribute('aria-valuetext')).toBe('Soft 100');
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

  describe('a drag sideways', () => {
    const at = (x: number, y: number, pointerType: string) => ({ clientX: x, clientY: y, pointerType });
    const cutoff = () => store.state.live['bass2.cutoff'];

    it('turns a knob under a finger: to the right is up, and on a slant both directions count', () => {
      const knob = $('[data-param="bass2.cutoff"]');
      store.setState('live', 'bass2.cutoff', 0.5);
      pointer('pointerdown', knob, at(100, 200, 'touch'));
      pointer('pointermove', knob, at(136, 200, 'touch'));
      expect(cutoff()).toBeCloseTo(0.5 + 36 / 180, 10);
      pointer('pointermove', knob, at(64, 200, 'touch'));
      expect(cutoff()).toBeCloseTo(0.5 - 36 / 180, 10);
      // Up and to the right: 18 px of each is as much as 36 px of one.
      pointer('pointermove', knob, at(118, 182, 'touch'));
      expect(cutoff()).toBeCloseTo(0.5 + 36 / 180, 10);
      // Up and to the left by as much: back where it started.
      pointer('pointermove', knob, at(82, 182, 'touch'));
      expect(cutoff()).toBeCloseTo(0.5, 10);
      pointer('pointerup', knob, at(82, 182, 'touch'));
      expect(spies.endGesture).toHaveBeenCalledWith('bass2.cutoff');
    });

    it('does nothing to a knob under a mouse, which turns it up and down only', () => {
      const knob = $('[data-param="bass2.cutoff"]');
      store.setState('live', 'bass2.cutoff', 0.5);
      pointer('pointerdown', knob, at(100, 200, 'mouse'));
      pointer('pointermove', knob, at(160, 200, 'mouse'));
      expect(cutoff()).toBe(0.5);
      pointer('pointermove', knob, at(160, 164, 'mouse'));
      expect(cutoff()).toBeCloseTo(0.5 + 36 / 180, 10);
      pointer('pointerup', knob, at(160, 164, 'mouse'));
    });

    it('sets the tempo and the shuffle under a finger, and not under a mouse', () => {
      const tempo = $('[data-control="tempo"]');
      const t0 = store.state.song.tempo;
      pointer('pointerdown', tempo, at(300, 20, 'touch'));
      pointer('pointermove', tempo, at(320, 20, 'touch'));
      expect(spies.setTempo).toHaveBeenLastCalledWith(t0 + 10);
      pointer('pointermove', tempo, at(290, 20, 'touch'));
      expect(spies.setTempo).toHaveBeenLastCalledWith(t0 - 5);
      pointer('pointermove', tempo, at(300, 8, 'touch'));
      expect(spies.setTempo).toHaveBeenLastCalledWith(t0 + 6);
      pointer('pointerup', tempo, at(300, 8, 'touch'));

      const shuffle = $('[data-control="shuffle"]');
      store.actions.setShuffle(0.2);
      pointer('pointerdown', shuffle, at(400, 20, 'touch'));
      pointer('pointermove', shuffle, at(440, 20, 'touch'));
      expect(spies.setShuffle).toHaveBeenLastCalledWith(0.4);
      pointer('pointerup', shuffle, at(440, 20, 'touch'));

      spies.setTempo.mockClear();
      pointer('pointerdown', tempo, at(300, 20, 'mouse'));
      pointer('pointermove', tempo, at(340, 20, 'mouse'));
      expect(spies.setTempo).not.toHaveBeenCalled();
      pointer('pointermove', tempo, at(340, 10, 'mouse'));
      expect(spies.setTempo).toHaveBeenCalledTimes(1);
      pointer('pointerup', tempo, at(340, 10, 'mouse'));
    });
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

  it('while playing, a click on Dist, Mute or Solo waits for the end of the pattern; a Shift-click switches at once', () => {
    const shiftClick = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    store.setState('transport', 'playing', true);
    const mute = $('[data-param="drumB.mute"]');
    mute.click();
    expect(spies.queueParam).toHaveBeenLastCalledWith('drumB.mute', 1);
    expect(spies.setParam).not.toHaveBeenCalled();
    expect(mute.classList.contains('queued')).toBe(true);
    expect(mute.getAttribute('aria-checked')).toBe('false'); // not switched yet
    expect(mute.title).toContain('turns on when the pattern ends');
    expect(mute.title).toContain('Shift-click to switch at once');
    mute.click(); // again: take it back
    expect(spies.queueParam).toHaveBeenLastCalledWith('drumB.mute', 0);
    expect(mute.classList.contains('queued')).toBe(false);

    // With Shift it does not wait, and a wait that was on ends.
    const solo = $('[data-param="bass1.solo"]');
    solo.click();
    expect(spies.queueParam).toHaveBeenLastCalledWith('bass1.solo', 1);
    expect(solo.classList.contains('queued')).toBe(true);
    shiftClick(solo);
    expect(spies.setParam).toHaveBeenLastCalledWith('bass1.solo', 1);
    expect(solo.classList.contains('queued')).toBe(false);
    expect(solo.getAttribute('aria-checked')).toBe('true');
    spies.queueParam.mockClear();
    shiftClick(mute);
    expect(spies.queueParam).not.toHaveBeenCalled();
    expect(spies.setParam).toHaveBeenLastCalledWith('drumB.mute', 1);

    // Dist waits like them.
    const dist = $('[data-param="bass2.dist"]');
    dist.click();
    expect(spies.queueParam).toHaveBeenLastCalledWith('bass2.dist', 1);
    expect(dist.classList.contains('queued')).toBe(true);
    expect(dist.getAttribute('aria-checked')).toBe('false');
    shiftClick(dist);
    expect(spies.setParam).toHaveBeenLastCalledWith('bass2.dist', 1);
    expect(dist.classList.contains('queued')).toBe(false);

    // The other switches have no such wait.
    spies.queueParam.mockClear();
    $('[data-param="delay.triplet"]').click();
    expect(spies.queueParam).not.toHaveBeenCalled();
    expect(spies.setParam).toHaveBeenLastCalledWith('delay.triplet', 1);

    // Stopped, there is no pattern to wait for: the switch is thrown at once.
    store.setState('transport', 'playing', false);
    const other = $('[data-param="chord.solo"]');
    other.click();
    expect(spies.queueParam).not.toHaveBeenCalled();
    expect(other.getAttribute('aria-checked')).toBe('true');
    expect(other.classList.contains('queued')).toBe(false);
  });

  it('Option-click on Solo or Mute works all instruments at once, as in Logic Pro', () => {
    const altClick = (el: Element, shiftKey = false) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true, shiftKey }));
    const lit = (name: string) => $$(`.module [data-param$=".${name}"]`).filter((e) => e.getAttribute('aria-checked') === 'true').map((e) => e.dataset.param);
    $('[data-param="bass1.solo"]').click();
    $('[data-param="chord.solo"]').click();
    spies.setParam.mockClear();

    // On one that is off: only this one.
    altClick($('[data-param="drumA.solo"]'));
    expect(spies.exclusiveSwitch).toHaveBeenLastCalledWith('drumA.solo', false);
    expect(lit('solo')).toEqual(['drumA.solo']);
    // On one that is lit: all off.
    altClick($('[data-param="drumA.solo"]'));
    expect(lit('solo')).toEqual([]);

    // Mute likewise, and the solos are not its business.
    $('[data-param="bass2.solo"]').click();
    $('[data-param="bass1.mute"]').click();
    altClick($('[data-param="drumB.mute"]'));
    expect(spies.exclusiveSwitch).toHaveBeenLastCalledWith('drumB.mute', false);
    expect(lit('mute')).toEqual(['drumB.mute']);
    expect(lit('solo')).toEqual(['bass2.solo']);
    altClick($('[data-param="drumB.mute"]'));
    expect(lit('mute')).toEqual([]);

    // While playing, the changes wait for the end of the pattern (and not with Shift as well).
    store.setState('transport', 'playing', true);
    altClick($('[data-param="drumA.mute"]'), true);
    expect(spies.exclusiveSwitch).toHaveBeenLastCalledWith('drumA.mute', false);
    expect(lit('mute')).toEqual(['drumA.mute']);
    altClick($('[data-param="chord.solo"]'));
    expect(spies.exclusiveSwitch).toHaveBeenLastCalledWith('chord.solo', true);
    expect($('[data-param="chord.solo"]').classList.contains('queued')).toBe(true);
    expect($('[data-param="bass2.solo"]').classList.contains('queued')).toBe(true);
    expect(lit('solo')).toEqual(['bass2.solo']); // not switched yet

    // The tooltip says so, and automation is not cleared by it.
    expect($('[data-param="chord.solo"]').title).toContain('Option-click (Alt) for this one only');
    expect(spies.clearAutomation).not.toHaveBeenCalled();
  });

  it('the mixer page: a channel\'s controls there and on its own page are the same ones', () => {
    const pair = (id: string) => [$(`.module [data-param="${id}"]`), $(`.mixer [data-param="${id}"]`)];
    // A panel of its own under the arrangement, opened and closed by its name like it; closed
    // to begin with.
    expect($('.arrangement').nextElementSibling).toBe($('.mixer'));
    const toggle = $('.mixer .arr-toggle');
    expect(toggle.textContent).toBe('Mixer');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect($('.mixer').classList.contains('open')).toBe(false);
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('title')).toBe('Hide the mixer');
    expect($('.mixer').classList.contains('open')).toBe(true);
    // The arrangement's own toggle is another matter.
    expect($('.arrangement .arr-toggle').getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    expect($('.mixer').classList.contains('open')).toBe(false);
    // A row for each channel, named, with its meter; and the master output under them.
    expect($$('.mixer .mixer-row').map((r) => r.getAttribute('aria-label'))).toEqual([
      'Bass 1 mixer channel',
      'Bass 2 mixer channel',
      'Drum A mixer channel',
      'Drum B mixer channel',
      'Chords mixer channel',
      'Sampler mixer channel',
      'Master output',
    ]);
    for (const r of $$('.mixer .mixer-row:not(.mixer-master)')) expect(r.querySelectorAll('.meter'), r.getAttribute('aria-label')!).toHaveLength(1);
    expect($$('.mixer .mixer-master .meter')).toHaveLength(2);

    // A knob turned on the mixer page turns the one on the instrument's page.
    const [own, mix] = pair('bass2.level');
    const before = Number(own.getAttribute('aria-valuenow'));
    key(mix, 'ArrowUp');
    expect(spies.setParam).toHaveBeenLastCalledWith('bass2.level', expect.closeTo(before + 0.01, 5));
    expect(Number(own.getAttribute('aria-valuenow'))).toBeCloseTo(before + 0.01, 5);
    expect(mix.getAttribute('aria-valuenow')).toBe(own.getAttribute('aria-valuenow'));

    // The keys likewise, and Option-click for this one only.
    const [ownMute, mixMute] = pair('drumA.mute');
    mixMute.click();
    expect(ownMute.getAttribute('aria-checked')).toBe('true');
    ownMute.click();
    expect(mixMute.getAttribute('aria-checked')).toBe('false');
    $('.mixer [data-param="bass1.solo"]').click();
    $('.mixer [data-param="chord.solo"]').dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
    expect(spies.exclusiveSwitch).toHaveBeenLastCalledWith('chord.solo', false);
    expect($$('.module [data-param$=".solo"]').filter((e) => e.getAttribute('aria-checked') === 'true').map((e) => e.dataset.param)).toEqual(['chord.solo']);
  });

  it('a meter keeps its colours in place and uncovers them up to the level', () => {
    // The part of the bar that stays covered, from the cover's transform or (the mixer's, which
    // the layout turns) one less the length it is given.
    const covered = (meter: Element) => {
      const cover = meter.querySelector<HTMLElement>('.meter-cover')!;
      const given = cover.style.getPropertyValue('--meter');
      return given !== '' ? 1 - Number(given) : Number(/^scale[XY]\((.+)\)$/.exec(cover.style.transform)![1]);
    };
    const strip = $('.module-bass .ctl-group.mix .meter');
    const board = $('.mixer .mixer-row .meter');
    const out = $$('.output-meter .meter');
    for (const m of [strip, board, ...out]) {
      expect(m.querySelectorAll('.meter-fill')).toHaveLength(1);
      expect(m.querySelector<HTMLElement>('.meter-fill')!.getAttribute('style')).toBeNull(); // the colours never move
      expect(covered(m)).toBe(1);
    }
    expect(strip.querySelector<HTMLElement>('.meter-cover')!.style.transform).toMatch(/^scaleY/);
    expect(out[0].querySelector<HTMLElement>('.meter-cover')!.style.transform).toMatch(/^scaleX/);

    // 0 dB is 48 of the scale's 51 dB up; -12 dB (where yellow starts) 36; past +3 dB it is full.
    store.setState('meters', 'devices', 'bass1', 1);
    store.setState('meters', 'master', [10 ** (-12 / 20), 4]);
    expect(covered(strip)).toBeCloseTo(3 / 51, 10);
    expect(covered(board)).toBeCloseTo(3 / 51, 10);
    expect(covered(out[0])).toBeCloseTo(15 / 51, 10);
    expect(covered(out[1])).toBe(0);
    expect(covered($$('.mixer .mixer-master .meter')[0])).toBeCloseTo(15 / 51, 10);
  });

  it('the mixer\'s fader: a slider like a knob, whose cap goes as far as the pointer, up and down only', () => {
    const fader = $('.mixer .fader[data-param="drumB.level"]');
    const knobs = () => [$('.mixer .knob[data-param="drumB.level"]'), $('.module [data-param="drumB.level"]')];
    const level = () => store.state.live['drumB.level'];
    const at = (x: number, y: number, pointerType = 'mouse', more: PointerEventInit = {}) => ({ clientX: x, clientY: y, pointerType, ...more });
    expect(fader.getAttribute('role')).toBe('slider');
    expect(fader.getAttribute('aria-orientation')).toBe('vertical');
    expect(fader.getAttribute('aria-label')).toBe('Drum B Level');
    store.setState('live', 'drumB.level', 0.5);
    expect(fader.getAttribute('aria-valuenow')).toBe('0.5');
    expect(fader.querySelector('.fader-value')!.textContent).toBe(fader.getAttribute('aria-valuetext'));
    expect(fader.querySelector<HTMLElement>('.fader-cap')!.style.bottom).toBe('50%');
    expect(fader.querySelector<HTMLElement>('.fader-mark')!.style.bottom).toBe('75%'); // where a double-click puts it

    // A press changes nothing; a drag is one gesture. (No layout here, so the rail counts as 180 px.)
    pointer('pointerdown', fader, at(100, 200));
    expect(spies.beginGesture).toHaveBeenCalledWith('drumB.level');
    expect(spies.setParam).not.toHaveBeenCalled();
    pointer('pointermove', fader, at(100, 164));
    expect(level()).toBeCloseTo(0.5 + 36 / 180, 10);
    for (const k of knobs()) expect(Number(k.getAttribute('aria-valuenow'))).toBeCloseTo(0.7, 10);
    expect(fader.querySelector<HTMLElement>('.fader-cap')!.style.bottom).toBe(`${level() * 100}%`);
    // Sideways counts for nothing; with Shift it goes a fifth as far.
    pointer('pointermove', fader, at(190, 164));
    expect(level()).toBeCloseTo(0.7, 10);
    pointer('pointermove', fader, at(190, 119, 'mouse', { shiftKey: true }));
    expect(level()).toBeCloseTo(0.7 + 45 / 900, 10);
    // It stops at its ends.
    pointer('pointermove', fader, at(190, -400));
    expect(level()).toBe(1);
    pointer('pointermove', fader, at(190, 900));
    expect(level()).toBe(0);
    pointer('pointerup', fader, at(190, 900));
    expect(spies.endGesture).toHaveBeenCalledWith('drumB.level');

    // Under a finger too it goes up and down only (a knob there also turns sideways).
    store.setState('live', 'drumB.level', 0.5);
    pointer('pointerdown', fader, at(100, 200, 'touch'));
    pointer('pointermove', fader, at(160, 200, 'touch'));
    expect(level()).toBe(0.5);
    pointer('pointermove', fader, at(160, 182, 'touch'));
    expect(level()).toBeCloseTo(0.6, 10);
    pointer('pointerup', fader, at(160, 182, 'touch'));

    // The keys, a double-click, and Alt-click as on a knob.
    key(fader, 'ArrowDown');
    expect(level()).toBeCloseTo(0.59, 10);
    key(fader, 'End');
    expect(level()).toBe(1);
    fader.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(spies.resetParam).toHaveBeenLastCalledWith('drumB.level');
    expect(level()).toBe(0.75);
    store.setState('automated', 'drumB.level', true);
    expect(fader.classList.contains('automated')).toBe(true);
    expect(fader.querySelector('.auto-mark')).not.toBeNull();
    pointer('pointerdown', fader, at(100, 200, 'mouse', { altKey: true }));
    expect(spies.clearAutomation).toHaveBeenLastCalledWith('drumB.level');
  });

  it('Alt-click on the other switches still clears their automation and does not switch them', () => {
    const dist = $('[data-param="bass2.dist"]');
    store.setState('automated', 'bass2.dist', true);
    spies.setParam.mockClear();
    dist.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
    expect(spies.clearAutomation).toHaveBeenCalledWith('bass2.dist');
    expect(spies.exclusiveSwitch).not.toHaveBeenCalled();
    expect(spies.setParam).not.toHaveBeenCalled();
    expect(dist.title).not.toContain('Option-click');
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
    // 2 bass columns x 2 + 2 chord columns + (11 drum cells + 1 header) x 2 columns x 2 kits + (8 pads
    // + 1 header) x 2 columns of the sampler + 2 pcf cells + 2 header strip pads + 1 step readout text
    // node = 77, out of 1500+ elements.
    const kinds = [...mutated].map((n) => (n instanceof HTMLElement ? n.className.split(" ")[0] : n.nodeName));
    expect(mutated.size, JSON.stringify(kinds)).toBeLessThanOrEqual(77);
    const total = root.querySelectorAll('*').length;
    expect(total).toBeGreaterThan(1500);
  });
});

describe('automation lane', () => {
  /** Give the lane a size (jsdom lays nothing out): 1 px per step, 100 px high. */
  function sized() {
    const area = $('[data-lane-area]');
    const steps = store.state.song.arrangement.length * 16;
    area.getBoundingClientRect = () => ({ left: 0, top: 0, width: steps, height: 100, right: steps, bottom: 100, x: 0, y: 0, toJSON() {} }) as DOMRect;
    return area;
  }
  const pick = (id: string) => {
    const s = $<HTMLSelectElement>('[data-lane-param]');
    s.value = id;
    s.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const points = () => $$('[data-lane-area] .lane-pt').map((b) => b.getAttribute('aria-label'));
  const press = (el: Element, x: number, y: number, init: PointerEventInit = {}) => pointer('pointerdown', el, { clientX: x, clientY: y, ...init });
  const move = (el: Element, x: number, y: number, init: PointerEventInit = {}) => pointer('pointermove', el, { clientX: x, clientY: y, ...init });
  const lift = (el: Element, x: number, y: number) => pointer('pointerup', el, { clientX: x, clientY: y });
  /** Duck Amount, at 100 by default: its line runs along the top of the lane. */
  const amount = () => {
    pick('duck.amount');
    return sized();
  };

  it('lists every param and shows the one picked, with its start value when it has no automation', () => {
    const s = $<HTMLSelectElement>('[data-lane-param]');
    for (const id of PARAM_IDS) expect(s.querySelector(`option[value="${id}"]`), id).not.toBeNull();
    pick('duck.amount');
    expect($('[data-lane-area]').getAttribute('aria-label')).toBe('Automation of Ducker Amount');
    expect(points()).toEqual(['Start value: 100']);
    expect($('[data-lane-area]').classList.contains('empty')).toBe(true);
  });

  it('follows the knob, switch or menu last touched', () => {
    pointer('pointerdown', $('[data-param="bass2.reso"]'), { clientX: 5, clientY: 5 });
    pointer('pointerup', $('[data-param="bass2.reso"]'), { clientX: 5, clientY: 5 });
    expect($<HTMLSelectElement>('[data-lane-param]').value).toBe('bass2.reso');
    $('[data-param="drumA.mute"]').click();
    expect($<HTMLSelectElement>('[data-lane-param]').value).toBe('drumA.mute');
    const sel = $<HTMLSelectElement>('[data-param="duck.source"]');
    sel.value = '1';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    expect($<HTMLSelectElement>('[data-lane-param]').value).toBe('duck.source');
  });

  it('a click on the line adds a point there and drags it, as one undo step; a knob glides to it', () => {
    const area = amount();
    press(area, 32.4, 0);
    expect(points()).toEqual(['Start value: 100', 'bar 3, step 1: 100']);
    move(area, 33, 75);
    lift(area, 33, 75);
    expect(points()).toEqual(['Start value: 100', 'bar 3, step 2: 25']);
    expect(spies.beginGesture).toHaveBeenCalledTimes(1);
    expect(spies.endGesture).toHaveBeenCalledTimes(1);
    expect(store.state.song.automation.filter((e) => e.p === 'duck.amount').map((e) => [e.t, e.v])).toEqual([[0, 1], [33, 0.25]]);
    // The line is a ramp: the middle of it is on the way down.
    const line = $('[data-lane-area] .lane-line').getAttribute('d')!;
    expect(line).toMatch(/^M 0 0\.00 L 33 75\.00/);
  });

  it('a click away from the line adds nothing; a drag there selects the points in the box', () => {
    const area = amount();
    press(area, 32, 0);
    move(area, 32, 50);
    lift(area, 32, 50);
    press(area, 64, 50); // the line holds at 50 after that point
    move(area, 64, 90);
    lift(area, 64, 90);
    expect(points()).toHaveLength(3);
    press(area, 50, 20); // nowhere near the line
    lift(area, 50, 20);
    expect(points()).toHaveLength(3);
    // Box over both points (not the start), from a spot away from the line.
    press(area, 20, 42); // the line is at 31 here
    move(area, 70, 99);
    lift(area, 70, 99);
    expect($$('.lane-pt.selected').map((b) => b.dataset.lanePoint)).toEqual(['1', '2']);
    expect($('.lane-sel').textContent).toBe('2 selected');
    // Delete takes them both, in one go.
    key(area, 'Delete');
    expect(points()).toEqual(['Start value: 100']);
    expect(store.state.automated['duck.amount']).toBeUndefined();
  });

  it('dragging a selected point moves the whole selection; Shift-click adds to it', () => {
    const area = amount();
    for (const x of [32, 48]) {
      press(area, x, 2);
      lift(area, x, 2);
    }
    expect(points()).toEqual(['Start value: 100', 'bar 3, step 1: 100', 'bar 4, step 1: 100']);
    const pt = (i: number) => $(`[data-lane-point="${i}"]`);
    press(pt(1), 32, 0);
    lift(pt(1), 32, 0);
    press(pt(2), 48, 0, { shiftKey: true });
    expect($$('.lane-pt.selected')).toHaveLength(2);
    press(pt(2), 48, 0);
    move(pt(2), 52, 40);
    lift(pt(2), 52, 40);
    expect(points()).toEqual(['Start value: 100', 'bar 3, step 5: 60', 'bar 4, step 5: 60']);
    // Arrow keys move the selection too; Escape clears it.
    key(area, 'ArrowDown');
    expect(points().slice(1)).toEqual(['bar 3, step 5: 59', 'bar 4, step 5: 59']);
    key(area, 'Escape');
    expect($$('.lane-pt.selected')).toHaveLength(0);
    // A double-click deletes a point.
    pt(1).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(points()).toEqual(['Start value: 100', 'bar 4, step 5: 59']);
  });

  it('Option-drag draws; a knob keeps the points its drawn line needs and jumps back to the old curve', () => {
    const area = amount();
    press(area, 64, 80, { altKey: true });
    move(area, 67, 20, { altKey: true });
    lift(area, 67, 20);
    expect(points()).toEqual(['Start value: 100', 'bar 5, step 1: 100', 'bar 5, step 1: 20', 'bar 5, step 4: 80', 'bar 5, step 4: 100']);
  });

  it('the first point moves only up and down', () => {
    const area = amount();
    press(area, 32, 2);
    lift(area, 32, 2);
    const first = $('[data-lane-point="0"]');
    press(first, 0, 0);
    move(first, 20, 50);
    lift(first, 20, 50);
    expect(points()[0]).toBe('Start value: 50');
    expect(store.state.song.params['duck.amount']).toBe(0.5);
  });

  it('"Show in automation lane" in a knob\'s menu shows that knob', () => {
    const knob = $('[data-param="bass2.reso"]');
    knob.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    (document.querySelector('[data-menu="show-lane"]') as HTMLElement).click();
    expect($<HTMLSelectElement>('[data-lane-param]').value).toBe('bass2.reso');
    expect($('[data-lane-area]').getAttribute('aria-label')).toBe('Automation of Bass 2 Reso');
  });
});

describe('the pattern editors over the whole width', () => {
  const INSTRUMENTS = ['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord'];
  const tool = (track: string) => $<HTMLButtonElement>(`[data-track="${track}"][data-op="full"]`);
  const page = (track: string) => $(`.module[data-page="${track}"]`);
  const tab = (id: string) => $<HTMLButtonElement>(`.mob-tab[data-tab="${id}"]`);

  it('is one mode for every instrument, switched from any of their toolbars', () => {
    expect(editorsFull()).toBe(false);
    expect(tool('bass1').getAttribute('aria-pressed')).toBe('false');
    expect(tool('bass1').getAttribute('aria-label')).toBe('Give the steps the whole width');

    tool('bass1').click();
    expect(editorsFull()).toBe(true);
    for (const t of INSTRUMENTS) {
      expect(page(t).classList.contains('editor-full'), t).toBe(true);
      expect(tool(t).getAttribute('aria-pressed'), t).toBe('true');
      expect(tool(t).getAttribute('aria-label'), t).toBe('Back to the knobs');
    }
    // The effects have no editor to widen.
    expect($('.module-fx').classList.contains('editor-full')).toBe(false);

    tool('chord').click();
    expect(editorsFull()).toBe(false);
    for (const t of INSTRUMENTS) expect(page(t).classList.contains('editor-full'), t).toBe(false);
  });

  it('keeps the transport bar and the instrument tabs, and stays on from one instrument to the next', () => {
    tool('bass1').click();
    // Still the one Play button, in the transport bar: the editors bring none of their own.
    expect($$('[data-action="toggle-play"]')).toHaveLength(1);
    expect($('.topbar [data-action="toggle-play"]')).toBeTruthy();
    expect($$('.pattern-tools [data-op="play"]')).toHaveLength(0);
    expect($$('.mob-tab')).toHaveLength(10);

    tab('drumA').click();
    expect(tab('drumA').getAttribute('aria-current')).toBe('page');
    expect(editorsFull()).toBe(true);
    expect(page('drumA').classList.contains('editor-full')).toBe(true);
  });

  it('keeps the pattern choice: another pattern can be picked without leaving the mode', () => {
    tool('drumB').click();
    for (const t of INSTRUMENTS) expect($$(`.module[data-page="${t}"] .pattern-select .slot`), t).toHaveLength(8);
    $('.module[data-page="drumB"] .pattern-select .slot:nth-child(3)').click();
    expect(spies.selectPattern).toHaveBeenCalledWith('drumB', 2);
    expect(editorsFull()).toBe(true);
  });

  it('closes on Escape', () => {
    tool('pcf').click();
    expect(editorsFull()).toBe(true);
    key(window as unknown as Element, 'Escape');
    expect(editorsFull()).toBe(false);
  });
});

describe('the sampler', () => {
  /** A WAV file with a tone in it (16 bits, mono), or with silence. */
  function wavFile(name: string, hz: number, seconds = 0.1, rate = 22050): File {
    const frames = Math.round(seconds * rate);
    const view = new DataView(new ArrayBuffer(44 + 2 * frames));
    const put = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
    put(0, 'RIFF');
    view.setUint32(4, 36 + 2 * frames, true);
    put(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, 2 * rate, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    put(36, 'data');
    view.setUint32(40, 2 * frames, true);
    for (let i = 0; i < frames; i++) view.setInt16(44 + 2 * i, hz ? Math.round(20000 * Math.cos((2 * Math.PI * hz * i) / rate)) : 0, true);
    return new File([view.buffer], name, { type: 'audio/wav' });
  }
  const sampler = () => $('[data-page="sampler"]');
  const slot = () => sampler().querySelector<HTMLElement>('.sample-slot')!;
  const rowNames = () => Array.from(sampler().querySelectorAll('[data-audition]'), (b) => b.textContent);
  /** Hand a file to the pad's file field, as picking one does. */
  function choose(file: File) {
    const input = slot().querySelector<HTMLInputElement>('[data-sample-input]')!;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function drop(on: Element, file: File) {
    const e = new Event('drop', { bubbles: true, cancelable: true }) as Event & { dataTransfer?: unknown };
    e.dataTransfer = { files: [file] };
    on.dispatchEvent(e);
    return e;
  }

  it('is a module of its own: eight pads in a grid, three knobs a pad, and its channel', () => {
    expect($$('.rack [data-page]').map((p) => p.dataset.page)).toContain('sampler');
    expect(sampler().querySelector('.mod-title, h2')!.textContent).toContain('Sampler');
    expect(rowNames()).toEqual(['Pad 1', 'Pad 2', 'Pad 3', 'Pad 4', 'Pad 5', 'Pad 6', 'Pad 7', 'Pad 8']);
    const knobs = Array.from(sampler().querySelectorAll<HTMLElement>('[data-voice-knobs="p1"] [data-param]'), (k) => k.dataset.param);
    expect(knobs).toEqual(['sampler.p1.level', 'sampler.p1.tune', 'sampler.p1.decay']);
    expect(sampler().querySelector('[data-param="sampler.accent"]')).not.toBeNull();
    expect(sampler().querySelector('[data-param="sampler.level"]')).not.toBeNull();
    // It has no presets: its sound is what is on its pads.
    expect(sampler().querySelector('.preset-select, [data-preset]')).toBeNull();
    expect($('[data-page="drumA"]').querySelector('.sample-slot')).toBeNull();
    // What its knobs read.
    const text = (id: string) => $(`[data-param="${id}"]`).getAttribute('aria-valuetext');
    expect(text('sampler.p1.tune')).toBe('0 st');
    expect(text('sampler.p1.decay')).toBe('Full');
    store.actions.setParam('sampler.p1.tune', 1);
    store.actions.setParam('sampler.p1.decay', 0);
    expect(text('sampler.p1.tune')).toBe('+12 st');
    expect(text('sampler.p1.decay')).toBe('10 ms');
  });

  it('an audio file picked for a pad becomes its sample, is heard once, and names the pad', async () => {
    expect(slot().classList.contains('empty')).toBe(true);
    expect(slot().querySelector('[data-sample-name]')!.textContent).toBe('Load sample…');
    expect(slot().querySelector('[data-action="clear-sample"]')).toBeNull();
    // The button opens the file dialog.
    const input = slot().querySelector<HTMLInputElement>('[data-sample-input]')!;
    const opened = vi.spyOn(input, 'click').mockImplementation(() => {});
    slot().querySelector<HTMLElement>('[data-action="load-sample"]')!.click();
    expect(opened).toHaveBeenCalledTimes(1);

    choose(wavFile('Kick 01.wav', 100));
    await vi.waitFor(() => expect(spies.setSample).toHaveBeenCalledTimes(1));
    const [pad, sample] = spies.setSample.mock.calls[0] as [number, { name: string; data: { rate: number; pcm: Int16Array } }];
    expect(pad).toBe(0);
    expect(sample.name).toBe('Kick 01');
    expect(sample.data.rate).toBe(26040);
    expect(sample.data.pcm.length).toBe(2604);
    expect(spies.auditionDrum).toHaveBeenLastCalledWith('sampler', 0);
    // The shape is drawn without the name over it: the name is on the row and in the tooltip.
    expect(slot().querySelector('[data-sample-name]')).toBeNull();
    expect(slot().title).toContain('Kick 01');
    expect(slot().classList.contains('empty')).toBe(false);
    expect(slot().querySelector('.sample-shape path')!.getAttribute('d')).toMatch(/^M/);
    expect(slot().title).toContain('0.10 s');
    expect(rowNames()[0]).toBe('1 Kick 01');

    // The cross takes it off again.
    slot().querySelector<HTMLElement>('[data-action="clear-sample"]')!.click();
    expect(spies.setSample).toHaveBeenLastCalledWith(0, null);
    expect(slot().querySelector('[data-sample-name]')!.textContent).toBe('Load sample…');
    expect(rowNames()[0]).toBe('Pad 1');
  });

  it('Fit fits the sample on the pad to the pattern, or a half or a quarter of it; Tune steps back', async () => {
    const fit = () => sampler().querySelector<HTMLSelectElement>('[data-action="fit-sample"]')!;
    const label = () => fit().closest('.ctl')!.querySelector('.ctl-label')!.textContent;
    const options = () => Array.from(fit().options, (o) => `${o.text}${o.disabled ? ' (no)' : ''}${o.selected ? ' *' : ''}`);
    const pick = (value: string) => {
      fit().value = value;
      fit().dispatchEvent(new Event('change', { bubbles: true }));
    };
    const knobs = () => sampler().querySelector<HTMLElement>('[data-voice-knobs="p1"]')!;
    // Nothing to fit on an empty pad.
    expect(fit().disabled).toBe(true);
    expect(label()).toBe('Fit');
    choose(wavFile('Loop.wav', 100));
    await vi.waitFor(() => expect(fit().disabled).toBe(false));
    expect(options()).toEqual(['Off *', '1', '1/2', '1/4']);
    expect(fit().closest('.ctl')!.getAttribute('title')).toContain('16 steps');

    // The parts of the sampler's pattern, in steps.
    pick('0');
    expect(spies.setSampleFit).toHaveBeenLastCalledWith(0, 16);
    expect(label()).toBe('16 steps');
    expect(options()).toEqual(['Off', '1 *', '1/2', '1/4']);
    expect(knobs().classList.contains('fitted')).toBe(true);
    pick('2');
    expect(spies.setSampleFit).toHaveBeenLastCalledWith(0, 4);
    expect(label()).toBe('4 steps');
    // A part that is no whole number of steps cannot be picked.
    store.actions.setPatternLength('sampler', 6);
    expect(options()).toEqual(['Off', '1', '1/2', '1/4 (no)', '4 steps *']);
    pick('1');
    expect(spies.setSampleFit).toHaveBeenLastCalledWith(0, 3);
    // The pad keeps its steps when the pattern changes length; the menu names them.
    store.actions.setPatternLength('sampler', 16);
    expect(options()).toEqual(['Off', '1', '1/2', '1/4', '3 steps *']);
    expect(label()).toBe('3 steps');
    pick('off');
    expect(spies.setSampleFit).toHaveBeenLastCalledWith(0, null);
    expect(label()).toBe('Fit');
    expect(options()).toEqual(['Off *', '1', '1/2', '1/4']);
    expect(knobs().classList.contains('fitted')).toBe(false);
  });

  it('a Pitch row under Roll and Chance plays a hit of the picked pad up to an octave higher or lower', () => {
    const cell = (s: number) => sampler().querySelector<HTMLButtonElement>(`.lane-cell[data-lane="pitch"][data-step="${s}"]`)!;
    const step = (v: number, s: number) => sampler().querySelector<HTMLElement>(`.drum-cell[data-voice="${v}"][data-step="${s}"]`)!;
    const pitchOf = (v: number, s: number) => store.state.song.patterns.sampler[store.state.song.selected.sampler].pitch?.[v]?.[s] ?? 0;
    // A cell 20 px high: a click above its middle raises, below it lowers.
    const at = (el: HTMLElement) => {
      el.getBoundingClientRect = () => ({ left: 0, top: 100, width: 20, height: 20, right: 20, bottom: 120, x: 0, y: 100, toJSON() {} }) as DOMRect;
      return el;
    };
    const click = (el: HTMLElement, y: number) => {
      pointer('pointerdown', el, { clientY: y });
      pointer('pointerup', el, { clientY: y });
    };
    // Only the sampler has it.
    expect($$('[data-page="sampler"] .drum-lane .lane-name').map((el) => el.textContent)).toEqual(['Roll', 'Chance', 'Pitch']);
    expect($$('[data-page="drumA"] .drum-lane .lane-name').map((el) => el.textContent)).toEqual(['Roll', 'Chance']);
    expect(document.querySelector('[data-page="drumA"] [data-lane="pitch"]')).toBeNull();
    store.actions.patternOp('sampler', 'clear');
    // No hit: nothing to pitch.
    click(at(cell(2)), 105);
    expect(spies.setDrumPitch).not.toHaveBeenCalled();
    expect(cell(2).getAttribute('aria-label')).toBe('Pitch of Pad 1 step 3: no hit');

    store.actions.setDrumHit('sampler', 0, 2, 1);
    click(at(cell(2)), 105);
    click(at(cell(2)), 105);
    expect(pitchOf(0, 2)).toBe(2);
    expect(cell(2).textContent).toBe('+2');
    expect(cell(2).getAttribute('aria-label')).toBe('Pitch of Pad 1 step 3: 2 semitones higher');
    expect(step(0, 2).dataset.pitch).toBe('up');
    expect(step(0, 2).getAttribute('aria-label')).toBe('Pad 1 step 3: hit, 2 semitones higher');
    // Heard at its pitch while the song is stopped.
    expect(spies.auditionDrum).toHaveBeenLastCalledWith('sampler', 0, 2);
    click(at(cell(2)), 118);
    click(at(cell(2)), 118);
    click(at(cell(2)), 118);
    expect(pitchOf(0, 2)).toBe(-1);
    expect(cell(2).textContent).toBe('\u22121');
    expect(step(0, 2).dataset.pitch).toBe('down');
    // A drag up: a semitone every 6 px, from where it was, as far as an octave.
    const c = at(cell(2));
    pointer('pointerdown', c, { clientY: 110 });
    pointer('pointermove', c, { clientY: 110 - 30 });
    expect(pitchOf(0, 2)).toBe(4);
    pointer('pointermove', c, { clientY: 110 - 600 });
    expect(pitchOf(0, 2)).toBe(12);
    pointer('pointerup', c, { clientY: 110 - 600 });
    expect(pitchOf(0, 2)).toBe(12); // a drag is no click as well
    // The keys: plus, minus, and 0 puts it back.
    key(cell(2), '-');
    key(cell(2), '-');
    expect(pitchOf(0, 2)).toBe(10);
    key(cell(2), '0');
    expect(pitchOf(0, 2)).toBe(0);
    expect(cell(2).textContent).toBe('');
    expect(step(0, 2).dataset.pitch).toBeUndefined();
    // A double click puts it back too.
    key(cell(2), '+');
    cell(2).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(pitchOf(0, 2)).toBe(0);
    // The row is for the picked pad.
    store.actions.setDrumHit('sampler', 3, 5, 1);
    key(cell(5), '+');
    expect(pitchOf(3, 5)).toBe(0);
    sampler().querySelector<HTMLElement>('[data-audition="3"]')!.click();
    key(cell(5), '+');
    expect(pitchOf(3, 5)).toBe(1);
  });

  it('the Sample view: the picked pad\'s sample drawn large, with its marks, its fades, reverse, the part moved whole, and copy', async () => {
    const view = () => sampler().querySelector<HTMLElement>('.sample-view');
    const switchTo = (v: 'steps' | 'sample') => sampler().querySelector<HTMLElement>(`[data-view="${v}"]`)!.click();
    const mark = (m: string) => view()!.querySelector<HTMLElement>(`[data-mark="${m}"]`)!;
    const key = (el: HTMLElement, k: string, mods: KeyboardEventInit = {}) =>
      el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods }));
    // Steps first; the switch shows the view in its place, and back.
    expect(view()).toBeNull();
    expect(sampler().querySelector('[data-view="steps"]')!.getAttribute('aria-pressed')).toBe('true');
    switchTo('sample');
    expect(view()).not.toBeNull();
    expect(sampler().querySelector('.drum-row')).toBeNull();
    // An empty pad says how to put a sample on it.
    expect(view()!.querySelector('.sample-view-empty')!.textContent).toContain('Pad 1 has no sample');
    switchTo('steps');
    expect(view()).toBeNull();
    expect(sampler().querySelector('.drum-row')).not.toBeNull();

    // With a sample on the pad, a click on its shape on the panel opens the view.
    choose(wavFile('Loop.wav', 100, 1));
    await vi.waitFor(() => expect(slot().classList.contains('empty')).toBe(false));
    const opened = vi.spyOn(slot().querySelector<HTMLInputElement>('[data-sample-input]')!, 'click').mockImplementation(() => {});
    slot().querySelector<HTMLElement>('[data-action="load-sample"]')!.click();
    expect(opened).not.toHaveBeenCalled();
    expect(view()).not.toBeNull();
    expect(view()!.querySelector('.sample-title')!.textContent).toBe('Pad 1: Loop');
    expect(view()!.querySelector('.sample-wave-shape')!.getAttribute('d')).toMatch(/^M/);
    expect(view()!.querySelector('.sample-readouts')!.textContent).toContain('Length 1.000 s');

    // The marks move with the keys: a millisecond (26 frames here), ten with Shift, a frame with Alt.
    key(mark('in'), 'ArrowRight');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: 26 });
    key(mark('in'), 'ArrowRight', { shiftKey: true });
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: 26 + 260 });
    key(mark('out'), 'ArrowLeft', { altKey: true });
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { out: 26039 });
    expect(view()!.querySelector('.sample-readouts')!.textContent).toContain('In 0.011 s');
    expect(mark('in').getAttribute('aria-valuenow')).toBe('286');
    // The marks keep out of each other's way: In no later than two frames before Out.
    key(mark('in'), 'End');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: 26037 });
    key(mark('in'), 'Home');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: null });
    key(mark('out'), 'End');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { out: null });
    // The fades grow inwards from the ends of what is played.
    key(mark('fadeIn'), 'ArrowRight');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { fadeIn: 26 });
    key(mark('fadeOut'), 'ArrowLeft');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { fadeOut: 26 });
    expect(view()!.querySelectorAll('.sample-fade')).toHaveLength(4);

    // Reversed, the recording is drawn backwards, as it plays: still from In on the left to Out on
    // the right, and the fade in still grows rightwards from In.
    const forwards = view()!.querySelector('.sample-wave-shape')!.getAttribute('d');
    view()!.querySelector<HTMLElement>('[data-action="reverse-sample"]')!.click();
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { reverse: true });
    expect(view()!.querySelector('.sample-readouts')!.textContent).toContain('Reversed');
    expect(view()!.querySelector('.sample-wave-shape')!.getAttribute('d')).not.toBe(forwards);
    key(mark('fadeIn'), 'ArrowRight');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { fadeIn: 52 });
    // The In mark drawn is where the sound starts: the recording's Out mark, as it was made.
    key(mark('in'), 'ArrowRight');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { out: 26040 - 26 });
    expect(mark('in').getAttribute('aria-valuenow')).toBe('26');
    key(mark('out'), 'ArrowLeft', { shiftKey: true });
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: 260 });
    expect(view()!.querySelector('.sample-readouts')!.textContent).toContain('Out 0.990 s');
    // The playhead too: near the end of the recording is near the start of what is drawn.
    store.setState('padAt', 0, 26040 - 434);
    expect(view()!.querySelector<HTMLElement>('[data-playhead]')!.style.transform).toBe('translateX(10px)');
    store.setState('padAt', 0, -1);
    // The box on the panel is drawn the same way round: what is not played is 26 frames on the left.
    const outside = slot().querySelectorAll('.sample-outside');
    expect(Number(outside[0].getAttribute('width'))).toBeCloseTo((26 / 26040) * 144, 5);
    key(mark('in'), 'Home');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { out: null });
    key(mark('out'), 'End');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: null });
    view()!.querySelector<HTMLElement>('[data-action="reverse-sample"]')!.click();
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { reverse: null });
    expect(view()!.querySelector('.sample-wave-shape')!.getAttribute('d')).toBe(forwards);

    // Zoom: in, out, all of it, and to the part played.
    const all = view()!.querySelector<HTMLButtonElement>('[data-action="zoom-all"]')!;
    expect(all.disabled).toBe(true);
    view()!.querySelector<HTMLElement>('[data-action="zoom-in"]')!.click();
    expect(all.disabled).toBe(false);
    expect(view()!.querySelector('.sample-bar')!.classList.contains('none')).toBe(false);
    all.click();
    expect(all.disabled).toBe(true);

    // Zoomed in, the view stays where it is while the marks and the fades are moved.
    for (let i = 0; i < 40; i++) key(mark('in'), 'ArrowRight', { shiftKey: true });
    for (let i = 0; i < 40; i++) key(mark('out'), 'ArrowLeft', { shiftKey: true });
    view()!.querySelector<HTMLElement>('[data-action="zoom-part"]')!.click();
    const thumb = () => view()!.querySelector<HTMLElement>('.sample-bar-thumb')!.style.cssText;
    const zoomed = thumb();
    expect(all.disabled).toBe(false);
    key(mark('in'), 'ArrowRight');
    key(mark('fadeIn'), 'ArrowRight');
    key(mark('out'), 'ArrowLeft');
    key(view()!.querySelector<HTMLElement>('[data-part]')!, 'ArrowRight');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: 10452, out: 15640 });
    expect(all.disabled).toBe(false);
    expect(thumb()).toBe(zoomed);
    key(mark('fadeIn'), 'Home');
    all.click();
    expect(all.disabled).toBe(true);
    key(mark('in'), 'Home');
    key(mark('out'), 'End');

    // While the pad sounds, a line shows where it plays: glided on between reports, put at once where a hit starts again.
    const head = () => view()!.querySelector<HTMLElement>('[data-playhead]');
    expect(head()).toBeNull();
    store.setState('padAt', 0, 13020);
    expect(head()!.style.transform).toBe('translateX(300px)');
    expect(head()!.style.transition).toBe('none');
    store.setState('padAt', 0, 14000);
    expect(head()!.style.transition).toContain('linear');
    store.setState('padAt', 0, 100);
    expect(head()!.style.transition).toBe('none');
    store.setState('padAt', 1, 500);
    store.setState('padAt', 0, -1);
    expect(head()).toBeNull();

    // A mark or the part taken with the pointer is not drawn as focused; with a key, it is.
    pointer('pointerdown', mark('in'), { clientX: 0 });
    pointer('pointerup', mark('in'), { clientX: 0 });
    expect(mark('in').hasAttribute('data-mouse')).toBe(true);
    key(mark('in'), 'ArrowRight');
    expect(mark('in').hasAttribute('data-mouse')).toBe(false);
    key(mark('in'), 'Home');

    // The part between the marks moves as a whole: both marks at once, its length kept.
    key(mark('in'), 'ArrowRight', { shiftKey: true });
    key(mark('out'), 'ArrowLeft', { shiftKey: true });
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { out: 25780 });
    const part = view()!.querySelector<HTMLElement>('[data-part]')!;
    expect(part.getAttribute('aria-valuetext')).toBe('0.010 s to 0.990 s');
    key(part, 'ArrowRight');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: 286, out: 25806 });
    key(part, 'End');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: 520, out: null });
    key(part, 'Home');
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: null, out: 25520 });
    // Dragged: a press that hardly moves is a click and plays the pad; further, it moves the part.
    const wave = view()!.querySelector<HTMLElement>('.sample-wave')!;
    wave.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 200, width: 1000, height: 200, x: 0, y: 0, toJSON: () => ({}) });
    const edits = spies.editSample.mock.calls.length;
    const heard = spies.auditionDrum.mock.calls.length;
    pointer('pointerdown', part, { clientX: 100 });
    pointer('pointermove', part, { clientX: 101 });
    expect(spies.editSample.mock.calls.length).toBe(edits);
    pointer('pointermove', part, { clientX: 110 });
    expect(spies.editSample).toHaveBeenLastCalledWith(0, { in: 260, out: 25780 });
    pointer('pointerup', part, { clientX: 110 });
    expect(spies.auditionDrum.mock.calls.length).toBe(heard);
    pointer('pointerdown', part, { clientX: 300 });
    pointer('pointerup', part, { clientX: 300 });
    expect(spies.auditionDrum).toHaveBeenLastCalledWith('sampler', 0);
    expect(spies.auditionDrum.mock.calls.length).toBe(heard + 1);

    // Copy and paste: the pad, with how it plays and its knobs, onto another.
    const copyBtn = () => view()!.querySelector<HTMLButtonElement>('[data-action="copy-pad"]')!;
    const pasteBtn = () => view()!.querySelector<HTMLButtonElement>('[data-action="paste-pad"]')!;
    expect(pasteBtn().disabled).toBe(true);
    copyBtn().click();
    expect(spies.copyPad).toHaveBeenLastCalledWith(0);
    expect(spies.notify).toHaveBeenLastCalledWith('info', 'Copied pad 1: Loop.');
    const padMenu = sampler().querySelector<HTMLSelectElement>('.voice-pick select')!;
    const pickPad = (i: number) => {
      padMenu.selectedIndex = i;
      padMenu.dispatchEvent(new Event('change', { bubbles: true }));
    };
    pickPad(4);
    expect(view()!.querySelector('.sample-title')!.textContent).toBe('Pad 5');
    expect(view()!.querySelector('.sample-view-empty')).not.toBeNull();
    expect(copyBtn().disabled).toBe(true);
    expect(pasteBtn().disabled).toBe(false);
    expect(pasteBtn().title).toContain('Paste Loop on pad 5');
    pasteBtn().click();
    expect(spies.pastePad).toHaveBeenLastCalledWith(4);
    expect(spies.notify).toHaveBeenLastCalledWith('info', 'Pasted Loop on pad 5.');
    expect(Array.from(padMenu.options, (o) => o.text).slice(0, 5)).toEqual(['1 Loop', 'Pad 2', 'Pad 3', 'Pad 4', '5 Loop']);
    expect(store.state.song.samples![4]).toEqual(store.state.song.samples![0]);
    // Over the view, Ctrl or Cmd + C and V do the same.
    pickPad(3);
    const view4 = view()!;
    pointer('pointerenter', view4);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', metaKey: true, bubbles: true, cancelable: true }));
    expect(spies.pastePad).toHaveBeenLastCalledWith(3);
    pointer('pointerleave', view4);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(spies.pastePad).toHaveBeenCalledTimes(2);
    expect(Array.from(padMenu.options, (o) => o.text).slice(0, 5)).toEqual(['1 Loop', 'Pad 2', 'Pad 3', '4 Loop', '5 Loop']);

    // A file dropped on the view lands on the pad.
    const e = new Event('drop', { bubbles: true, cancelable: true }) as Event & { dataTransfer?: unknown };
    e.dataTransfer = { files: [wavFile('Other.wav', 200)] };
    view()!.dispatchEvent(e);
    await vi.waitFor(() => expect(spies.setSample).toHaveBeenLastCalledWith(3, expect.objectContaining({ name: 'Other' })));
    // The eraser takes it off.
    view()!.querySelector<HTMLElement>('[data-action="view-clear-sample"]')!.click();
    expect(spies.setSample).toHaveBeenLastCalledWith(3, null);
  });

  it('the slot is the picked pad\'s; a file dropped on a pad\'s row lands on that pad and picks it', async () => {
    sampler().querySelector<HTMLElement>('[data-audition="4"]')!.click();
    expect(slot().dataset.samplePad).toBe('4');
    expect(sampler().querySelector<HTMLElement>('[data-voice-knobs="p5"]')!.hidden).toBe(false);
    choose(wavFile('stab.wav', 440));
    await vi.waitFor(() => expect(spies.setSample).toHaveBeenCalledTimes(1));
    expect(spies.setSample.mock.calls[0][0]).toBe(4);

    const row = sampler().querySelector<HTMLElement>('[data-audition="6"]')!.closest('.drum-row')!;
    const over = new Event('dragover', { bubbles: true, cancelable: true });
    row.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect(drop(row, wavFile('hat.wav', 5000)).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(spies.setSample).toHaveBeenCalledTimes(2));
    expect(spies.setSample.mock.calls[1][0]).toBe(6);
    expect(slot().dataset.samplePad).toBe('6');
    expect(rowNames()).toEqual(['Pad 1', 'Pad 2', 'Pad 3', 'Pad 4', '5 stab', 'Pad 6', '7 hat', 'Pad 8']);
    // On the slot itself too.
    drop(slot(), wavFile('clap.wav', 900));
    await vi.waitFor(() => expect(spies.setSample).toHaveBeenCalledTimes(3));
    expect(rowNames()[6]).toBe('7 clap');
    // A drum machine's rows take no files.
    const drumRow = $('[data-page="drumA"] .drum-row');
    drop(drumRow, wavFile('x.wav', 100));
    expect(spies.setSample).toHaveBeenCalledTimes(3);
  });

  it('says so when a file is silent, is no audio, or cannot be read; the pad keeps what it had', async () => {
    choose(wavFile('quiet.wav', 0));
    await vi.waitFor(() => expect(store.state.notice).toEqual({ kind: 'error', text: 'quiet.wav is silent: there is nothing in it to sample.' }));
    choose(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    await vi.waitFor(() => expect(store.state.notice).toEqual({ kind: 'error', text: 'That is not an audio file.' }));
    // Named as audio, and not audio: this browser of the tests has no decoder at all.
    choose(new File(['hello'], 'broken.mp3', { type: 'audio/mpeg' }));
    await vi.waitFor(() => expect(store.state.notice).toEqual({ kind: 'error', text: 'Could not read broken.mp3 as audio.' }));
    expect(spies.setSample).not.toHaveBeenCalled();
    expect(spies.auditionDrum).not.toHaveBeenCalled();
  });

  it('other formats go through the browser\'s decoder', async () => {
    const decode = vi.fn(async () => ({
      numberOfChannels: 2,
      sampleRate: 48000,
      getChannelData: () => Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.cos((2 * Math.PI * 300 * i) / 48000)),
    }));
    vi.stubGlobal('OfflineAudioContext', class { decodeAudioData = decode; });
    try {
      choose(new File([new Uint8Array(100)], 'loop.mp3', { type: 'audio/mpeg' }));
      await vi.waitFor(() => expect(spies.setSample).toHaveBeenCalledTimes(1));
      expect(decode).toHaveBeenCalledTimes(1);
      const sample = spies.setSample.mock.calls[0][1] as { name: string; data: { pcm: Int16Array } };
      expect(sample.name).toBe('loop');
      expect(sample.data.pcm.length).toBe(2604);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a pad whose audio is not here says so, and its row is dimmed', () => {
    const ref = { id: 'ffffffffffffffff', name: 'lost', rate: 26040, frames: 1000 };
    store.actions.importSongText(JSON.stringify({ ...unwrap(store.state.song), samples: [ref, null, null, null, null, null, null, null] }));
    expect(slot().classList.contains('silent')).toBe(true);
    expect(slot().querySelector('.sample-note')!.textContent).toBe('no audio');
    expect(slot().title).toContain('is not here');
    expect(slot().querySelector('.sample-outside')).toBeNull();
    // A row is dimmed while its pad makes no sound: with nothing on it, or with a sample whose audio is missing.
    const dimmed = () => Array.from(sampler().querySelectorAll('.drum-row')).filter((r) => r.querySelector('[data-audition]')).map((r) => r.classList.contains('silent'));
    expect(dimmed()).toEqual([true, true, true, true, true, true, true, true]);
    expect(rowNames()[0]).toBe('1 lost');
    // Its audio arrives (the page read it from what it kept): the same pad, now with its shape.
    const data = sampleFromAudio([Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 3))], 26040)!;
    const id = sampleBank.add(data);
    store.actions.importSongText(JSON.stringify({ ...unwrap(store.state.song), samples: [{ ...ref, id }, null, null, null, null, null, null, null] }));
    expect(slot().classList.contains('silent')).toBe(false);
    expect(slot().querySelector('.sample-note')).toBeNull();
    expect(dimmed()).toEqual([false, true, true, true, true, true, true, true]);
  });

  it('a saved file holds the samples, and opening it puts them back', async () => {
    choose(wavFile('kick.wav', 100));
    await vi.waitFor(() => expect(spies.setSample).toHaveBeenCalledTimes(1));
    const bytes = store.actions.exportSongFile();
    const opened = songFromFile(bytes);
    expect(opened.audio.size).toBe(1);
    expect(opened.song.samples![0]!.name).toBe('kick');
    expect(bytes.length).toBeGreaterThan(songToFile(opened.song, () => undefined).length + 3900);
    store.actions.newSong();
    expect(rowNames()[0]).toBe('Pad 1');
    expect(store.actions.importSongFile(bytes)).toBe(true);
    expect(rowNames()[0]).toBe('1 kick');
    expect(slot().classList.contains('silent')).toBe(false);
  });
});
