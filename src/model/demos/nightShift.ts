/**
 * "Night Shift": acid house, 130 BPM, A minor, 32 bars. The first thing a new user hears.
 *
 *   bass1 (saw, distorted, dotted-8th delay) carries the riff; bass2 (square, an octave down)
 *   answers with a sparse counter-line and is pumped by the pattern-controlled filter.
 *   Kit A (808) gives kick, clap and percussion; Kit B (909) adds hats, ride, snare and crashes.
 *   The chord synth stabs A minor sevenths between the beats, and holds the breakdown's chords.
 *
 * Arrangement: intro (bars 0-3, kick + riff with a closed filter), build (4-15, hats arrive, then
 * the full beat, bass2 and PCF, the stabs from bar 12; fill at 15), peak (16-23, busy riff, ride
 * and crash; fill at 23), breakdown (24-27, no kick, long sliding notes and held chords while
 * the resonance rises; snare roll at 27), return (28-31).
 * Automation: bass1.cutoff sweeps open over the first 16 bars, wobbles slowly at the peak, drops
 * and re-opens in the breakdown; bass1.envmod rises through the build; bass1.reso climbs in the
 * breakdown and falls back at the return.
 */
import type { Song } from '../types';
import { bar, bassLine, buildDemo, chordLine, drumBeat, pcfTriggers, ramp, set, wobble } from './build';

const BASS1 = [
  // A1: the main riff: root pedal with octave jumps, accents on the downbeats, slides into the falls.
  bassLine('A2^ A2  A3~ A2  | -   C3^ A2  G2~ | A2^ A2  E3~ D3^ | A2  -   A3^~ G3'),
  // A2: variation: second half climbs the scale instead of falling.
  bassLine('A2^ A2  A3~ A2  | -   C3^ A2  G2~ | A2^ C3~ D3  E3^~ | G3 E3~ D3^ C3'),
  // A3: climax: every step plays, more accents and slides, higher reach.
  bassLine('A2^ A3~ A2  A2  | C3^~ D3 A2  A3^ | A2  G3~ A3  A2^ | E3~ D3  C3^~ A2'),
  // A4: breakdown: long tied notes (slides into the same pitch) and wide intervals.
  bassLine('A2^~ A2~ A2 -   | -   -   E3^~ D3~ | C3 -   -   -   | A1^~ A2~ A2 -'),
];

const BASS2 = [
  // A1: low counter-line an octave under the riff, 3+3+2 feel.
  bassLine('A1^ -   -   A1  | -   -   C2~ D2  | -   -   A1  -   | -   G1~ A1^ -'),
  // A2: peak: off-beat answers that sit between the riff's accents.
  bassLine('-   -   A2^ -   | -   -   A1  -   | -   -   C2^ -   | -   D2~ E2  -'),
];

const KIT_A = [
  // A1: kick only.
  drumBeat('drumA', { bd: 'X...x...x...x...' }),
  // A2: kick, off-beat hats, rim shots.
  drumBeat('drumA', { bd: 'X...x...x...x...', oh: '..x...x...x...x.', rs: '...........x..x.' }),
  // A3: full beat: clap on the backbeat, closed hats around the open ones, a push kick at the end.
  drumBeat('drumA', {
    bd: 'X...x...x...x..x',
    cp: '....x.......x...',
    oh: '..x...x...x...X.',
    ch: 'x..x...x.x.x...x',
    rs: '...x......x.....',
    cb: '..............x.',
  }),
  // A4: fill: claps double up, toms tumble into the next bar.
  drumBeat('drumA', {
    bd: 'X...x...x...x...',
    cp: '....x.......x.xX',
    sd: '..........x.x...',
    ht: '...........x....',
    mt: '.............x..',
    lt: '...............x',
  }),
];

const KIT_B = [
  // A1: hats layer: 909 open hats on the off-beats, 16th closed hats.
  drumBeat('drumB', { oh: '..x...x...x...x.', ch: 'xx.xxx.xxx.xxx.x' }),
  // A2: peak groove: adds ride and a snare under the clap.
  drumBeat('drumB', {
    sd: '....X.......X...',
    rd: 'x.x.x.x.x.x.x.x.',
    oh: '..x...x...x...x.',
    ch: 'xx.xxx.xxx.xxx.x',
  }),
  // A3: same with a crash on the one (first bar of a section).
  drumBeat('drumB', {
    cr: 'X...............',
    sd: '....X.......X...',
    rd: '..x.x.x.x.x.x.x.',
    oh: '..x...x...x...x.',
    ch: '.x.xxx.xxx.xxx.x',
  }),
  // A4: snare roll fill.
  drumBeat('drumB', { sd: 'x...x...x.xxxXXX', oh: '..x...x.........', ch: 'xx.xxx.x........' }),
];

const PCF = [pcfTriggers('x..x..x.x..x..x.')];

const CHORD = [
  // A1: stabs between the beats on the tonic, with a push to F major 7 at the end of the bar.
  chordLine('-   -   A3:min7 -   | -   A3:min7 -   -   | -   -   A3:min7^ -  | -   F3:maj7 -   F3:maj7'),
  // A2: breakdown: two held chords, half a bar each.
  chordLine(`${'A3:min9~ '.repeat(7)}A3:min9 ${'F3:maj7~ '.repeat(7)}F3:maj7`),
];

const CUT = 'bass1.cutoff';
const RESO = 'bass1.reso';
const ENV = 'bass1.envmod';

export function nightShift(): Song {
  return buildDemo({
    name: 'Night Shift (demo)',
    tempo: 130,
    shuffle: 0.08,
    params: {
      'bass1.wave': 0, 'bass1.cutoff': 0.3, 'bass1.reso': 0.72, 'bass1.envmod': 0.45, 'bass1.decay': 0.69,
      'bass1.accent': 0.8, 'bass1.level': 0.78, 'bass1.delaySend': 0.22, 'bass1.dist': 1,
      'bass2.wave': 1, 'bass2.cutoff': 0.32, 'bass2.reso': 0.5, 'bass2.envmod': 0.35, 'bass2.decay': 0.65,
      'bass2.accent': 0.55, 'bass2.level': 0.58, 'bass2.pan': 0.38, 'bass2.delaySend': 0.1,
      'drumA.level': 0.82, 'drumA.bd.level': 0.95, 'drumA.bd.tone': 0.45, 'drumA.bd.decay': 0.65,
      'drumA.cp.level': 0.7, 'drumA.oh.level': 0.6, 'drumA.ch.level': 0.55, 'drumA.rs.level': 0.55,
      'drumA.cb.level': 0.45,
      'drumB.level': 0.62, 'drumB.pan': 0.56, 'drumB.ch.level': 0.65, 'drumB.ch.decay': 0.3,
      'drumB.oh.level': 0.6, 'drumB.oh.decay': 0.35, 'drumB.rd.level': 0.45, 'drumB.sd.level': 0.7,
      'drumB.sd.snappy': 0.65, 'drumB.cr.level': 0.6,
      'chord.ratio': 1, 'chord.fm': 0.4, 'chord.decay': 0.45, 'chord.release': 0.5, 'chord.detune': 0.35,
      'chord.level': 0.6, 'chord.pan': 0.6, 'chord.delaySend': 0.3, 'chord.reverbSend': 0.5,
      'delay.steps': 2, 'delay.feedback': 0.42, 'delay.pan': 0.62, 'delay.level': 0.6,
      'bass1.reverbSend': 0.25, 'bass2.reverbSend': 0.5, 'drumA.reverbSend': 0.38, 'drumB.reverbSend': 0.5,
      'reverb.size': 0.6, 'reverb.decay': 0.45, 'reverb.damp': 0.55, 'reverb.level': 0.7,
      'dist.amount': 0.35, 'dist.shape': 0.45,
      'comp.target': 1, 'comp.ratio': 0.35, 'comp.threshold': 0.55,
      'pcf.target': 2, 'pcf.mode': 0, 'pcf.freq': 0.42, 'pcf.q': 0.62, 'pcf.amount': 0.6, 'pcf.decay': 0.28,
      'master.level': 0.8,
    },
    patterns: { bass1: BASS1, bass2: BASS2, drumA: KIT_A, drumB: KIT_B, pcf: PCF, chord: CHORD },
    arrangement: {
      //        intro   | build           | peak            | brk     | return
      bass1: '1 1 1 1  1 1 1 2  1 1 1 2 1 1 2 2  3 3 2 3 3 3 2 3  4 4 4 4  3 2 1 1',
      bass2: '0 0 0 0  0 0 0 0  1 1 1 1 1 1 1 1  2 2 2 2 2 2 2 2  0 0 0 0  2 2 1 1',
      drumA: '1 1 1 1  2 2 2 2  3 3 3 3 3 3 3 4  3 3 3 3 3 3 3 4  0 0 0 0  3 3 3 3',
      drumB: '0 0 0 0  0 0 1 1  1 1 1 1 1 1 1 4  3 2 2 2 2 2 2 4  1 1 1 4  3 2 2 2',
      pcf: '0 0 0 0  0 0 0 0  1 1 1 1 1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1  1 1 1 1',
      chord: '0 0 0 0  0 0 0 0  0 0 0 0 1 1 1 1  1 1 1 1 1 1 1 1  2 2 2 2  1 1 1 1',
    },
    // Pattern mode plays the full groove (riff, counter-line, full beat with hats).
    selected: { bass1: 1, bass2: 1, drumA: 3, drumB: 1, pcf: 1, chord: 1 },
    automation: [
      // Build: the filter opens slowly over 16 bars.
      ...ramp(CUT, 0, bar(16), 0.3, 0.62, 4),
      // Peak: a slow wobble around the open position (two-bar sine).
      ...wobble(CUT, bar(16), bar(24), 0.62, 0.06, 32, 4),
      // Breakdown: closes, then re-opens with the resonance climbing.
      set(CUT, bar(24), 0.34),
      ...ramp(CUT, bar(24), bar(28) - 2, 0.34, 0.72, 2),
      set(CUT, bar(28), 0.56),
      ...ramp(CUT, bar(28), bar(32) - 4, 0.56, 0.5, 8),
      // Env mod rises through the build, eases back at the return.
      ...ramp(ENV, bar(8), bar(16), 0.45, 0.72, 8),
      set(ENV, bar(28), 0.6),
      // Resonance climbs in the breakdown, drops back at the return.
      ...ramp(RESO, bar(24), bar(28) - 4, 0.72, 0.92, 4),
      set(RESO, bar(28), 0.74),
    ],
  });
}
