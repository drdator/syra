// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { unwrap } from 'solid-js/store';
import { createAppStore, AUTOSAVE_KEY, CLIPBOARD_KEY, SETTINGS_KEY } from './index';
import { FakeEngine } from './fakeEngine';
import { createDemoSong } from '../model/demo';
import { encodeShare } from '../model/share';
import { parseBass, parseDrums } from '../model/notation';

describe('browser defaults', () => {
  it('reads the share link from window.location.hash, clears the fragment, uses localStorage', async () => {
    const shared = createDemoSong();
    shared.name = 'From link';
    history.replaceState(null, '', `/app/?x=1#s=${await encodeShare(shared)}`);
    localStorage.clear();
    const store = createAppStore(new FakeEngine());
    await vi.waitFor(() => expect(store.state.song.name).toBe('From link'));
    expect(location.hash).toBe('');
    expect(location.search).toBe('?x=1');
    const url = await store.actions.shareUrl();
    expect(url.startsWith(`${location.origin}/app/?x=1#s=3`)).toBe(true);
    store.dispose(); // flushes the pending autosave
    expect(JSON.parse(localStorage.getItem(AUTOSAVE_KEY)!).name).toBe('From link');

    // A reload (no fragment) now starts from the autosave.
    const again = createAppStore(new FakeEngine());
    expect(again.state.song.name).toBe('From link');
    again.dispose();
  });

  it('opens a share link pasted into a tab that already shows the app (fragment change, no reload)', async () => {
    history.replaceState(null, '', '/');
    const store = createAppStore(new FakeEngine(), { storage: null });
    const before = store.state.song.name;
    const shared = createDemoSong();
    shared.name = 'Pasted link';
    shared.tempo = 141;
    location.hash = `s=${await encodeShare(shared)}`;
    window.dispatchEvent(new Event('hashchange')); // jsdom fires it asynchronously; make it explicit
    await vi.waitFor(() => expect(store.state.song.name).toBe('Pasted link'));
    expect(store.state.song.tempo).toBe(141);
    expect(location.hash).toBe('');
    // It is an ordinary load: undo brings the previous song back.
    expect(store.state.canUndo).toBe(true);
    store.actions.undo();
    expect(store.state.song.name).toBe(before);
    store.dispose();

    // After dispose the listener is gone.
    location.hash = `s=${await encodeShare(shared)}`;
    window.dispatchEvent(new Event('hashchange'));
    await new Promise((r) => setTimeout(r, 30));
    expect(store.state.song.name).toBe(before);
    history.replaceState(null, '', '/');
  });

  it('pastes in one window a pattern copied in another', () => {
    history.replaceState(null, '', '/');
    localStorage.clear();
    // Two windows of the app are two stores on the same localStorage. A window is not told of its
    // own writes, only of the others', so the event is sent by hand here, as the browser would
    // send it to the other window.
    const told = (key: string | null) => window.dispatchEvent(new StorageEvent('storage', { key }));
    const one = createAppStore(new FakeEngine());
    const two = createAppStore(new FakeEngine());
    expect(two.state.clipboard).toBe(null);

    const line = parseBass('C2^ - D#2~ G2 - - A#1 -');
    one.actions.selectPattern('bass1', 2);
    one.actions.setBassStep('bass1', 0, line.steps[0]);
    one.actions.setBassStep('bass1', 2, line.steps[2]);
    one.actions.setPatternLength('bass1', 8);
    one.actions.copyPattern('bass1');
    told(CLIPBOARD_KEY);
    expect(two.state.clipboard).toBe('bass');
    // Into the other bass, in a song of its own.
    two.actions.selectPattern('bass2', 5);
    two.actions.pastePattern('bass2');
    expect(unwrap(two.state.song.patterns.bass2[5])).toEqual(unwrap(one.state.song.patterns.bass1[2]));
    expect(two.state.song.patterns.bass2[5].length).toBe(8);

    // The clipboard is one for all of them: what the second copies replaces it in the first, too.
    const beat = parseDrums('drumB', { bd: 'x...X...' });
    two.actions.selectPattern('drumB', 9);
    two.actions.setDrumHit('drumB', 0, 0, 1);
    two.actions.setDrumHit('drumB', 0, 4, 2);
    expect(two.state.song.patterns.drumB[9].rows[0]).toEqual(beat.rows[0]);
    two.actions.copyPattern('drumB');
    told(CLIPBOARD_KEY);
    expect(one.state.clipboard).toBe('drum');
    one.actions.pastePattern('bass1'); // a drum pattern does not go into a bass
    expect(one.state.song.patterns.bass1[2].length).toBe(8);
    one.actions.selectPattern('drumA', 12);
    one.actions.pastePattern('drumA');
    expect(one.state.song.patterns.drumA[12].rows[0]).toEqual(beat.rows[0]);

    // Other keys are not its business (the autosaved song); cleared storage is an empty clipboard.
    told(AUTOSAVE_KEY);
    expect(one.state.clipboard).toBe('drum');
    localStorage.clear();
    told(null);
    expect(one.state.clipboard).toBe(null);
    expect(two.state.clipboard).toBe(null);

    // A window that is closed no longer listens.
    one.dispose();
    two.actions.copyPattern('drumB');
    told(CLIPBOARD_KEY);
    expect(one.state.clipboard).toBe(null);
    two.dispose();
    localStorage.clear();
  });

  it('pastes in one window settings copied in another', () => {
    history.replaceState(null, '', '/');
    localStorage.clear();
    const told = (key: string | null) => window.dispatchEvent(new StorageEvent('storage', { key }));
    const one = createAppStore(new FakeEngine());
    const two = createAppStore(new FakeEngine());

    one.actions.setParams({ 'bass1.cutoff': 0.17, 'bass1.reso': 0.9 });
    one.actions.copySettings('bass1');
    told(SETTINGS_KEY);
    expect(two.state.settingsClip).toBe('bass');
    expect(two.state.clipboard).toBe(null); // the copied pattern is another matter
    two.actions.pasteSettings('bass2');
    expect([two.state.live['bass2.cutoff'], two.state.live['bass2.reso']]).toEqual([0.17, 0.9]);

    // One clipboard for all of them: the second window's copy replaces it in the first.
    two.actions.setParams({ 'reverb.size': 0.91 });
    two.actions.copySettings('reverb');
    told(SETTINGS_KEY);
    expect(one.state.settingsClip).toBe('reverb');
    one.actions.pasteSettings('bass2'); // no longer a bass sound
    expect(one.state.live['bass2.cutoff']).not.toBe(0.17);
    one.actions.pasteSettings('reverb');
    expect(one.state.live['reverb.size']).toBe(0.91);

    // A copied pattern does not touch it, and cleared storage empties both.
    one.actions.copyPattern('bass1');
    told(CLIPBOARD_KEY);
    expect([two.state.clipboard, two.state.settingsClip]).toEqual(['bass', 'reverb']);
    localStorage.clear();
    told(null);
    expect([one.state.clipboard, one.state.settingsClip, two.state.clipboard, two.state.settingsClip]).toEqual([null, null, null, null]);
    one.dispose();
    two.dispose();
    localStorage.clear();
  });

  it('clears a broken fragment too and reports it', async () => {
    history.replaceState(null, '', '/#s=1%%%');
    const store = createAppStore(new FakeEngine(), { storage: null });
    await vi.waitFor(() => expect(store.state.notice?.kind).toBe('error'));
    expect(location.hash).toBe('');
    store.dispose();
  });
});
