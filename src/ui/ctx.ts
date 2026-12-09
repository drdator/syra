import { createContext, createMemo, createSelector, useContext } from 'solid-js';
import type { AppStore } from '../app/types';
import { STEPS_PER_BAR, type DeviceId, type TrackId } from '../model/ids';
import type { ParamId } from '../model/params';
import { formatParam, paramLabel, paramName } from './format';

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
  sampler: 'Sampler',
};

/**
 * Colour is light: only things that are on are coloured. The first four instruments take the
 * classic drum-machine key colourway (red, orange, yellow, cream), in rack order, and the chord
 * synth the green that follows them, and the sampler a pink; processing (filter, effects) is the one cool hue, and the
 * master is plain legend white.
 */
export const TRACK_HUES: Record<TrackId | 'fx' | 'master', string> = {
  bass1: '#ff5a47',
  bass2: '#ff9838',
  drumA: '#f7d046',
  drumB: '#f1ead9',
  chord: '#7fdb8f',
  sampler: '#ee8fc6',
  pcf: '#8ab4f0',
  fx: '#8ab4f0',
  master: '#f1ead9',
};

/**
 * What controls are called and read right now. Nearly all never change; the chord synth's
 * selector and brightness knob are named, and read, after what they do in its mode. Reading
 * through here (in JSX or a memo) follows the mode.
 */
export function useParamText() {
  const { state } = useStore();
  const mode = (id: ParamId) => (id === 'chord.ratio' || id === 'chord.fm' ? state.live['chord.mode'] : 0);
  return {
    /** Short panel label, e.g. "Cutoff". */
    label: (id: ParamId) => paramLabel(id, mode(id)),
    /** Full name, e.g. "Chords Cutoff". */
    name: (id: ParamId) => paramName(id, mode(id)),
    /** Readout of a value, e.g. "Saw". */
    text: (id: ParamId, value: number) => formatParam(id, value, mode(id)),
  };
}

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
