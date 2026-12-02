// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createAppStore, AUTOSAVE_KEY } from './index';
import { FakeEngine } from './fakeEngine';
import { createDemoSong } from '../model/demo';
import { encodeShare } from '../model/share';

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
    expect(url.startsWith(`${location.origin}/app/?x=1#s=1`)).toBe(true);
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

  it('clears a broken fragment too and reports it', async () => {
    history.replaceState(null, '', '/#s=1%%%');
    const store = createAppStore(new FakeEngine(), { storage: null });
    await vi.waitFor(() => expect(store.state.notice?.kind).toBe('error'));
    expect(location.hash).toBe('');
    store.dispose();
  });
});
