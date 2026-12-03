/**
 * "Voltage": hard acid techno, 140 BPM, G phrygian, 40 bars.
 *
 *   bass1 (saw, distorted) is the acid lead: sixteenths that group in threes against the four of
 *   the kick, with the flat second (G#) for the dark colour. bass2 (square, low) is the rolling
 *   bass: the three sixteenths after every kick, the off-beat one pushed by the pattern filter.
 *   Kit B (909) is the beat: kick, off-beat open hat, clap, ride and crash, snare rolls.
 *   Kit A (808) is the percussion on top: hats accented in threes, rim, toms.
 *   The chord synth plays hollow minor stabs at the peaks and holds pads through the breakdown.
 *
 * Arrangement: intro (0-3, kick and rolling bass), build (4-11, hats, then the lead with its
 * filter opening, clap from 8; roll at 11), peak 1 (12-19, stabs and ride; roll at 19),
 * breakdown (20-23, no kick or bass, the lead slides over pads while the resonance climbs and
 * the echoes pile up; roll at 23), peak 2 (24-35, the lead at the top of its range, wide open),
 * outro (36-39, the filter closes).
 */
import type { Song } from '../types';
import { bar, bassLine, buildDemo, chordLine, drumBeat, heldChord, pcfTriggers, ramp, set, wobble } from './build';

const LEAD = [
  // A1: the riff. Accents every third step; the root pedals, the accents jump.
  bassLine('G2^ G2  G2  G3^~ | G2  G2  G#2^ G2  | G2  G3^ F3~ G2  | A#2^ G2  D3~ C3'),
  // A2: its answer: the same start, then up through the scale.
  bassLine('G2^ G2  G3  A#3^~ | G3 G2  G#2^ G2  | G3~ G#3^ G3 G2  | A#2^ C3~ D3  F3^'),
  // A3: the top of the range, for the second peak.
  bassLine('G3^ G3  A#3~ G3  | C4^~ A#3 G3 G#3^ | G3  G3  F3~ G3^ | A#3 G#3^~ G3 D3'),
  // A4: breakdown: long slides, wide gaps.
  bassLine('G2^~ G2~ G2~ G2  | -   -   G#2^~ G#2 | -  -   G3^~ G3~ | F3~ D3  -   -'),
  // A5: the bar before the drop: one note, hammered, an octave up half way.
  bassLine('G2  G2  G2  G2   | G2  G2  G2  G2   | G3  G3  G3  G3  | G3^ G3^ G3^ G3^'),
];

const ROLL = [
  // A1: the three sixteenths after each kick; the last one leans on the flat second.
  bassLine('-   G1  G1^ G1  | -   G1  G1^ G1  | -   G1  G1^ G1  | -   G1  G1^ G#1'),
  // A2: the off-beat note jumps the octave.
  bassLine('-   G1  G2^ G1  | -   G1  G2^ G1  | -   G1  G2^ G1  | -   A#1 G2^ G#1'),
];

const KIT_B = [
  // A1: kick.
  drumBeat('drumB', { bd: 'x...x...x...x...' }),
  // A2: kick and off-beat open hat.
  drumBeat('drumB', { bd: 'x...x...x...x...', oh: '..x...x...x...x.' }),
  // A3: the beat: closed hats around the open ones, clap on two and four.
  drumBeat('drumB', { bd: 'x...x...x...x...', cp: '....x.......x...', oh: '..x...x...x...x.', ch: 'xx.xxx.xxx.xxx.x' }),
  // A4: peak: the ride on every eighth.
  drumBeat('drumB', {
    bd: 'x...x...x...x...',
    cp: '....x.......x...',
    rd: 'x.x.x.x.x.x.x.x.',
    oh: '..x...x...x...x.',
    ch: 'xx.xxx.xxx.xxx.x',
  }),
  // A5: the same with a crash on the one.
  drumBeat('drumB', {
    bd: 'x...x...x...x...',
    cp: '....x.......x...',
    cr: 'X...............',
    rd: '..x.x.x.x.x.x.x.',
    oh: '..x...x...x...x.',
    ch: '.x.xxx.xxx.xxx.x',
  }),
  // A6: snare roll over the kick.
  drumBeat('drumB', { bd: 'x...x...x...x...', sd: '....x..x.x.xxxXX', oh: '..x...x.........', ch: 'xx.xxx.x........' }),
  // A7: breakdown: hats alone.
  drumBeat('drumB', { oh: '..x...x...x...x.', ch: 'xx.xxx.xxx.xxx.x' }),
  // A8: the roll into the drop, no kick.
  drumBeat('drumB', { sd: 'x...x...x.x.xxXX', cp: '............x.xX' }),
];

const KIT_A = [
  // A1: rim shots across the beat.
  drumBeat('drumA', { rs: '...x..x....x..x.' }),
  // A2: sixteenth hats accented every third step, like the lead.
  drumBeat('drumA', { ch: 'XxxXxxXxxXxxXxxX', rs: '...x..x....x..x.' }),
  // A3: and a tom figure.
  drumBeat('drumA', { ch: 'XxxXxxXxxXxxXxxX', rs: '...x..x....x..x.', mt: '...x......x.....', lt: '......x......x..' }),
  // A4: toms tumble down into the next bar.
  drumBeat('drumA', { ch: 'XxxXxxXx........', ht: '........xx......', mt: '..........xx....', lt: '............xxxX' }),
];

const STAB = [
  // A1: stabs between the beats, the flat second chord as the turnaround.
  chordLine('-  -  -  G3:min | -  -  G3:min^ -  | -  -  -  G3:min | -  G#3:maj^ -  -'),
  // A2: second peak: more of them, starting on the one.
  chordLine('G3:min^ -  -  G3:min | -  -  G3:min^ -  | -  G3:min -  - | G#3:maj^ -  G#3:maj -'),
  // A3..A5: breakdown pads, a bar each (let go just before the bar line, so every bar is struck anew).
  heldChord('G3:min7', 15),
  heldChord('F3:min7', 15),
  heldChord('G#3:maj7', 15),
];

// The off-beats: where the rolling bass gets its push.
const PCF = [pcfTriggers('..x...x...x...x.')];

const CUT = 'bass1.cutoff';
const RESO = 'bass1.reso';

export function voltage(): Song {
  return buildDemo({
    name: 'Voltage (demo)',
    tempo: 140,
    shuffle: 0,
    params: {
      'bass1.wave': 0, 'bass1.cutoff': 0.58, 'bass1.reso': 0.8, 'bass1.envmod': 0.68, 'bass1.decay': 0.66,
      'bass1.accent': 0.85, 'bass1.level': 0.72, 'bass1.dist': 1, 'bass1.delaySend': 0.18, 'bass1.reverbSend': 0.15,
      'bass2.wave': 1, 'bass2.cutoff': 0.24, 'bass2.reso': 0.3, 'bass2.envmod': 0.3, 'bass2.decay': 0.4,
      'bass2.accent': 0.5, 'bass2.level': 0.84,
      'drumB.level': 0.85, 'drumB.bd.level': 1, 'drumB.bd.tune': 0.45, 'drumB.bd.attack': 0.7, 'drumB.bd.decay': 0.5,
      'drumB.cp.level': 0.65, 'drumB.oh.level': 0.55, 'drumB.oh.decay': 0.45, 'drumB.ch.level': 0.5,
      'drumB.ch.decay': 0.3, 'drumB.rd.level': 0.4, 'drumB.cr.level': 0.55, 'drumB.sd.level': 0.7,
      'drumB.sd.snappy': 0.6, 'drumB.reverbSend': 0.22,
      'drumA.level': 0.66, 'drumA.pan': 0.42, 'drumA.ch.level': 0.6, 'drumA.rs.level': 0.6, 'drumA.lt.level': 0.6,
      'drumA.mt.level': 0.6, 'drumA.ht.level': 0.6, 'drumA.lt.tune': 0.4, 'drumA.reverbSend': 0.35, 'drumA.delaySend': 0.15,
      'chord.ratio': 2, 'chord.fm': 0.55, 'chord.decay': 0.3, 'chord.attack': 0.02, 'chord.release': 0.3,
      'chord.detune': 0.5, 'chord.accent': 0.7, 'chord.level': 0.62, 'chord.pan': 0.56, 'chord.delaySend': 0.35,
      'chord.reverbSend': 0.45,
      'delay.steps': 2, 'delay.feedback': 0.45, 'delay.pan': 0.4, 'delay.level': 0.6,
      'reverb.size': 0.55, 'reverb.decay': 0.4, 'reverb.damp': 0.5, 'reverb.level': 0.65,
      'dist.amount': 0.5, 'dist.shape': 0.5,
      'comp.target': 1, 'comp.ratio': 0.4, 'comp.threshold': 0.5,
      'pcf.target': 2, 'pcf.mode': 0, 'pcf.freq': 0.4, 'pcf.q': 0.5, 'pcf.amount': 0.55, 'pcf.decay': 0.25,
      'master.level': 0.8,
    },
    patterns: { bass1: LEAD, bass2: ROLL, drumA: KIT_A, drumB: KIT_B, pcf: PCF, chord: STAB },
    arrangement: {
      //      intro   | build            | peak 1           | brk     | peak 2                   | outro
      bass1: '0 0 0 0  1 1 1 1 1 1 1 2  1 2 1 2 1 2 2 2  4 4 4 5  3 2 3 2 3 3 2 3 1 2 3 3  1 1 1 0',
      bass2: '1 1 1 1  1 1 1 1 1 1 1 1  2 2 2 2 2 2 2 2  0 0 0 0  2 2 2 2 2 2 2 2 2 2 2 2  1 1 1 1',
      drumA: '0 0 1 1  1 1 2 2 2 2 2 4  3 3 3 3 3 3 3 4  2 2 2 0  3 3 3 3 3 3 3 4 3 3 3 3  2 2 1 0',
      drumB: '1 1 1 1  2 2 2 2 3 3 3 6  5 4 4 4 4 4 4 6  7 7 7 8  5 4 4 4 4 4 4 6 5 4 4 4  3 3 1 1',
      pcf: '  1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1  1 1 1 1 1 1 1 1 1 1 1 1  1 1 1 1',
      chord: '0 0 0 0  0 0 0 0 0 0 0 0  1 1 1 1 1 1 2 2  3 4 3 5  2 2 2 2 2 2 2 2 2 2 2 2  0 0 0 0',
    },
    // Pattern mode plays the first peak, with the knobs as they are saved above.
    selected: { bass1: 1, bass2: 2, drumA: 3, drumB: 4, pcf: 1, chord: 1 },
    automation: [
      // The song starts from further back: the lead closed and short, the bass dull.
      set(CUT, 1, 0.15),
      set('bass1.envmod', 1, 0.4),
      set('bass1.decay', 1, 0.45),
      set('bass2.cutoff', 0.5, 0.12),
      // Build: the lead comes in closed and opens over eight bars.
      ...ramp(CUT, bar(4), bar(12), 0.15, 0.52, 4),
      ...ramp('bass1.envmod', bar(4), bar(12), 0.4, 0.68, 8),
      ...ramp('bass1.decay', bar(4), bar(12), 0.45, 0.66, 8),
      // Peak 1: a two-bar wobble.
      ...wobble(CUT, bar(12), bar(20), 0.55, 0.08, 32, 4),
      // Breakdown: shut, then open all the way while the resonance climbs and the echoes build.
      set(CUT, bar(20), 0.25),
      ...ramp(CUT, bar(20), bar(24) - 2, 0.25, 0.82, 2),
      ...ramp(RESO, bar(20), bar(24) - 4, 0.8, 0.93, 4),
      set('bass1.delaySend', bar(20), 0.4),
      ...ramp('delay.feedback', bar(20), bar(24) - 4, 0.45, 0.72, 4),
      // ...with the chords as pads: slow attack, long release, softer tone.
      set('chord.attack', bar(20), 0.74),
      set('chord.release', bar(20), 0.72),
      set('chord.fm', bar(20), 0.45),
      set('chord.decay', bar(20), 0.9),
      // The drop: everything back, the lead wider open than before.
      set(CUT, bar(24), 0.62),
      set(RESO, bar(24), 0.82),
      set('bass1.delaySend', bar(24), 0.18),
      set('delay.feedback', bar(24), 0.45),
      set('chord.attack', bar(24), 0.02),
      set('chord.release', bar(24), 0.3),
      set('chord.fm', bar(24), 0.6),
      set('chord.decay', bar(24), 0.3),
      set('dist.amount', bar(24), 0.6),
      ...wobble(CUT, bar(24), bar(32), 0.64, 0.1, 32, 4),
      ...ramp(CUT, bar(32), bar(36), 0.64, 0.8, 4),
      ...ramp(RESO, bar(32), bar(36), 0.82, 0.88, 8),
      // The rolling bass opens a little as the track goes on.
      ...ramp('bass2.cutoff', bar(0), bar(12), 0.12, 0.24, 8),
      set('bass2.cutoff', bar(24), 0.27),
      // Outro: the lead closes down.
      ...ramp(CUT, bar(36), bar(39), 0.7, 0.2, 2),
      set(RESO, bar(36), 0.8),
      set('dist.amount', bar(36), 0.5),
    ],
  });
}
