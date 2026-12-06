/**
 * "Low Orbit": electro, 126 BPM, C minor, 36 bars.
 *
 *   Kit A (808) plays a broken beat: kick on 1, the "a" of 1, the "and" of 2 and the "and" of 3,
 *   snare and clap on two and four, sixteenth hats, cowbell. Kit B (909) adds rim, a second
 *   snare and crashes.
 *   bass1 (square, a little dirt) is the sequenced bass: octave jumps on sixteenths.
 *   bass2 (saw, tuned up an octave, with glide) is the lead, and fires "zaps" in the gaps: a
 *   slide from the top of the range to the bottom.
 *   The chord synth holds a pad (Cm7, Cm7, Abmaj7, Bb) that the pattern filter chops into a
 *   sixteenth-note rhythm.
 *
 * Arrangement: intro (0-3, beat and zaps), bass (4-7), pad (8-11), lead (12-19), breakdown
 * (20-23, no beat, the filter lets the pad through whole), full again (24-31), outro (32-35).
 */
import type { Song } from '../types';
import { bar, bassLine, buildDemo, drumBeat, heldChord, pcfTriggers, ramp, set } from './build';

const KIT_A = [
  // A1: the beat.
  drumBeat('drumA', { bd: 'X..x..x...x.....', sd: '....X.......X...', cp: '....x.......x...', ch: 'xxxxxxxxxxxxxx.x', oh: '..............x.' }),
  // A2: its second bar: one more kick, and the cowbell.
  drumBeat('drumA', {
    bd: 'X..x..x...x..x..',
    sd: '....X.......X...',
    cp: '....x.......x...',
    ch: 'xxxxxxxxxxxxxx.x',
    oh: '..............x.',
    cb: '..x..x.x..x..x..',
  }),
  // A3: kick and hats only.
  drumBeat('drumA', { bd: 'X..x..x...x.....', ch: 'xxxxxxxxxxxxxx.x', oh: '..............x.' }),
  // A4: tom fill.
  drumBeat('drumA', {
    bd: 'X..x..x...x.....',
    sd: '....X.......X...',
    cp: '....x.......x...',
    ch: 'xxxxxxxxxx......',
    ht: '..........xx....',
    mt: '............xx..',
    lt: '..............xX',
  }),
  // A5: breakdown: eighth hats and the clap.
  drumBeat('drumA', { ch: 'x.x.x.x.x.x.x.x.', cp: '....x.......x...' }),
  // A6: snare roll back in.
  drumBeat('drumA', { ch: 'x.x.x.x.x.x.x.x.', sd: 'x...x...x.x.xxXX' }),
];

const KIT_B = [
  // A1: rim shots between the kicks.
  drumBeat('drumB', { rs: '...x...x..x...x.' }),
  // A2: with a second snare on the backbeat and a crash on the one.
  drumBeat('drumB', { rs: '...x...x..x...x.', sd: '....x.......x...', cr: 'x...............' }),
  // A3: the same without the crash.
  drumBeat('drumB', { rs: '...x...x..x...x.', sd: '....x.......x...' }),
];

const BASS = [
  // A1: C minor: root and octave, a turn at the end of the bar.
  bassLine('C2^  -  C3  C2  | -  C3  C2  -  | -  C3^  C2  -  | A#1~ C2  D#2 G1'),
  // A2: the same figure on A flat...
  bassLine('G#1^ -  G#2 G#1 | -  G#2 G#1 -  | -  G#2^ G#1 -  | G1~  G#1 C2  D#2'),
  // A3: ...and on B flat, walking up to C.
  bassLine('A#1^ -  A#2 A#1 | -  A#2 A#1 -  | -  A#2^ A#1 -  | D2~  F2  G2  A#2'),
];

const LEAD = [
  // A1, A2: the tune, over the two bars of C minor. (A note that slides into itself is held.)
  bassLine('G3^~ G3~ G3  D#3~ | D#3 -   D3~ D3  | D#3~ D#3~ D#3 C3~ | C3~ C3  -   -'),
  bassLine('G3^~ G3~ G3  D#3~ | D#3 -   F3~ F3  | D3~  D3~  D3  A#2~ | C3~ C3~ C3 -'),
  // A3: over A flat.
  bassLine('C4^~ C4~ C4  G#3~ | G#3 -   G3~ G3  | D#3~ F3~  F3  D#3~ | D#3 -  C3~ C3'),
  // A4: over B flat, climbing back to G.
  bassLine('D3^~ D3  F3~ F3   | A#3~ A#3~ A#3 G3~ | F3~ F3  D3~ D3   | F3~ G3^~ G3~ G3'),
  // A5: a zap at the end of the bar.
  bassLine('-   -   -   -   | -   -   -   -   | -   -   -   -   | C4^~ C2 -   -'),
  // A6: two zaps.
  bassLine('C4^~ C2 -   -   | -   -   -   -   | -   -   C4^~ C2 | -   -   -   -'),
];

// Held for the bar and let go just before the next, so that every bar is struck anew and bright.
const PAD = [heldChord('C3:min7', 15), heldChord('G#2:maj7', 15), heldChord('A#2:maj', 15)];

const PCF = [
  // The rhythm the pad is chopped into.
  pcfTriggers('x.xxx.xxx.xxx.xx'),
  // A sparser one for the second bar of each chord.
  pcfTriggers('x..x..x.x..x..x.'),
];

const FREQ = 'pcf.freq';

export function lowOrbit(): Song {
  return buildDemo({
    name: 'Low Orbit (demo)',
    tempo: 126,
    shuffle: 0,
    params: {
      'drumA.level': 0.8, 'drumA.bd.level': 0.95, 'drumA.bd.tone': 0.4, 'drumA.bd.decay': 0.6, 'drumA.sd.level': 0.85,
      'drumA.sd.snappy': 0.6, 'drumA.cp.level': 0.7, 'drumA.ch.level': 0.85, 'drumA.oh.level': 0.7, 'drumA.oh.decay': 0.4,
      'drumA.cb.level': 0.5, 'drumA.lt.level': 0.7, 'drumA.mt.level': 0.7, 'drumA.ht.level': 0.7, 'drumA.reverbSend': 0.14,
      'drumB.level': 0.75, 'drumB.pan': 0.42, 'drumB.rs.level': 0.75, 'drumB.sd.level': 0.7, 'drumB.sd.tune': 0.55,
      'drumB.cr.level': 0.5, 'drumB.reverbSend': 0.2, 'drumB.delaySend': 0.15,
      'bass1.wave': 1, 'bass1.cutoff': 0.4, 'bass1.reso': 0.4, 'bass1.envmod': 0.45, 'bass1.decay': 0.35,
      'bass1.accent': 0.6, 'bass1.level': 0.74, 'bass1.dist': 1, 'bass1.duck': 0.25,
      'bass2.wave': 0, 'bass2.tune': 1, 'bass2.cutoff': 0.56, 'bass2.reso': 0.3, 'bass2.envmod': 0.4, 'bass2.decay': 0.6,
      'bass2.accent': 0.6, 'bass2.slide': 0.6, 'bass2.level': 0.64, 'bass2.pan': 0.6, 'bass2.delaySend': 0.4,
      'bass2.reverbSend': 0.4, 'bass2.duck': 0.25,
      'chord.ratio': 1, 'chord.fm': 0.55, 'chord.decay': 0.95, 'chord.attack': 0.5, 'chord.release': 0.6,
      'chord.detune': 0.6, 'chord.level': 0.6, 'chord.pan': 0.44, 'chord.delaySend': 0.2, 'chord.reverbSend': 0.5,
      'chord.duck': 0.5,
      'pcf.target': 5, 'pcf.mode': 0, 'pcf.freq': 0.34, 'pcf.q': 0.45, 'pcf.amount': 0.75, 'pcf.decay': 0.22,
      'delay.steps': 2, 'delay.feedback': 0.5, 'delay.pan': 0.4, 'delay.level': 0.6,
      'reverb.size': 0.75, 'reverb.decay': 0.6, 'reverb.damp': 0.75, 'reverb.level': 0.52,
      'dist.amount': 0.3, 'dist.shape': 0.2,
      'comp.target': 1, 'comp.ratio': 0.35, 'comp.threshold': 0.5,
      'master.level': 0.8,
    },
    patterns: { bass1: BASS, bass2: LEAD, drumA: KIT_A, drumB: KIT_B, pcf: PCF, chord: PAD },
    arrangement: {
      //      intro   | bass    | pad     | lead              | brk     | full              | outro
      drumA: '3 3 3 1  1 1 1 2  1 2 1 4  1 2 1 2 1 2 1 4  5 5 5 6  1 2 1 2 1 2 1 4  1 1 3 3',
      drumB: '0 0 0 0  0 0 0 0  1 1 1 1  2 3 3 3 3 3 3 3  0 0 0 0  2 3 3 3 3 3 3 3  2 1 0 0',
      bass1: '0 0 0 0  1 1 2 3  1 1 2 3  1 1 2 3 1 1 2 3  0 0 0 0  1 1 2 3 1 1 2 3  1 1 2 3',
      bass2: '0 0 0 5  0 5 0 6  0 5 0 6  1 2 3 4 1 2 3 4  1 0 3 0  1 2 3 4 1 2 3 4  0 5 0 0',
      chord: '0 0 0 0  0 0 0 0  1 1 2 3  1 1 2 3 1 1 2 3  1 1 2 3  1 1 2 3 1 1 2 3  1 1 0 0',
      pcf: '  1 2 1 2  1 2 1 2  1 2 1 2  1 2 1 2 1 2 1 2  1 2 1 2  1 2 1 2 1 2 1 2  1 2 1 2',
    },
    // Pattern mode plays the full groove on C minor.
    selected: { bass1: 1, bass2: 1, drumA: 1, drumB: 3, pcf: 1, chord: 1 },
    automation: [
      // The song starts from further back than the knobs are saved at (those are what pattern mode
      // plays): the pad's filter lower, the bass duller.
      set(FREQ, 1, 0.25),
      set('bass1.cutoff', 1, 0.26),
      // The chopped pad gets brighter from its entry to the lead's.
      ...ramp(FREQ, bar(8), bar(16), 0.25, 0.34),
      // Breakdown: the filter opens and lets the pad through whole; then back to the chop.
      ...ramp(FREQ, bar(20), bar(22), 0.34, 0.8),
      set(FREQ, bar(24), 0.34),
      set('chord.reverbSend', bar(20), 0.7),
      set('chord.reverbSend', bar(24), 0.5),
      // The bass opens up over the track, and steps back at the end.
      ...ramp('bass1.cutoff', bar(4), bar(16), 0.26, 0.4),
      ...ramp('bass1.cutoff', bar(32), bar(36) - 4, 0.4, 0.26),
      // The lead: brighter the second time round.
      set('bass2.cutoff', bar(24), 0.64),
      set('bass2.cutoff', bar(32), 0.56),
      // The echoes ring longer in the breakdown.
      ...ramp('delay.feedback', bar(20), bar(24) - 4, 0.5, 0.66),
      set('delay.feedback', bar(24), 0.5),
    ],
  });
}
