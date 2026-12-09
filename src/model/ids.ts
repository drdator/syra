/**
 * Identifiers and fixed dimensions shared by every layer (model, DSP, engine, UI).
 * CONTRACT FILE: do not change without coordinating; every other module depends on it.
 */

/** Steps are 16th notes. A bar is always 16 steps. */
export const STEPS_PER_BAR = 16;
/** Every pattern stores exactly this many steps; `length` says how many are played. */
export const MAX_STEPS = 16;
export const BANK_COUNT = 4;
export const PATTERNS_PER_BANK = 8;
/** Patterns per track. Index = bank * PATTERNS_PER_BANK + slot. */
export const PATTERN_COUNT = BANK_COUNT * PATTERNS_PER_BANK;
export const BANK_NAMES = ['A', 'B', 'C', 'D'] as const;

export const MIN_TEMPO = 40;
export const MAX_TEMPO = 250;
export const MAX_SONG_BARS = 512;
/** Sections an arrangement may be cut into (see Section), and the length of a section's name. */
export const MAX_SECTIONS = 128;
export const MAX_SECTION_NAME = 40;
/** Most points the tempo track keeps. */
export const MAX_TEMPO_POINTS = 4096;

export const BASS_IDS = ['bass1', 'bass2'] as const;
/** The sampler: eight pads, each with one short recording. It is played like a drum machine. */
export const SAMPLER_ID = 'sampler';
/**
 * What is played from a grid of hits: the two drum machines, then the sampler, whose voices are
 * its pads.
 */
export const DRUM_IDS = ['drumA', 'drumB', SAMPLER_ID] as const;
/** The chord synth: one polyphonic instrument whose steps are chords. */
export const CHORD_ID = 'chord';
/**
 * Sound-producing devices. Each has a mixer channel. Order is canonical everywhere, and saved:
 * comp.target / pcf.target values count along it. Only ever add at the end.
 */
export const DEVICE_IDS = ['bass1', 'bass2', 'drumA', 'drumB', 'chord', 'sampler'] as const;
/**
 * Everything that owns patterns: the devices plus the pattern-controlled filter. Share links
 * list their tracks in this order. Only ever add at the end.
 */
export const TRACK_IDS = ['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord', 'sampler'] as const;

export type BassId = (typeof BASS_IDS)[number];
export type DrumId = (typeof DRUM_IDS)[number];
export type ChordId = typeof CHORD_ID;
export type SamplerId = typeof SAMPLER_ID;
export type DeviceId = (typeof DEVICE_IDS)[number];
export type TrackId = (typeof TRACK_IDS)[number];

/**
 * Drum voices. A drum pattern's `rows[i]` and `DrumKitDsp.trigger(i, ...)` use the index
 * into these arrays.
 *
 * Kit A is an analog-style kit (808 family of sounds), Kit B a punchier kit (909 family).
 */
export const KIT_A_VOICES = ['bd', 'sd', 'lt', 'mt', 'ht', 'rs', 'cp', 'cb', 'cy', 'oh', 'ch'] as const;
export const KIT_B_VOICES = ['bd', 'sd', 'lt', 'mt', 'ht', 'rs', 'cp', 'cr', 'rd', 'oh', 'ch'] as const;
/** The pads of the sampler: its voices. `song.samples[i]` is the recording of pad i. */
export const PAD_IDS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'] as const;
export const PAD_COUNT = PAD_IDS.length;

export type KitAVoice = (typeof KIT_A_VOICES)[number];
export type KitBVoice = (typeof KIT_B_VOICES)[number];
export type PadId = (typeof PAD_IDS)[number];

export const KIT_VOICES = {
  drumA: KIT_A_VOICES,
  drumB: KIT_B_VOICES,
  sampler: PAD_IDS,
} as const satisfies Record<DrumId, readonly string[]>;

/** Human-readable voice names for the UI. */
export const VOICE_LABELS: Record<KitAVoice | KitBVoice | PadId, string> = {
  p1: 'Pad 1',
  p2: 'Pad 2',
  p3: 'Pad 3',
  p4: 'Pad 4',
  p5: 'Pad 5',
  p6: 'Pad 6',
  p7: 'Pad 7',
  p8: 'Pad 8',
  bd: 'Bass Drum',
  sd: 'Snare',
  lt: 'Low Tom',
  mt: 'Mid Tom',
  ht: 'High Tom',
  rs: 'Rim Shot',
  cp: 'Clap',
  cb: 'Cowbell',
  cy: 'Cymbal',
  cr: 'Crash',
  rd: 'Ride',
  oh: 'Open Hat',
  ch: 'Closed Hat',
};

/** Per-voice knobs (normalized 0..1). Every voice has `level`. */
export const KIT_A_VOICE_PARAMS = {
  bd: ['level', 'tune', 'tone', 'decay'],
  sd: ['level', 'tune', 'tone', 'snappy'],
  lt: ['level', 'tune', 'decay'],
  mt: ['level', 'tune', 'decay'],
  ht: ['level', 'tune', 'decay'],
  rs: ['level'],
  cp: ['level', 'tone', 'decay'],
  cb: ['level', 'tune', 'decay'],
  cy: ['level', 'tone', 'decay'],
  oh: ['level', 'decay'],
  ch: ['level', 'decay'],
} as const satisfies Record<KitAVoice, readonly string[]>;

export const KIT_B_VOICE_PARAMS = {
  bd: ['level', 'tune', 'attack', 'decay'],
  sd: ['level', 'tune', 'tone', 'snappy'],
  lt: ['level', 'tune', 'decay'],
  mt: ['level', 'tune', 'decay'],
  ht: ['level', 'tune', 'decay'],
  rs: ['level'],
  cp: ['level', 'tone', 'decay'],
  cr: ['level', 'tune', 'decay'],
  rd: ['level', 'tune', 'decay'],
  oh: ['level', 'decay'],
  ch: ['level', 'decay'],
} as const satisfies Record<KitBVoice, readonly string[]>;

/**
 * The knobs of a pad. `tune`: an octave down to an octave up, the recording's own pitch in the
 * middle. `start`: where in the recording a hit starts. `decay`: how fast it fades out; all the
 * way up it plays to its end as it is.
 */
const PAD_KNOBS = ['level', 'tune', 'start', 'decay'] as const;
export const PAD_VOICE_PARAMS = {
  p1: PAD_KNOBS,
  p2: PAD_KNOBS,
  p3: PAD_KNOBS,
  p4: PAD_KNOBS,
  p5: PAD_KNOBS,
  p6: PAD_KNOBS,
  p7: PAD_KNOBS,
  p8: PAD_KNOBS,
} as const satisfies Record<PadId, readonly string[]>;

export const KIT_VOICE_PARAMS = {
  drumA: KIT_A_VOICE_PARAMS,
  drumB: KIT_B_VOICE_PARAMS,
  sampler: PAD_VOICE_PARAMS,
} as const;

/** Bass synth knobs (normalized), in panel order. */
export const BASS_SYNTH_PARAMS = ['wave', 'tune', 'cutoff', 'reso', 'envmod', 'decay', 'accent', 'slide'] as const;
export type BassSynthParam = (typeof BASS_SYNTH_PARAMS)[number];

/**
 * Chord synth controls. `ratio` is a select (the FM ratios, or the waves of analog mode: see
 * CHORD_MODES in chords.ts), then come six knobs, in panel order; `mode` is the select that
 * chooses how the synth makes its sound.
 */
export const CHORD_SYNTH_PARAMS = ['ratio', 'fm', 'decay', 'attack', 'release', 'detune', 'accent', 'mode'] as const;
export type ChordSynthParam = (typeof CHORD_SYNTH_PARAMS)[number];

/** Mixer channel controls every device has. */
export const CHANNEL_PARAMS = ['level', 'pan', 'delaySend', 'reverbSend', 'dist', 'mute', 'solo', 'duck', 'filter'] as const;
export type ChannelParam = (typeof CHANNEL_PARAMS)[number];

/**
 * MIDI note of a bass step with note = 0 and oct = 0 (C2, 65.41 Hz).
 * midi = BASS_BASE_NOTE + step.note + 12 * step.oct, so the range is 24..60.
 */
export const BASS_BASE_NOTE = 36;

/**
 * MIDI note of a chord step's root with note = 0 and oct = 0 (C3, 130.81 Hz).
 * root = CHORD_BASE_NOTE + step.note + 12 * step.oct, so roots span 36..72.
 */
export const CHORD_BASE_NOTE = 48;

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B', 'C'] as const;

export function patternName(index: number): string {
  return `${BANK_NAMES[Math.floor(index / PATTERNS_PER_BANK)]}${(index % PATTERNS_PER_BANK) + 1}`;
}
