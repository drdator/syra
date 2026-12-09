/**
 * The parameter registry: every automatable control in the instrument.
 * CONTRACT FILE: do not change without coordinating.
 *
 * Values are plain numbers:
 *   - kind 'knob'   : normalized 0..1 (DSP units map this to physical units internally)
 *   - kind 'switch' : 0 or 1
 *   - kind 'select' : integer index into `options`
 *
 * Tempo and shuffle are song-level properties, not params (they are not automated).
 */
import { CHORD_ARPS, CHORD_ARP_RATES, CHORD_ARP_RATE_DEFAULT, CHORD_MODES, CHORD_RATIOS } from './chords';
import {
  BASS_IDS,
  CHORD_ID,
  DEVICE_IDS,
  DRUM_IDS,
  KIT_A_VOICE_PARAMS,
  KIT_B_VOICE_PARAMS,
  KIT_VOICE_PARAMS,
  KIT_VOICES,
  PAD_IDS,
  PAD_VOICE_PARAMS,
  SAMPLER_ID,
  type BassId,
  type BassSynthParam,
  type ChannelParam,
  type ChordId,
  type ChordSynthParam,
  type DeviceId,
} from './ids';

type VoiceParamIds<K extends string, M extends Record<string, readonly string[]>> = {
  [V in keyof M & string]: `${K}.${V}.${M[V][number]}`;
}[keyof M & string];

export type BassParamId = `${BassId}.${BassSynthParam}`;
/** The synth's controls, and the arpeggiator: how the track plays its chords, not what they sound like. */
export type ChordParamId = `${ChordId}.${ChordSynthParam}` | `${ChordId}.arp` | `${ChordId}.arpRate`;
export type ChannelParamId = `${DeviceId}.${ChannelParam}`;
export type DrumParamId =
  | 'drumA.accent'
  | 'drumB.accent'
  | VoiceParamIds<'drumA', typeof KIT_A_VOICE_PARAMS>
  | VoiceParamIds<'drumB', typeof KIT_B_VOICE_PARAMS>
  | 'sampler.accent'
  | VoiceParamIds<'sampler', typeof PAD_VOICE_PARAMS>;
export type DelayParamId = 'delay.steps' | 'delay.triplet' | 'delay.feedback' | 'delay.pan' | 'delay.level';
export type ReverbParamId = 'reverb.size' | 'reverb.decay' | 'reverb.damp' | 'reverb.level';
export type DistParamId = 'dist.amount' | 'dist.shape';
export type CompParamId = 'comp.target' | 'comp.ratio' | 'comp.threshold';
export type PcfParamId = 'pcf.target' | 'pcf.mode' | 'pcf.freq' | 'pcf.q' | 'pcf.amount' | 'pcf.decay';
export type MasterParamId = 'master.level';
export type DuckParamId = 'duck.source' | 'duck.amount' | 'duck.release' | 'duck.shape';

export type ParamId =
  | BassParamId
  | ChordParamId
  | ChannelParamId
  | DrumParamId
  | DelayParamId
  | ReverbParamId
  | DistParamId
  | CompParamId
  | PcfParamId
  | DuckParamId
  | MasterParamId;

export type ParamKind = 'knob' | 'switch' | 'select';

export interface ParamSpec {
  id: ParamId;
  /** Short panel label, e.g. "Cutoff". */
  label: string;
  kind: ParamKind;
  /** Default value (see value conventions above). */
  def: number;
  /** For 'select': the choices; value is the index. */
  options?: readonly string[];
  /** UI hint: knob has a meaningful center (pan, tune). */
  bipolar?: boolean;
}

/** `comp.target` options. Index 0 = off, 1 = master bus, 2.. = DEVICE_IDS order. */
export const COMP_TARGETS = ['off', 'master', ...DEVICE_IDS] as const;
/** `pcf.target` options. Index 0 = off, 1.. = DEVICE_IDS order. */
export const PCF_TARGETS = ['off', ...DEVICE_IDS] as const;
export const PCF_MODES = ['lp', 'bp'] as const;
/**
 * `duck.source` options: what sets off the duck of every channel that has its Duck knob up.
 * 'beat' = every quarter note of the transport; a drum machine = every hit of its bass drum.
 */
export const DUCK_SOURCES = ['beat', 'drumA', 'drumB'] as const;
export const BASS_WAVES = ['saw', 'square'] as const;
/**
 * `chord.ratio` options: CHORD_RATIOS as text. They are what the control reads in FM mode; in
 * another mode its positions read as that mode's options (CHORD_MODES).
 */
export const CHORD_RATIO_OPTIONS = CHORD_RATIOS.map(String);
/** `chord.mode` options: the names of CHORD_MODES. */
export const CHORD_MODE_OPTIONS = CHORD_MODES.map((m) => m.name);
/** `delay.steps` options: value index i means a delay of (i + 1) steps. */
export const DELAY_STEP_OPTIONS = Array.from({ length: 16 }, (_, i) => String(i + 1));

const LABELS: Record<string, string> = {
  wave: 'Wave',
  tune: 'Tune',
  cutoff: 'Cutoff',
  reso: 'Reso',
  envmod: 'Env Mod',
  decay: 'Decay',
  accent: 'Accent',
  slide: 'Slide',
  level: 'Level',
  pan: 'Pan',
  delaySend: 'Delay',
  reverbSend: 'Reverb',
  size: 'Size',
  damp: 'Damp',
  dist: 'Dist',
  mute: 'Mute',
  solo: 'Solo',
  duck: 'Duck',
  filter: 'Filter',
  tone: 'Tone',
  snappy: 'Snappy',
  attack: 'Attack',
  steps: 'Steps',
  triplet: 'Triplet',
  feedback: 'Feedback',
  amount: 'Amount',
  shape: 'Shape',
  target: 'Target',
  source: 'Trigger',
  ratio: 'Ratio',
  threshold: 'Thresh',
  mode: 'Mode',
  freq: 'Freq',
  q: 'Q',
  fm: 'FM',
  release: 'Release',
  detune: 'Detune',
  arp: 'Arp',
  arpRate: 'Arp Rate',
  start: 'Start',
};

const KNOB_DEFAULTS: Record<string, number> = {
  tune: 0.5,
  cutoff: 0.4,
  reso: 0.6,
  envmod: 0.5,
  decay: 0.4,
  accent: 0.6,
  // Centre = the classic fixed slide time, so songs saved before the knob existed sound the same.
  slide: 0.5,
  level: 0.75,
  pan: 0.5,
  delaySend: 0,
  reverbSend: 0,
  duck: 0,
  tone: 0.5,
  snappy: 0.5,
  attack: 0.5,
};

/**
 * Voice knobs whose default is not the one of their name. These were added to voices that had a
 * fixed sound, which is what they give at this value: songs saved before then sound the same.
 * (The other knobs added that way have it at their name's default.)
 */
const VOICE_KNOB_DEFAULTS: Record<string, number> = {
  'cp.decay': 0.7,
  'cr.decay': 0.75,
  'rd.decay': 0.75,
};

function buildParams(): ParamSpec[] {
  const list: ParamSpec[] = [];
  const add = (id: string, kind: ParamKind, def: number, extra: Partial<ParamSpec> = {}) => {
    const name = id.slice(id.lastIndexOf('.') + 1);
    list.push({ id: id as ParamId, label: LABELS[name] ?? name, kind, def, ...extra });
  };
  const knob = (id: string, def?: number, extra: Partial<ParamSpec> = {}) => {
    const name = id.slice(id.lastIndexOf('.') + 1);
    add(id, 'knob', def ?? KNOB_DEFAULTS[name] ?? 0.5, extra);
  };

  for (const b of BASS_IDS) {
    add(`${b}.wave`, 'select', 0, { options: BASS_WAVES });
    knob(`${b}.tune`, 0.5, { bipolar: true });
    knob(`${b}.cutoff`);
    knob(`${b}.reso`);
    knob(`${b}.envmod`);
    // 0.5 s, the default from before the knob's range was widened (see SONG_VERSION 2).
    knob(`${b}.decay`, 0.7);
    knob(`${b}.accent`);
    knob(`${b}.slide`);
  }

  for (const d of DRUM_IDS) {
    // The sampler's own controls come after the chord synth's: it was added later.
    if (d === SAMPLER_ID) continue;
    knob(`${d}.accent`);
    const voiceParams = KIT_VOICE_PARAMS[d] as Record<string, readonly string[]>;
    for (const v of KIT_VOICES[d]) {
      for (const p of voiceParams[v]) {
        knob(`${d}.${v}.${p}`, p === 'level' ? 0.8 : VOICE_KNOB_DEFAULTS[`${v}.${p}`]);
      }
    }
  }

  // The chord synth. Added after the registry's first version, like everything below that names
  // it: the dense index is not saved, so the position in the list is free.
  add(`${CHORD_ID}.ratio`, 'select', 1, { options: CHORD_RATIO_OPTIONS });
  // A push of about one radian: a clear second harmonic over a solid fundamental. (At 1:1 the
  // fundamental all but disappears near 1.84 radians, which is where the knob's centre is.)
  knob(`${CHORD_ID}.fm`, 0.35);
  knob(`${CHORD_ID}.decay`, 0.45);
  knob(`${CHORD_ID}.attack`, 0.1);
  knob(`${CHORD_ID}.release`, 0.45);
  knob(`${CHORD_ID}.detune`, 0.3);
  knob(`${CHORD_ID}.accent`);
  // FM first: it is what a song from before the choice existed was made with.
  add(`${CHORD_ID}.mode`, 'select', 0, { options: CHORD_MODE_OPTIONS });
  // Off first: it is what a song from before the arpeggiator existed was made with.
  add(`${CHORD_ID}.arp`, 'select', 0, { options: CHORD_ARPS });
  // 1/16, a note a step: what a song from before there were rates was made with.
  add(`${CHORD_ID}.arpRate`, 'select', CHORD_ARP_RATE_DEFAULT, { options: CHORD_ARP_RATES });

  // The sampler: the accent of the machine, then the knobs of each pad. At these values a pad
  // plays its recording as it is: all of it, at its own pitch.
  knob(`${SAMPLER_ID}.accent`);
  for (const pad of PAD_IDS) {
    knob(`${SAMPLER_ID}.${pad}.level`, 0.8);
    knob(`${SAMPLER_ID}.${pad}.tune`, 0.5, { bipolar: true });
    knob(`${SAMPLER_ID}.${pad}.start`, 0);
    knob(`${SAMPLER_ID}.${pad}.decay`, 1);
  }

  for (const d of DEVICE_IDS) {
    knob(`${d}.level`);
    knob(`${d}.pan`, 0.5, { bipolar: true });
    knob(`${d}.delaySend`);
    knob(`${d}.reverbSend`);
    add(`${d}.dist`, 'switch', 0);
    add(`${d}.mute`, 'switch', 0);
    add(`${d}.solo`, 'switch', 0);
    // How far the channel dips on every beat (a fake side chain). 0 = not at all, so songs from
    // before the knob existed sound the same.
    knob(`${d}.duck`);
    // The channel's filter: a low-pass to the left, a high-pass to the right, and off in the
    // middle, so songs from before the knob existed sound the same.
    knob(`${d}.filter`, 0.5, { bipolar: true });
  }

  add('delay.steps', 'select', 2, { options: DELAY_STEP_OPTIONS });
  add('delay.triplet', 'switch', 0);
  knob('delay.feedback', 0.4);
  knob('delay.pan', 0.5, { bipolar: true });
  knob('delay.level', 0.7);

  knob('reverb.size', 0.5);
  knob('reverb.decay', 0.4);
  knob('reverb.damp', 0.5);
  knob('reverb.level', 0.7);

  knob('dist.amount', 0.5);
  knob('dist.shape', 0.5);

  add('comp.target', 'select', 0, { options: COMP_TARGETS });
  knob('comp.ratio', 0.5);
  knob('comp.threshold', 0.5);

  add('pcf.target', 'select', 0, { options: PCF_TARGETS });
  add('pcf.mode', 'select', 0, { options: PCF_MODES });
  knob('pcf.freq', 0.5);
  knob('pcf.q', 0.5);
  knob('pcf.amount', 0.6);
  knob('pcf.decay', 0.4);

  // The beat first: it is what a song from before the choice existed was made with.
  add('duck.source', 'select', 0, { options: DUCK_SOURCES });
  // How much of every channel's Duck knob is used: all of it by default, so nothing changes until
  // it is turned down; at 0 nothing ducks.
  knob('duck.amount', 1);
  // How long the duck takes to come back up, as a part of the beat (centre: 0.7 of a beat), and the
  // curve it comes back along (centre: a smoothstep). The centres are how it worked before the knobs.
  knob('duck.release', 0.5);
  knob('duck.shape', 0.5, { bipolar: true });

  knob('master.level', 0.75);

  return list;
}

/** All parameters in canonical order. The index in this list is the param's dense numeric index. */
export const PARAMS: readonly ParamSpec[] = buildParams();
export const PARAM_IDS: readonly ParamId[] = PARAMS.map((p) => p.id);
export const PARAM_COUNT = PARAMS.length;

const SPEC_BY_ID = new Map<string, ParamSpec>(PARAMS.map((p) => [p.id, p]));
const INDEX_BY_ID = new Map<string, number>(PARAMS.map((p, i) => [p.id, i]));

export function isParamId(id: string): id is ParamId {
  return SPEC_BY_ID.has(id);
}

export function paramSpec(id: ParamId): ParamSpec {
  const spec = SPEC_BY_ID.get(id);
  if (!spec) throw new Error(`Unknown param: ${id}`);
  return spec;
}

/** Dense index of a param in PARAMS (stable within a build; never persist it, persist the id). */
export function paramIndex(id: ParamId): number {
  const i = INDEX_BY_ID.get(id);
  if (i === undefined) throw new Error(`Unknown param: ${id}`);
  return i;
}

/** Largest legal value for a param (1 for knobs and switches, options.length - 1 for selects). */
export function paramMax(spec: ParamSpec): number {
  return spec.kind === 'select' ? (spec.options?.length ?? 1) - 1 : 1;
}

/** Clamp (and, for switches/selects, round) a value into the param's legal range. */
export function clampParam(id: ParamId, value: number): number {
  const spec = paramSpec(id);
  if (!Number.isFinite(value)) return spec.def;
  const max = paramMax(spec);
  const v = spec.kind === 'knob' ? value : Math.round(value);
  return v < 0 ? 0 : v > max ? max : v;
}

/** A complete params record at default values. */
export function defaultParams(): Record<ParamId, number> {
  const out = {} as Record<ParamId, number>;
  for (const p of PARAMS) out[p.id] = p.def;
  return out;
}
