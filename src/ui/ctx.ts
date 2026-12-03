import { createContext, createMemo, createSelector, useContext } from 'solid-js';
import type { AppStore } from '../app/types';
import { STEPS_PER_BAR, type DeviceId, type TrackId } from '../model/ids';

const StoreContext = createContext<AppStore>();

export const StoreProvider = StoreContext.Provider;

export function useStore(): AppStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error('SYRA UI: no store in context');
  return store;
}

export const TRACK_LABELS: Record<TrackId, string> = {
  bass1: 'Bass 1',
  bass2: 'Bass 2',
  drumA: 'Drum A',
  drumB: 'Drum B',
  pcf: 'Filter',
  chord: 'Chords',
};

/**
 * Colour is light: only things that are on are coloured. The first four instruments take the
 * classic drum-machine key colourway (red, orange, yellow, cream), in rack order, and the chord
 * synth the green that follows them; processing (filter, effects) is the one cool hue, and the
 * master is plain legend white.
 */
export const TRACK_HUES: Record<TrackId | 'fx' | 'master', string> = {
  bass1: '#ff5a47',
  bass2: '#ff9838',
  drumA: '#f7d046',
  drumB: '#f1ead9',
  chord: '#7fdb8f',
  pcf: '#8ab4f0',
  fx: '#8ab4f0',
  master: '#f1ead9',
};

export function isDevice(t: TrackId): t is DeviceId {
  return t !== 'pcf';
}

/**
 * The pattern step a track is playing right now (or -1), as a selector: only the cells of the
 * previous and the new column are notified when the transport moves.
 */
export function usePlayStep(track: TrackId, length: () => number) {
  const { state } = useStore();
  const step = createMemo(() => {
    const t = state.transport;
    if (!t.playing) return -1;
    const active = state.active[track];
    if (active === -1) return -1;
    const s = t.mode === 'song' ? t.step % STEPS_PER_BAR : t.step;
    // The sounding pattern's length decides the position (it may differ from the shown one
    // while a switch is queued, or in song mode).
    const len = state.song.patterns[track][active]?.length ?? length();
    return s % Math.max(1, len);
  });
  return { step, isPlaying: createSelector(step) };
}
