/**
 * Presets: named sounds to start from, for every instrument.
 *
 * Picking one sets the controls that make the instrument's sound: the knobs of a bass (all but
 * Tune, which is the pitch the song is in), every voice of a drum kit and its Accent, the mode
 * and the seven controls of the chord synth. It leaves the channel strip alone: where an
 * instrument sits in the mix belongs to the song.
 *
 * A song does not remember a preset, only the values it set, so these lists may change freely
 * (unlike the lists that are saved by index, such as CHORD_RATIOS). The first preset of every
 * instrument is what an empty song starts with.
 */
import { CHORD_MODES, CHORD_MODE_ANALOG, CHORD_MODE_FM, CHORD_RATIOS, CHORD_WAVES } from './chords';
import { KIT_VOICE_PARAMS, KIT_VOICES, type DeviceId, type DrumId } from './ids';
import { BASS_WAVES, paramSpec, type DrumParamId, type ParamId } from './params';

export interface Preset {
  name: string;
  /** The heading it is listed under, where an instrument's presets come in groups. */
  group?: string;
  /**
   * What it sets: controls by their name within the instrument ('cutoff', 'bd.decay'), each with
   * its value. Every preset of an instrument sets the same controls.
   */
  values: Readonly<Record<string, number>>;
}

// ------------------------------------------------------------------------------------------
// The basses (one list for both)
// ------------------------------------------------------------------------------------------

function bass(
  name: string,
  wave: (typeof BASS_WAVES)[number],
  cutoff: number,
  reso: number,
  envmod: number,
  decay: number,
  accent: number,
  slide = 0.5,
): Preset {
  return { name, values: { wave: BASS_WAVES.indexOf(wave), cutoff, reso, envmod, decay, accent, slide } };
}

const BASS_PRESETS: readonly Preset[] = [
  //                 wave     cutoff reso  envmod decay accent slide
  // The registry defaults: a saw, half open, with a clear resonance.
  bass('Classic', 'saw', 0.4, 0.6, 0.5, 0.7, 0.6),
  // The riff of Night Shift: closed further and more resonant, with accents that bite.
  bass('Acid', 'saw', 0.3, 0.72, 0.45, 0.69, 0.8),
  // The licks of Blue Hour: open, very resonant, a short deep sweep on every note.
  bass('Squelch', 'saw', 0.55, 0.78, 0.6, 0.45, 0.75),
  // The lead of Voltage: everything up. It wants the distortion.
  bass('Scream', 'saw', 0.58, 0.8, 0.68, 0.66, 0.85),
  // The counter-line of Night Shift: a square, mild.
  bass('Hollow', 'square', 0.32, 0.5, 0.35, 0.65, 0.55),
  // The sequenced bass of Low Orbit: a square with a short, plucked sweep.
  bass('Electro', 'square', 0.4, 0.4, 0.45, 0.35, 0.6),
  // The walking bass of Blue Hour: a square all but closed, round and low, with a longer slide.
  bass('Round', 'square', 0.08, 0.25, 0.22, 0.55, 0.45, 0.55),
  // The rolling bass of Voltage: low and short, out of the way of the kick.
  bass('Roll', 'square', 0.24, 0.3, 0.3, 0.4, 0.5),

  // Three with no resonance at all. Without it the filter is far darker at the same Cutoff (the
  // knob sets where the resonance would ring, well above where the lows start to roll off), so
  // these have it high.
  // A mellow saw with a soft edge on the strike.
  bass('Warm', 'saw', 0.85, 0, 0.3, 0.5, 0.5),
  // A saw struck bright that closes inside the note: a plucked bass, with no squelch.
  bass('Pluck', 'saw', 0.6, 0, 1, 0.3, 0.5),
  // A square with nothing moving: the fundamental and little else.
  bass('Sub', 'square', 0.4, 0, 0, 0.5, 0.4),
];

// ------------------------------------------------------------------------------------------
// The drum kits
// ------------------------------------------------------------------------------------------

/** A control of a kit by its name within it: 'accent', 'bd.decay', ... */
type KitKey<D extends DrumId> = DrumParamId extends infer Id ? (Id extends `${D}.${infer K}` ? K : never) : never;

/** A kit as the registry has it, with `changes` on top: a preset says only what it moves. */
function kit<D extends DrumId>(device: D, name: string, changes: Partial<Record<KitKey<D>, number>>): Preset {
  const values: Record<string, number> = { accent: paramSpec(`${device}.accent`).def };
  const voiceParams = KIT_VOICE_PARAMS[device] as Record<string, readonly string[]>;
  for (const v of KIT_VOICES[device]) {
    for (const p of voiceParams[v]) values[`${v}.${p}`] = paramSpec(`${device}.${v}.${p}` as ParamId).def;
  }
  return { name, values: { ...values, ...changes } };
}

const KIT_A_PRESETS: readonly Preset[] = [
  // The registry defaults.
  kit('drumA', 'Classic', {}),
  // The beat of Night Shift: a long, round kick up front, hats and percussion set back.
  kit('drumA', 'House', {
    'bd.level': 0.95, 'bd.tone': 0.45, 'bd.decay': 0.65, 'cp.level': 0.7, 'oh.level': 0.6, 'ch.level': 0.55,
    'rs.level': 0.55, 'cb.level': 0.45,
  }),
  // The beat of Low Orbit: kick and snare forward, a snappier snare, loud hats.
  kit('drumA', 'Electro', {
    'bd.level': 0.95, 'bd.tone': 0.4, 'bd.decay': 0.6, 'sd.level': 0.85, 'sd.snappy': 0.6, 'cp.level': 0.7,
    'ch.level': 0.85, 'oh.level': 0.7, 'cb.level': 0.5, 'lt.level': 0.7, 'mt.level': 0.7, 'ht.level': 0.7,
  }),
  // A kick that rings for well over a second with little click: the long low drum of this kit.
  kit('drumA', 'Boom', {
    'bd.level': 0.95, 'bd.tone': 0.3, 'bd.decay': 0.8, 'sd.level': 0.75, 'sd.tone': 0.4, 'cp.level': 0.7,
    'oh.level': 0.65, 'ch.level': 0.6, 'lt.tune': 0.35, 'mt.tune': 0.4, 'ht.tune': 0.45,
  }),
  // Everything short: a kick that is mostly click, a dry snare, hats and cymbal cut off early.
  kit('drumA', 'Tight', {
    'bd.tone': 0.65, 'bd.decay': 0.15, 'sd.tone': 0.6, 'sd.snappy': 0.35, 'oh.decay': 0.2, 'oh.level': 0.7,
    'cy.decay': 0.2, 'ch.level': 0.7, accent: 0.7,
  }),
];

const KIT_B_PRESETS: readonly Preset[] = [
  // The registry defaults.
  kit('drumB', 'Classic', {}),
  // The beat of Voltage: a loud kick with a hard click, short hats, a snappy snare.
  kit('drumB', 'Techno', {
    'bd.level': 1, 'bd.tune': 0.45, 'bd.attack': 0.7, 'bd.decay': 0.5, 'cp.level': 0.65, 'oh.level': 0.55,
    'oh.decay': 0.45, 'ch.level': 0.5, 'ch.decay': 0.3, 'rd.level': 0.4, 'cr.level': 0.55, 'sd.level': 0.7,
    'sd.snappy': 0.6,
  }),
  // The beat of Blue Hour: a lower, softer, longer kick, and cymbals that keep their distance.
  kit('drumB', 'Deep', {
    'bd.level': 0.95, 'bd.tune': 0.4, 'bd.attack': 0.4, 'bd.decay': 0.6, 'cp.level': 0.7, 'oh.level': 0.5,
    'rd.level': 0.32, 'cr.level': 0.5, 'sd.level': 0.55,
  }),
  // What Night Shift lays over the other kit's kick: short hats, a quiet ride, a snappy snare.
  kit('drumB', 'Crisp', {
    'ch.level': 0.65, 'ch.decay': 0.3, 'oh.level': 0.6, 'oh.decay': 0.35, 'rd.level': 0.45, 'sd.level': 0.7,
    'sd.snappy': 0.65, 'cr.level': 0.6,
  }),
  // A short kick tuned up with all of its click, a bright loud snare, accents that hit harder.
  kit('drumB', 'Hard', {
    'bd.level': 1, 'bd.tune': 0.6, 'bd.attack': 0.9, 'bd.decay': 0.35, 'sd.tune': 0.55, 'sd.tone': 0.65,
    'sd.snappy': 0.7, 'ch.decay': 0.25, 'oh.decay': 0.35, 'lt.decay': 0.3, 'mt.decay': 0.3, 'ht.decay': 0.3,
    accent: 0.75,
  }),
];

// ------------------------------------------------------------------------------------------
// The chord synth
// ------------------------------------------------------------------------------------------

function fm(
  name: string,
  ratio: (typeof CHORD_RATIOS)[number],
  index: number,
  decay: number,
  attack: number,
  release: number,
  detune: number,
  accent = 0.6,
): Preset {
  return {
    name,
    group: CHORD_MODES[CHORD_MODE_FM].name,
    values: { mode: CHORD_MODE_FM, ratio: CHORD_RATIOS.indexOf(ratio), fm: index, decay, attack, release, detune, accent },
  };
}

function va(
  name: string,
  wave: (typeof CHORD_WAVES)[number],
  cutoff: number,
  decay: number,
  attack: number,
  release: number,
  detune: number,
  accent = 0.6,
): Preset {
  return {
    name,
    group: CHORD_MODES[CHORD_MODE_ANALOG].name,
    values: { mode: CHORD_MODE_ANALOG, ratio: CHORD_WAVES.indexOf(wave), fm: cutoff, decay, attack, release, detune, accent },
  };
}

const CHORD_PRESETS: readonly Preset[] = [
  //            ratio  FM    decay attack release detune accent
  // A clear second harmonic at the strike, a near sine after: the registry defaults.
  fm('E-Piano', 1, 0.35, 0.45, 0.1, 0.45, 0.3),
  // The modulator between two harmonics: partials that fit no scale, ringing out long.
  fm('Bell', 3.5, 0.5, 0.75, 0, 0.8, 0.15),
  // Partials far apart (1, 4, 6, 9 ...), a short bright strike.
  fm('Glass', 5, 0.4, 0.55, 0, 0.65, 0.4),
  // The odd harmonics only, and slow to mellow: a reed.
  fm('Hollow', 2, 0.45, 0.8, 0.15, 0.4, 0.3),
  // A little push at 3 gives the octaves above (1, 2, 4), and it stays: drawbars.
  fm('Organ', 3, 0.3, 1, 0.05, 0.15, 0.2),
  // The modulator an octave under the note: full and low.
  fm('Deep', 0.5, 0.45, 0.5, 0.1, 0.5, 0.35),
  // Bright for a twentieth of a second, then almost a sine.
  fm('Pluck', 3, 0.55, 0.15, 0, 0.35, 0.25),
  // A hard, short buzz that lets go at once.
  fm('Stab', 1, 0.6, 0.25, 0, 0.3, 0.5, 0.7),
  // Slow in, slow out, wide, and bright for seconds.
  fm('Pad', 1, 0.5, 0.95, 0.75, 0.75, 0.7),
  // The highest ratio: a clang.
  fm('Metal', 7, 0.5, 0.4, 0, 0.5, 0.1),

  //            wave     cutoff decay attack release detune accent
  // Two saws, the filter snapping shut in a tenth of a second.
  va('Stab', 'Saw', 0.45, 0.3, 0, 0.3, 0.5, 0.7),
  // Darker and shorter, with a square in it: made for the delay.
  va('Dub', 'Mix', 0.38, 0.2, 0.05, 0.4, 0.25),
  // The upper octave makes the strike; little is left once the filter has closed.
  va('Pluck', 'Octave', 0.35, 0.25, 0, 0.35, 0.2),
  // Narrow pulses, short and dry.
  va('Clav', 'Pulse', 0.55, 0.2, 0, 0.2, 0.1),
  // A soft start and a filter that takes half a second to close.
  va('Brass', 'Saw', 0.5, 0.6, 0.45, 0.35, 0.3),
  // Bright saws far apart, slow in and out.
  va('Strings', 'Saw', 0.72, 0.9, 0.8, 0.72, 0.85),
  // Pulses whose widths drift: it moves while it is held.
  va('Pad', 'PWM', 0.55, 0.95, 0.75, 0.75, 0.6),
  // Squares: the odd harmonics only.
  va('Hollow', 'Square', 0.5, 0.5, 0.1, 0.4, 0.4),
  // A square an octave under the saws.
  va('Deep', 'Sub', 0.4, 0.45, 0.1, 0.45, 0.3),
  // Fifths on every note, detuned all the way.
  va('Rave', 'Fifth', 0.62, 0.4, 0, 0.3, 1, 0.7),
];

// ------------------------------------------------------------------------------------------

/** The presets of every instrument. The two basses share a list; each kit has its own. */
export const PRESETS: Readonly<Record<DeviceId, readonly Preset[]>> = {
  bass1: BASS_PRESETS,
  bass2: BASS_PRESETS,
  drumA: KIT_A_PRESETS,
  drumB: KIT_B_PRESETS,
  chord: CHORD_PRESETS,
  // The sound of the sampler is its recordings: there is nothing for a preset to set.
  sampler: [],
};

/** The values a preset gives the controls of `device`. */
export function presetParams(device: DeviceId, preset: Preset): Partial<Record<ParamId, number>> {
  const out: Partial<Record<ParamId, number>> = {};
  for (const [key, value] of Object.entries(preset.values)) out[`${device}.${key}` as ParamId] = value;
  return out;
}

/**
 * The preset whose values the controls of `device` have exactly (its index in PRESETS[device]),
 * or -1 when they have been turned since.
 */
export function matchPreset(device: DeviceId, params: Readonly<Partial<Record<ParamId, number>>>): number {
  return PRESETS[device].findIndex((p) => Object.entries(p.values).every(([key, value]) => params[`${device}.${key}` as ParamId] === value));
}

/**
 * The presets of `device` for a menu, each with its index in PRESETS[device]: in groups where
 * they have them (the chord synth's, by mode), else one group without a label.
 */
export function presetGroups(device: DeviceId): { label: string | null; presets: { index: number; name: string }[] }[] {
  const groups: { label: string | null; presets: { index: number; name: string }[] }[] = [];
  PRESETS[device].forEach((p, index) => {
    const label = p.group ?? null;
    let group = groups.find((g) => g.label === label);
    if (!group) groups.push((group = { label, presets: [] }));
    group.presets.push({ index, name: p.name });
  });
  return groups;
}
